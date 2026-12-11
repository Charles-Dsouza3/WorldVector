import { validPoint, type Point } from "./geo.js";

export type Place = Point & { label: string; detail?: string };
export type PlaceInput = string | Place;
const CACHE_LIMIT = 256;
const cache = new Map<string, { expires: number; result: Promise<Place[]> }>();

export function readPlaceInput(raw: unknown): PlaceInput | undefined {
  if (typeof raw === "string" && raw.trim() && raw.length <= 160) return raw.trim();
  if (!raw || typeof raw !== "object") return;
  const place = raw as Place;
  if (typeof place.label !== "string" || !place.label.trim() || place.label.length > 160 || !validPoint(place)) return;
  return { lat: place.lat, lon: place.lon, label: place.label.trim() };
}

export function searchPlaces(query: string): Promise<Place[]> {
  const key = query.trim().toLowerCase().replace(/\s+/g, " ");
  const cached = cache.get(key);
  if (cached && cached.expires > Date.now()) return cached.result;
  const result = findPlaces(query).then(places => {
    const current = cache.get(key);
    if (!places.length && current?.result === result) current.expires = Date.now() + 15_000;
    return places;
  }).catch(error => {
    if (cache.get(key)?.result === result) cache.delete(key);
    throw error;
  });
  if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value!);
  cache.set(key, { expires: Date.now() + 20 * 60_000, result });
  return result;
}

let photonRetryAt = 0;
async function findPlaces(query: string): Promise<Place[]> {
  if (Date.now() >= photonRetryAt) {
    try {
      const base = (process.env.PHOTON_URL || "https://photon.komoot.io").replace(/\/$/, "");
      const params = new URLSearchParams({ q: query, limit: "7", lang: "en" });
      const response = await fetch(base + "/api/?" + params, { signal: AbortSignal.timeout(6500) });
      if (!response.ok) {
        if ([429, 503].includes(response.status)) photonRetryAt = Date.now() + 60_000;
        throw new Error("Photon unavailable");
      }
      const body = await response.json() as { features?: { geometry?: { coordinates?: number[] }; properties?: Record<string, string | undefined> }[] };
      if (Array.isArray(body.features)) {
        const results = body.features.flatMap(({ geometry, properties }) => {
          if (!properties) return [];
          const label = (properties.name || [properties.street, properties.housenumber].filter(Boolean).join(" ")).slice(0, 160);
          const point = { lon: geometry?.coordinates?.[0] ?? NaN, lat: geometry?.coordinates?.[1] ?? NaN };
          if (!label || !validPoint(point)) return [];
          const context = [...new Set([properties.district, properties.city, properties.state, properties.country])]
            .filter(value => value && value !== label).join(", ");
          return [{ ...point, label, detail: context }];
        });
        const unique = [...new Map(results.map(p => [[p.label, p.detail, p.lat.toFixed(4), p.lon.toFixed(4)].join("|"), p])).values()];
        if (unique.length) return unique;
      }
    } catch { /* Fall back to named places when address search is unavailable. */ }
  }
  const url = "https://geocoding-api.open-meteo.com/v1/search?" + new URLSearchParams({ name: query, count: "7", language: "en" });
  const response = await fetch(url, { signal: AbortSignal.timeout(4500) });
  if (!response.ok) throw new Error("Place search is temporarily unavailable.");
  const data = await response.json() as { results?: { latitude: number; longitude: number; name: string; admin1?: string; country?: string }[] };
  return (data.results ?? []).flatMap(item => {
    const point = { lat: item.latitude, lon: item.longitude };
    return validPoint(point) && item.name ? [{ ...point, label: item.name.slice(0, 160), detail: [item.admin1, item.country].filter(Boolean).join(", ") }] : [];
  });
}

export async function resolvePlace(input: PlaceInput): Promise<Place> {
  if (typeof input !== "string") return input;
  const coordinate = input.match(/^\s*(-?\d{1,2}(?:\.\d+)?)\s*,\s*(-?\d{1,3}(?:\.\d+)?)\s*$/);
  if (coordinate) {
    const point = { lat: Number(coordinate[1]), lon: Number(coordinate[2]) };
    if (!validPoint(point)) throw new Error("Enter valid latitude and longitude values.");
    return { ...point, label: point.lat.toFixed(4) + ", " + point.lon.toFixed(4) };
  }
  const [place] = await searchPlaces(input);
  if (!place) throw new Error('No place matched "' + input + '". Try a nearby area or select a suggestion.');
  return { ...place, label: [place.label, place.detail].filter(Boolean).join(", ") };
}
