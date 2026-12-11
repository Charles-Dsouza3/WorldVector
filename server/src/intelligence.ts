import { newest, SpatialIndex, validPoint, type Bounds } from "./geo.js";
import { environmentalFeeds, type GeoEvent, type EventLayer } from "./environment.js";
import type { Entity, SourceStatus } from "./types.js";
import { Tracking } from "./tracking.js";

export type StreamLayer = "aircraft" | "ships" | EventLayer;
export type GeoRecord = { layer: StreamLayer; id: string; lat: number; lon: number; ts: number; name: string; source: string;
  details?: GeoEvent["details"]; freshness?: GeoEvent["freshness"] };

export class Intelligence {
  private movement = new SpatialIndex<Entity>([]);
  private environment = new SpatialIndex<GeoEvent>([]);
  private feeds = environmentalFeeds(process.env.FIRMS_MAP_KEY);
  readonly tracking = new Tracking(process.env.DATABASE_URL, process.env.GEOFENCES);
  private weather = new Map<string, GeoEvent>();

  constructor(private shipMaxAgeMs = 1_200_000) {}

  start() { this.feeds.forEach(feed => feed.start()); return this.tracking.start(); }
  stop() { this.feeds.forEach(feed => feed.stop()); return this.tracking.close(); }

  refresh(candidates: Entity[], now = Date.now()) {
    const entities = newest(candidates.filter(e => validPoint(e) && e.ts <= now + 30_000 &&
      (typeof e.meta?.snapshotExpiresAt === "number" ? now < e.meta.snapshotExpiresAt :
        now - e.ts <= (e.type === "ship" ? this.shipMaxAgeMs : 120_000)) &&
      [e.alt, e.speed, e.heading].every(Number.isFinite)));
    const maxAge = { earthquakes: 86_400_000, wildfires: 86_400_000, storms: 2_592_000_000, disasters: 2_592_000_000, weather: 1_800_000 };
    const events = newest([...this.feeds.flatMap(f => f.rows), ...this.weather.values()]
      .filter(e => e.ts <= now + 300_000 && now - e.ts <= maxAge[e.layer] && validPoint(e)));
    this.movement = new SpatialIndex(entities);
    this.environment = new SpatialIndex(events);
    this.tracking.capture(entities.filter(entity => entity.meta?.snapshotFetchedAt === undefined), events, now);
  }

  providers(): Record<string, SourceStatus> {
    return Object.fromEntries(this.feeds.map(f => [f.name, f.status]));
  }

  addWeather(event: GeoEvent) {
    const key = event.lat + "," + event.lon;
    this.weather.delete(key);
    this.weather.set(key, event);
    if (this.weather.size > 128) this.weather.delete(this.weather.keys().next().value!);
  }

  entities(bounds?: Bounds, layers?: Set<StreamLayer>) {
    return this.movement.query(bounds).filter(e => !layers || layers.has(e.type === "ship" ? "ships" : "aircraft"));
  }

  events(bounds?: Bounds, layers?: Set<StreamLayer>) {
    return this.environment.query(bounds).filter(e => !layers || layers.has(e.layer));
  }

  search(bounds?: Bounds, layers?: Set<StreamLayer>, query = "", since = 0): GeoRecord[] {
    const moving: GeoRecord[] = this.entities(bounds, layers).map(e => ({ ...e, layer: e.type === "ship" ? "ships" : "aircraft", source: String(e.meta?.source ?? "Unknown") }));
    const q = query.trim().toLowerCase();
    return [...moving, ...this.events(bounds, layers)].filter(e => e.ts >= since &&
      (!q || e.name.toLowerCase().includes(q) || e.id.toLowerCase().includes(q) ||
        ("details" in e && String(e.details?.category ?? "").toLowerCase().includes(q))));
  }

  cluster(bounds: Bounds | undefined, layers: Set<StreamLayer> | undefined, degrees: number) {
    const cells = new Map<string, { layer: StreamLayer; lat: number; lon: number; count: number }>();
    for (const row of this.search(bounds, layers)) {
      const key = [row.layer, Math.floor((row.lat + 90) / degrees), Math.floor((row.lon + 180) / degrees)].join(":");
      const cell = cells.get(key) ?? { layer: row.layer, lat: 0, lon: 0, count: 0 };
      cell.count++;
      cell.lat += (row.lat - cell.lat) / cell.count;
      cell.lon += (row.lon - cell.lon) / cell.count;
      cells.set(key, cell);
    }
    return [...cells.values()];
  }
}
