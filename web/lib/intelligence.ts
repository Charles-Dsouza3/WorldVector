export const EVENT_LAYERS = [
  { id: "weather", name: "Weather", color: "#82d8cf" },
  { id: "wildfires", name: "Wildfires", color: "#ff9353" },
  { id: "earthquakes", name: "Earthquakes", color: "#ff725a" },
  { id: "storms", name: "Storms", color: "#bbabff" },
  { id: "disasters", name: "Disasters", color: "#f4b4ca" },
] as const;

export type EventLayer = typeof EVENT_LAYERS[number]["id"];
export type Bounds = [west: number, south: number, east: number, north: number];
export type Point = { lat: number; lon: number };
export type GeoEvent = Point & {
  id: string;
  layer: EventLayer;
  name: string;
  ts: number;
  source: string;
  freshness: "observation" | "delayed" | "forecast";
  details?: Record<string, number | string>;
};
export type TrackPoint = Point & { ts: number; source: string };
export type Alert = Point & {
  id: string;
  title: string;
  severity: "info" | "watch" | "high";
  source: string;
  ts: number;
  expiresAt: number;
  entityId?: string;
  acknowledgedAt?: number;
};
export type SearchHit = Point & {
  id: string;
  layer: "aircraft" | "ships" | "satellites" | EventLayer;
  name: string;
  source: string;
  ts: number;
  freshness?: GeoEvent["freshness"];
  details?: GeoEvent["details"];
};

