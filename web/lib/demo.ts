import type { Entity } from "./types";
import type { GeoEvent, TrackPoint } from "./intelligence";

export const DEMO_SOURCE = "Simulated sample";
export const SAMPLE_TIME = Date.UTC(2026, 0, 15, 12);

function cluster(type: Entity["type"], name: string, lat: number, lon: number, count: number) {
  const slug = name.trim().toLowerCase().replace(/\s+/g, "-");
  return Array.from({ length: count }, (_, index): Entity => {
    const angle = index * 2.39996323;
    const spread = Math.sqrt(index / count) * (type === "aircraft" ? 7 : 0.57);
    return {
      id: `${type === "aircraft" ? "ac" : "sh"}:demo-${slug}-${index}`,
      type,
      name: name + (101 + index),
      lat: lat + Math.cos(angle) * spread,
      lon: lon + Math.sin(angle) * spread * 1.6,
      alt: type === "aircraft" ? 9100 + (index % 14) * 185 : 0,
      heading: (index * 43 + 62) % 360,
      speed: type === "aircraft" ? 198 + (index % 43) : 5 + (index % 7) / 2,
      ts: SAMPLE_TIME,
      meta: { source: DEMO_SOURCE },
    };
  });
}

export const DEMO_ENTITIES = [
  ...cluster("aircraft", "DX", 21, 79, 74),
  ...cluster("aircraft", "DE", 48.4, 11, 85),
  ...cluster("aircraft", "DP", 35.7, 139.8, 37),
  ...cluster("aircraft", "DW", 40.4, -74.3, 66),
  ...cluster("ship", "MV Demo ", 59.85, 25.4, 28),
  ...cluster("ship", "MV Sample ", 1.17, 103.55, 13),
];

export const DEMO_EVENTS: GeoEvent[] = [
  { id: "demo-quake-1", layer: "earthquakes", name: "Sample earthquake off Honshu", lat: 37.7, lon: 143.2,
    ts: SAMPLE_TIME, source: DEMO_SOURCE, freshness: "observation", details: { magnitude: 5.6 } },
  { id: "demo-quake-2", layer: "earthquakes", name: "Sample earthquake near the Izu Islands", lat: 33.6, lon: 139.7,
    ts: SAMPLE_TIME, source: DEMO_SOURCE, freshness: "observation", details: { magnitude: 4.2 } },
];

const SAMPLE_PLACES = [
  { label: "Mumbai", detail: "India", lat: 19.076, lon: 72.878 },
  { label: "Pune", detail: "India", lat: 18.520, lon: 73.857 },
  { label: "Helsinki", detail: "Finland", lat: 60.17, lon: 24.94 },
  { label: "Munich", detail: "Germany", lat: 48.137, lon: 11.575 },
  { label: "Tokyo", detail: "Japan", lat: 35.676, lon: 139.65 },
  { label: "Singapore", detail: "Singapore", lat: 1.352, lon: 103.82 },
  { label: "New York", detail: "United States", lat: 40.713, lon: -74.006 },
];

export function demoPlaces(query: string) {
  return SAMPLE_PLACES.filter(place => `${place.label} ${place.detail}`.toLowerCase().includes(query.toLowerCase()));
}

export function demoTrail(id: string): TrackPoint[] {
  const entity = DEMO_ENTITIES.find(row => row.id === id);
  if (!entity) return [];
  const scale = entity.type === "aircraft" ? 1 : 0.1;
  return Array.from({ length: 25 }, (_, index) => {
    const remaining = 1 - index / 24;
    return {
      lat: entity.lat - remaining * 2 * scale + Math.sin(remaining * Math.PI) * 0.4 * scale,
      lon: entity.lon - remaining * 6 * scale,
      ts: SAMPLE_TIME - (24 - index) * 300_000,
      source: DEMO_SOURCE,
    };
  });
}
