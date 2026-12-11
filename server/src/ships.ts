import { inside, newest, validPoint, type Bounds } from "./geo.js";
import { PollFeed, upstream } from "./providers.js";
import type { Entity } from "./types.js";

export const KPLER_SOURCE = "Kpler AIS";
const WFS = "https://services.exactearth.com/gws/wfs";
const SECTORS = [-180, -90, 0, 90].flatMap(west => [-90, 0].map(south => ({
  west, south, east: west + 90, north: south + 90,
})));

function setting(value: string | undefined, fallback: number, min: number, max: number) {
  const parsed = Number(value);
  return value && Number.isInteger(parsed) && parsed >= min && parsed <= max ? parsed : fallback;
}

function numeric(value: unknown) {
  if (typeof value === "number") return value;
  return typeof value === "string" && value.trim() ? Number(value) : NaN;
}

function readReportTime(compact: unknown, formatted: unknown) {
  const match = String(compact ?? "").match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/);
  const raw = match ? `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}Z`
    : String(formatted ?? "").trim().replace(" ", "T");
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?$/.test(raw)) return NaN;
  const timestamp = Date.parse(/(?:Z|[+-]\d{2}:?\d{2})$/.test(raw) ? raw : raw + "Z");
  return match && Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 19) + "Z" !== raw ? NaN : timestamp;
}

type Feature = { geometry?: { type?: unknown; coordinates?: unknown }; properties?: Record<string, unknown> };

function report(feature: Feature | null, bounds: Bounds, now: number, maxAgeMs: number): Entity | undefined {
  if (!feature?.properties) return;
  const p = feature.properties;
  const mmsi = String(p.mmsi ?? "").trim();
  const coords = feature.geometry?.type === "Point" && Array.isArray(feature.geometry.coordinates)
    ? feature.geometry.coordinates : [];
  const lon = numeric(p.longitude ?? coords[0]);
  const lat = numeric(p.latitude ?? coords[1]);
  const ts = readReportTime(p.ts_pos_utc, p.dt_pos_utc);
  if (!/^\d{9}$/.test(mmsi) || !validPoint({ lat, lon }) || !inside({ lat, lon }, bounds) ||
      !Number.isFinite(ts) || ts < now - maxAgeMs || ts > now + 30_000) return;
  const degrees = (n: number) => n >= 0 && n < 360;
  const heading = numeric(p.heading), course = numeric(p.cog), speed = numeric(p.sog);
  return {
    id: "sh:" + mmsi, type: "ship", name: typeof p.vessel_name === "string" && p.vessel_name.trim()
      ? p.vessel_name.trim().slice(0, 120) : "MMSI " + mmsi,
    lat, lon, ts, alt: 0, heading: degrees(heading) ? heading : degrees(course) ? course : 0,
    speed: speed >= 0 && speed < 102.3 ? speed * 0.514444 : 0,
    meta: {
      mmsi, source: KPLER_SOURCE, aisSource: typeof p.source === "string" ? p.source.slice(0, 32) : null,
      expiresAt: ts + maxAgeMs,
    },
  };
}

export class ShipSource extends PollFeed<Entity> {
  readonly maxAgeMs: number;
  readonly resultsPerSector: number;

  constructor(env: NodeJS.ProcessEnv) {
    const token = env.KPLER_AIS_TOKEN?.trim();
    const user = env.KPLER_AIS_USERNAME?.trim();
    const password = env.KPLER_AIS_PASSWORD;
    const basic = user && password ? "Basic " + Buffer.from(user + ":" + password).toString("base64") : undefined;
    const everyMs = setting(env.KPLER_AIS_POLL_SECONDS, 300, 30, 3600) * 1000;
    const maxAgeMs = setting(env.KPLER_AIS_MAX_AGE_MINUTES, 180, 5, 1440) * 60_000;
    const resultsPerSector = setting(env.KPLER_AIS_RESULTS_PER_SECTOR, 750, 1, 2500);
    super(KPLER_SOURCE, everyMs, token || basic ? async () => {
      const rows: Entity[] = [];
      for (let index = 0; index < SECTORS.length; index += 2) {
        const batch = await Promise.all(SECTORS.slice(index, index + 2).map(async bounds => {
          const { west, south, east, north } = bounds;
          const url = new URL(WFS);
          url.search = new URLSearchParams({
            service: "WFS", version: "1.1.0", request: "GetFeature", typeName: "exactAIS:LVI", outputFormat: "json",
            maxFeatures: String(resultsPerSector), sortBy: "ts_pos_utc+D",
            propertyName: "mmsi,vessel_name,latitude,longitude,heading,cog,sog,source,ts_pos_utc,dt_pos_utc",
            cql_filter: `INTERSECTS(position,POLYGON((${west} ${south},${east} ${south},${east} ${north},${west} ${north},${west} ${south})))`,
          }).toString();
          if (token) url.searchParams.set("authKey", token);
          const response = await upstream(url.toString(), {
            redirect: "error", headers: { Accept: "application/json", ...(!token && basic ? { Authorization: basic } : {}) },
          });
          const data = await response.json() as { type?: string; features?: (Feature | null)[] };
          if (data.type !== "FeatureCollection" || !Array.isArray(data.features) || data.features.length > resultsPerSector) {
            throw new Error("Invalid Kpler GeoJSON");
          }
          const now = Date.now();
          return data.features.flatMap(feature => report(feature, bounds, now, maxAgeMs) ?? []);
        }));
        for (const sector of batch) rows.push(...sector);
      }
      return newest(rows);
    } : undefined);
    this.maxAgeMs = maxAgeMs;
    this.resultsPerSector = resultsPerSector;
    if (!token && !basic) this.status.note = "Add KPLER_AIS_TOKEN or Kpler WFS username and password";
  }
}
