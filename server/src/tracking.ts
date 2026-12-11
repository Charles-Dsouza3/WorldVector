import { Pool } from "pg";
import { distanceKm, inside, parseBounds, type Bounds } from "./geo.js";
import type { EventLayer, GeoEvent } from "./environment.js";
import type { Entity } from "./types.js";

export interface TrackPoint { lat: number; lon: number; ts: number; source: string }
export interface Alert {
  id: string;
  title: string;
  severity: "info" | "watch" | "high";
  source: string;
  ts: number;
  lat: number;
  lon: number;
  entityId?: string;
  eventLayer?: EventLayer;
  acknowledgedAt?: number;
  expiresAt: number;
}

const DAY = 86_400_000;
const SAMPLE_MS = 30_000;
const MAX_TRACKS = 60_000;
const MAX_POINTS = 120;
const retention = () => Math.min(365, Math.max(1, Number(process.env.HISTORY_RETENTION_DAYS) || 7)) * DAY;

export class Tracking {
  private tracks = new Map<string, TrackPoint[]>();
  private latest = new Map<string, Entity>();
  private alerts = new Map<string, Alert>();
  private geofences: { label: string; bounds: Bounds }[] = [];
  private pool?: Pool;
  private pending = false;
  private outbox = new Map<string, Alert>();
  private eventOutbox = new Map<string, GeoEvent>();
  private recentEvents = new Map<string, GeoEvent>();
  private pruneAt = 0;
  persisted = false;

  constructor(url?: string, geofences?: string) {
    if (url) {
      this.pool = new Pool({ connectionString: url, max: 4, connectionTimeoutMillis: 4000, statement_timeout: 8000 });
      this.pool.on("error", () => this.reportFailure());
    }
    for (const entry of (geofences ?? "").split(";").filter(Boolean)) {
      const [label, bounds] = entry.split("=");
      const parsed = parseBounds(bounds);
      if (!label.trim() || !parsed) throw new Error("Invalid GEOFENCES entry");
      this.geofences.push({ label: label.trim().slice(0, 80), bounds: parsed });
    }
  }

  async start() {
    if (!this.pool) return;
    try {
      const r = await this.pool.query<{ payload: Alert }>("SELECT payload FROM intelligence_alerts WHERE ts >= $1 ORDER BY ts DESC LIMIT 10000", [Date.now() - retention()]);
      for (const { payload } of r.rows) this.alerts.set(payload.id, payload);
      this.persisted = true;
    } catch { this.reportFailure(); }
  }

  private reportFailure() {
    this.persisted = false;
    console.warn(JSON.stringify({ event: "history_storage_unavailable" }));
  }

  private put(alert: Alert) {
    const previous = this.alerts.get(alert.id);
    if (previous) {
      if (previous.expiresAt >= alert.expiresAt) return;
      alert = { ...alert, ts: previous.ts, acknowledgedAt: previous.acknowledgedAt };
    }
    this.alerts.set(alert.id, alert);
    if (this.pool) this.outbox.set(alert.id, alert);
  }

  capture(entities: Entity[], events: GeoEvent[], now = Date.now()) {
    const points: (TrackPoint & { id: string; type: string })[] = [];
    for (const e of entities) {
      const previous = this.latest.get(e.id);
      if (previous && previous.ts >= e.ts) continue;
      this.latest.delete(e.id);
      this.latest.set(e.id, e);
      const source = String(e.meta?.source ?? "Unknown");
      const trail = this.tracks.get(e.id) ?? [];
      const baseline = trail.at(-1);
      const sampled = !baseline || e.ts - baseline.ts >= SAMPLE_MS;
      if (sampled) {
        const point = { lat: e.lat, lon: e.lon, ts: e.ts, source };
        trail.push(point);
        if (trail.length > MAX_POINTS) trail.shift();
        this.tracks.delete(e.id);
        this.tracks.set(e.id, trail);
        points.push({ ...point, id: e.id, type: e.type });
      }
      const alert = { entityId: e.id, lat: e.lat, lon: e.lon, source, ts: e.ts, expiresAt: e.ts + 900_000 };
      const code = String(e.meta?.squawk ?? "");
      if (e.type === "aircraft" && ["7500", "7600", "7700"].includes(code)) {
        const oldCode = String(previous?.meta?.squawk ?? "");
        const prefix = e.id + ":squawk:" + code + ":";
        const hour = Math.floor(e.ts / 3_600_000);
        const prior = this.alerts.get(prefix + (hour - 1));
        this.put({ ...alert, id: prefix + (oldCode === code && prior && prior.expiresAt > e.ts ? hour - 1 : hour),
          title: e.name + " · reported squawk " + code, severity: "high" });
      }
      if (sampled && baseline && e.ts - baseline.ts <= 900_000) {
        const speed = distanceKm(baseline, e) * 3_600_000 / (e.ts - baseline.ts);
        if (source === baseline.source && speed > (e.type === "ship" ? 115 : 1700)) {
          this.put({ ...alert, id: e.id + ":jump:" + Math.floor(e.ts / 900_000), severity: "watch",
            title: e.name + " · possible position anomaly (" + Math.round(speed) + " km/h implied)" });
        }
      }
      if (previous && e.ts - previous.ts <= 900_000) {
        for (const { label, bounds } of this.geofences) {
          const isInside = inside(e, bounds);
          if (inside(previous, bounds) !== isInside) {
            this.put({ ...alert, id: e.id + ":fence:" + label + ":" + e.ts, severity: "info",
              title: e.name + (isInside ? " · entered " : " · exited ") + label });
          }
        }
      }
    }
    for (const e of events) {
      const key = e.id + ":" + e.ts;
      if (!this.recentEvents.has(key)) {
        this.recentEvents.set(key, e);
        if (this.pool) this.eventOutbox.set(key, e);
      }
      const level = e.details?.alertLevel;
      const magnitude = e.details?.magnitude;
      const gust = e.details?.wind_gusts_10m;
      const severeWeather = e.layer === "weather" && typeof gust === "number" && gust >= 90;
      if (e.ts + DAY < now || !(level === "Red" || level === "Orange" || (typeof magnitude === "number" && magnitude >= 4.5) ||
        e.layer === "storms" || (e.layer === "wildfires" && (e.source !== "NASA FIRMS" || e.details?.confidence === "h")) || severeWeather)) continue;
      this.put({ id: e.id, title: severeWeather ? "Model forecast · strong gusts" : e.name, source: e.source, eventLayer: e.layer, ts: e.ts, lat: e.lat, lon: e.lon,
        expiresAt: e.ts + DAY, severity: level === "Red" || (typeof magnitude === "number" && magnitude >= 6) ? "high" : "watch" });
    }
    for (const map of [this.latest, this.tracks]) {
      while (map.size > MAX_TRACKS) map.delete(map.keys().next().value!);
    }
    const cutoff = now - retention();
    for (const [id, alert] of this.alerts) if (alert.ts < cutoff) this.alerts.delete(id);
    while (this.alerts.size > 10_000) this.alerts.delete(this.alerts.keys().next().value!);
    while (this.outbox.size > 10_000) this.outbox.delete(this.outbox.keys().next().value!);
    for (const map of [this.recentEvents, this.eventOutbox]) {
      while (map.size > 30_000) map.delete(map.keys().next().value!);
    }
    if (this.pool && this.queue.length + points.length <= MAX_TRACKS) this.queue.push(...points);
    void this.flush(now, cutoff);
  }

  private queue: (TrackPoint & { id: string; type: string })[] = [];
  private async flush(now: number, cutoff: number) {
    if (!this.pool || this.pending) return;
    this.pending = true;
    const points = this.queue.slice(0, 10000);
    const alerts = [...this.outbox.values()].slice(0, 1000);
    const events = [...this.eventOutbox.entries()].slice(0, 5000);
    try {
      if (points.length) {
        await this.pool.query(
          `INSERT INTO track_positions (entity_id, entity_type, ts, lat, lon, source)
           SELECT id,type,ts,lat,lon,source FROM jsonb_to_recordset($1::jsonb)
           AS r(id text,type text,ts bigint,lat double precision,lon double precision,source text)
           ON CONFLICT DO NOTHING`, [JSON.stringify(points)]);
        this.queue.splice(0, points.length);
      }
      if (alerts.length) {
        await this.pool.query(
          `INSERT INTO intelligence_alerts (id,ts,payload)
           SELECT value->>'id',(value->>'ts')::bigint,value FROM jsonb_array_elements($1::jsonb)
           ON CONFLICT (id) DO UPDATE SET payload = EXCLUDED.payload`, [JSON.stringify(alerts)]);
        for (const a of alerts) if (this.outbox.get(a.id) === a) this.outbox.delete(a.id);
      }
      if (events.length) {
        await this.pool.query(
          `INSERT INTO intelligence_events (id,ts,layer,payload)
           SELECT value->>'id',(value->>'ts')::bigint,value->>'layer',value FROM jsonb_array_elements($1::jsonb)
           ON CONFLICT (id,ts) DO NOTHING`, [JSON.stringify(events.map(([, event]) => event))]);
        for (const [key] of events) this.eventOutbox.delete(key);
      }
      if (now >= this.pruneAt) {
        await this.pool.query("DELETE FROM track_positions WHERE ts < $1", [cutoff]);
        await this.pool.query("DELETE FROM intelligence_alerts WHERE ts < $1", [cutoff]);
        await this.pool.query("DELETE FROM intelligence_events WHERE ts < $1", [cutoff]);
        for (const [key, event] of this.recentEvents) if (event.ts < cutoff) this.recentEvents.delete(key);
        this.pruneAt = now + 3_600_000;
      }
      this.persisted = true;
    } catch { this.reportFailure(); }
    finally { this.pending = false; }
  }

  async trail(id: string, from: number, to: number, limit = 2000) {
    from = Math.max(from, Date.now() - retention());
    const local = (this.tracks.get(id) ?? []).filter(p => p.ts >= from && p.ts <= to);
    let stored: TrackPoint[] = [];
    let status = this.pool ? "unavailable" : "memory";
    if (this.pool) {
      try {
        const r = await this.pool.query<TrackPoint>(
          "SELECT ts::float8,lat,lon,source FROM track_positions WHERE entity_id=$1 AND ts BETWEEN $2 AND $3 ORDER BY ts DESC LIMIT $4", [id, from, to, limit]);
        stored = r.rows;
        status = "postgres";
      } catch { this.reportFailure(); }
    }
    const points = [...new Map([...stored, ...local].map(point => [point.ts, point])).values()].sort((a, b) => a.ts - b.ts);
    return { id, points: points.slice(-limit), status, truncated: stored.length === limit || points.length > limit };
  }

  async eventHistory(from: number, to: number, limit: number, layer?: EventLayer) {
    from = Math.max(from, Date.now() - retention());
    const local = [...this.recentEvents.values()].filter(e => e.ts >= from && e.ts <= to && (!layer || e.layer === layer));
    let status = this.pool ? "unavailable" : "memory";
    let stored: GeoEvent[] = [];
    if (this.pool) {
      try {
        const r = await this.pool.query<{ payload: GeoEvent }>(
          "SELECT payload FROM intelligence_events WHERE ts BETWEEN $1 AND $2 AND ($3::text IS NULL OR layer = $3) ORDER BY ts DESC LIMIT $4",
          [from, to, layer ?? null, limit]);
        stored = r.rows.map(row => row.payload);
        status = "postgres";
      } catch { this.reportFailure(); }
    }
    const merged = [...new Map([...stored, ...local].map(e => [e.id + ":" + e.ts, e])).values()].sort((a, b) => b.ts - a.ts);
    return { status, truncated: stored.length === limit || merged.length > limit, events: merged.slice(0, limit) };
  }

  list(activeOnly: boolean, bounds?: Bounds, matches?: (alert: Alert) => boolean) {
    const now = Date.now();
    return [...this.alerts.values()].filter(a => (!activeOnly || a.expiresAt > now) && (!bounds || inside(a, bounds)) && (!matches || matches(a)))
      .sort((a, b) => b.ts - a.ts).slice(0, 200);
  }
  acknowledge(id: string) {
    const alert = this.alerts.get(id);
    if (!alert) return;
    const updated = { ...alert, acknowledgedAt: alert.acknowledgedAt ?? Date.now() };
    this.alerts.set(id, updated);
    if (this.pool) this.outbox.set(id, updated);
    return updated;
  }
  async close() { await this.pool?.end(); }
}
