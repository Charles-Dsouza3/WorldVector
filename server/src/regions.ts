import { inside, validPoint, type Bounds, type Point } from "./geo.js";

type Ring = [longitude: number, latitude: number][];
type Scope = "boundary" | "bounding_box";
type Region = { label: string; bounds: Bounds; polygons: Ring[][] };
const cache = new Map<string, { expires: number; region: Promise<Region | null> }>();
let nextLookup = 0;

function ringContains(ring: Ring, { lat, lon }: Point) {
  let contained = false;
  const firstLon = ring[0][0];
  const x = lon + 360 * Math.round((firstLon - lon) / 360);
  let priorX = firstLon;
  let priorY = ring[0][1];
  // GeoJSON linear rings include the initial coordinate again at the end.
  for (let i = 1; i < ring.length; i++) {
    const [lng, y] = ring[i];
    const u = lng + 360 * Math.round((priorX - lng) / 360);
    if ((y > lat) !== (priorY > lat) && x < (priorX - u) * (lat - y) / (priorY - y) + u) contained = !contained;
    priorX = u;
    priorY = y;
  }
  return contained;
}

export function inRegion(region: Pick<Region, "bounds" | "polygons">, point: Point, scope: Scope) {
  if (scope === "bounding_box") return inside(point, region.bounds);
  return region.polygons.some(([exterior, ...holes]) =>
    ringContains(exterior, point) && !holes.some(hole => ringContains(hole, point)));
}

type NominatimResult = {
  display_name?: string;
  boundingbox?: string[];
  geojson?: { type?: string; coordinates?: unknown };
};

function parseRing(raw: unknown): Ring | undefined {
  if (!Array.isArray(raw) || raw.length < 4) return;
  const ring = raw.filter((p): p is Ring[number] =>
    Array.isArray(p) && p.length >= 2 && typeof p[0] === "number" && typeof p[1] === "number" && validPoint({ lat: p[1], lon: p[0] }));
  if (ring.length !== raw.length || ring[0][0] !== ring.at(-1)![0] || ring[0][1] !== ring.at(-1)![1]) return;
  return ring;
}

function parseRegion(row: NominatimResult, place: string): Region | null {
  if (row.boundingbox?.length !== 4) return null;
  const [south, north, west, east] = row.boundingbox.map(Number);
  if (!validPoint({ lat: south, lon: west }) || !validPoint({ lat: north, lon: east }) || south > north) return null;
  const shape = row.geojson;
  const candidates = shape?.type === "Polygon" ? [shape.coordinates] : shape?.type === "MultiPolygon" ? shape.coordinates : [];
  const polygons = Array.isArray(candidates) ? candidates.flatMap(candidate => {
    if (!Array.isArray(candidate) || !candidate.length) return [];
    const rings = candidate.map(parseRing);
    return rings.every(r => r !== undefined) ? [rings as Ring[]] : [];
  }) : [];
  return { label: row.display_name || place, bounds: { south, north, west, east }, polygons };
}

async function searchRegion(place: string): Promise<Region | null> {
  const delay = Math.max(0, nextLookup - Date.now());
  if (delay > 3000) return null;
  nextLookup = Date.now() + delay + 1100;
  if (delay) await new Promise(resolve => setTimeout(resolve, delay));
  const base = (process.env.NOMINATIM_URL || "https://nominatim.openstreetmap.org").replace(/\/$/, "");
  const q = new URLSearchParams({ q: place, format: "jsonv2", limit: "1", polygon_geojson: "1", polygon_threshold: "0.005", "accept-language": "en" });
  try {
    const response = await fetch(base + "/search?" + q, {
      headers: { "User-Agent": "WorldVector/0.3 (geospatial research project)" }, signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) return null;
    const rows = await response.json() as NominatimResult[];
    return rows[0] ? parseRegion(rows[0], place) : null;
  } catch { return null; }
}

export function resolveRegion(place: string) {
  const key = place.toLowerCase().trim();
  const prior = cache.get(key);
  if (prior && prior.expires > Date.now()) return prior.region;
  if (cache.size >= 128) cache.delete(cache.keys().next().value!);
  const region = searchRegion(place).then(row => {
    if (!row && cache.get(key)?.region === region) cache.delete(key);
    return row;
  });
  cache.set(key, { expires: Date.now() + 24 * 60 * 60_000, region });
  return region;
}
