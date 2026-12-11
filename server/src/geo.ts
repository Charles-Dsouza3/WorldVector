export interface Point { lat: number; lon: number }
export interface Bounds { west: number; south: number; east: number; north: number }
export const validPoint = ({ lat, lon }: Point) =>
  Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180;

export function parseBounds(value: unknown): Bounds | undefined {
  if (value === undefined) return undefined;
  const parts = typeof value === "string" ? value.split(",") : Array.isArray(value) ? value : [];
  if (parts.length !== 4 || parts.some(p => typeof p !== "number" && (typeof p !== "string" || !p.trim()))) throw new Error("Invalid bounds");
  const [west, south, east, north] = parts.map(Number);
  if (!validPoint({ lat: south, lon: west }) || !validPoint({ lat: north, lon: east }) || south > north) throw new Error("Invalid bounds");
  return { west, south, east, north };
}

export function inside(p: Point, bounds: Bounds): boolean {
  const { west, south, east, north } = bounds;
  return p.lat >= south && p.lat <= north && (west <= east
    ? p.lon >= west && p.lon <= east
    : p.lon >= west || p.lon <= east);
}

export function distanceKm(a: Point, b: Point): number {
  const rad = Math.PI / 180;
  const x = Math.sin((b.lat - a.lat) * rad / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin((b.lon - a.lon) * rad / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(Math.min(1, Math.max(0, x))));
}

export function newest<T extends { id: string; ts: number }>(rows: Iterable<T>): T[] {
  const seen = new Map<string, T>();
  for (const row of rows) {
    const previous = seen.get(row.id);
    if (!previous || previous.ts < row.ts) seen.set(row.id, row);
  }
  return [...seen.values()];
}

/** Ten-degree buckets for the hot viewport path; exact checks handle edges and antimeridian bounds. */
export class SpatialIndex<T extends Point> {
  private readonly cells = new Map<number, T[]>();
  constructor(private readonly rows: T[]) {
    for (const row of rows) {
      const key = this.y(row.lat) * 36 + this.x(row.lon);
      const bucket = this.cells.get(key);
      if (bucket) bucket.push(row);
      else this.cells.set(key, [row]);
    }
  }
  private x(lon: number) { return Math.min(35, Math.floor((lon + 180) / 10)); }
  private y(lat: number) { return Math.min(17, Math.floor((lat + 90) / 10)); }

  query(bounds?: Bounds): T[] {
    if (!bounds) return this.rows;
    if (bounds.west > bounds.east) {
      return [...this.query({ ...bounds, east: 180 }), ...this.query({ ...bounds, west: -180 })];
    }
    const result: T[] = [];
    for (let y = this.y(bounds.south); y <= this.y(bounds.north); y++) {
      for (let x = this.x(bounds.west); x <= this.x(bounds.east); x++) {
        for (const row of this.cells.get(y * 36 + x) ?? []) if (inside(row, bounds)) result.push(row);
      }
    }
    return result;
  }
}
