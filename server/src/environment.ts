import { newest, validPoint } from "./geo.js";
import { PollFeed, upstream } from "./providers.js";

export const EVENT_LAYERS = ["earthquakes", "wildfires", "storms", "disasters", "weather"] as const;
export type EventLayer = typeof EVENT_LAYERS[number];
export interface GeoEvent {
  id: string;
  layer: EventLayer;
  name: string;
  lat: number;
  lon: number;
  ts: number;
  source: string;
  freshness: "observation" | "delayed" | "forecast";
  details?: Record<string, string | number>;
}

type Feature = {
  id?: string | number;
  geometry?: { type?: string; coordinates?: number[] };
  properties?: Record<string, unknown>;
};

let latestEarthquakes: { at: number; data: { features: Feature[] } } | undefined;
export function cachedEarthquakeFeed() {
  return latestEarthquakes && Date.now() - latestEarthquakes.at < 86_400_000 ? latestEarthquakes.data : undefined;
}

async function earthquakeFeed(): Promise<{ features: Feature[] }> {
  const data = await (await upstream("https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/all_day.geojson")).json();
  if (!Array.isArray(data?.features)) throw new Error("Invalid USGS payload");
  latestEarthquakes = { at: Date.now(), data };
  return data;
}

function coordinates(values?: number[]) {
  const point = { lat: values?.[1] ?? NaN, lon: values?.[0] ?? NaN };
  return validPoint(point) ? point : undefined;
}

function usgsRows(features: Feature[]): GeoEvent[] {
  return features.flatMap(({ id, geometry, properties: p }) => {
    const point = coordinates(geometry?.coordinates);
    if (!id || !point || typeof p?.time !== "number" || typeof p.mag !== "number") return [];
    return [{ ...point, id: "usgs:" + id, layer: "earthquakes", name: String(p.place ?? "Earthquake"),
      ts: p.time, source: "USGS", freshness: "observation", details: { magnitude: p.mag, depthKm: geometry?.coordinates?.[2] ?? 0 } }];
  });
}

export function firmsRows(csv: string): GeoEvent[] {
  const [header, ...lines] = csv.trim().split(/\r?\n/);
  const names = header.split(",");
  const fields = ["latitude", "longitude", "acq_date", "acq_time", "confidence"].map(k => names.indexOf(k));
  if (fields.includes(-1)) throw new Error("Invalid FIRMS payload");
  return newest(lines.flatMap(line => {
    const [lat, lon, day, hm, confidence] = fields.map(i => line.split(",")[i] ?? "");
    if (!lat || !lon || !/^\d{1,4}$/.test(hm)) return [];
    const time = hm.padStart(4, "0");
    const ts = Date.parse(day + "T" + time.slice(0, 2) + ":" + time.slice(2) + ":00Z");
    const point = { lat: Number(lat), lon: Number(lon) };
    if (!validPoint(point) || !Number.isFinite(ts)) return [];
    return [{ ...point, ts, id: "firms:" + [lat, lon, ts].join(":"), layer: "wildfires", name: "VIIRS thermal detection",
      source: "NASA FIRMS", freshness: "delayed", details: { confidence } } satisfies GeoEvent];
  }));
}

async function eonetRows(): Promise<GeoEvent[]> {
  const body = await (await upstream("https://eonet.gsfc.nasa.gov/api/v3/events?status=open&days=30&limit=500")).json() as {
    events?: { id: string; title: string; categories?: { id: string }[]; geometry?: { type: string; coordinates: number[]; date: string }[] }[];
  };
  if (!Array.isArray(body.events)) throw new Error("Invalid EONET payload");
  return body.events.flatMap(e => {
    const locations = (e.geometry ?? []).filter(g => g.type === "Point").sort((a, b) => Date.parse(b.date) - Date.parse(a.date));
    const latest = locations[0];
    const point = coordinates(latest?.coordinates);
    const ts = Date.parse(latest?.date ?? "");
    if (!e.id || !point || !Number.isFinite(ts)) return [];
    const kind = e.categories?.[0]?.id;
    return [{ ...point, id: "eonet:" + e.id, ts, name: e.title, source: "NASA EONET", freshness: "delayed",
      layer: kind === "severeStorms" ? "storms" : kind === "wildfires" ? "wildfires" : "disasters",
      details: { category: kind ?? "natural event" } }];
  });
}

async function gdacsFeatures(host: string): Promise<Feature[]> {
  const body = await (await upstream(`https://${host}/gdacsapi/api/Events/geteventlist/SEARCH`)).json() as { features?: Feature[] };
  if (!Array.isArray(body.features)) throw new Error("Invalid GDACS payload");
  return body.features;
}

export async function gdacsRows(): Promise<GeoEvent[]> {
  const features = await gdacsFeatures("www.gdacs.org").catch(() => gdacsFeatures("data.gdacs.org"));
  return features.flatMap(f => {
    const p = f.properties;
    const point = f.geometry?.type === "Point" ? coordinates(f.geometry.coordinates) : undefined;
    if (!p?.eventid || !point || !p.eventtype) return [];
    const ts = Date.parse(String(p.datemodified ?? p.fromdate ?? ""));
    const start = Date.parse(String(p.fromdate ?? ""));
    if (!Number.isFinite(ts)) return [];
    const kind = String(p.eventtype);
    return [{ ...point, id: "gdacs:" + kind + ":" + p.eventid, ts, name: String(p.name ?? p.eventname ?? kind),
      layer: kind === "TC" ? "storms" : kind === "WF" ? "wildfires" : kind === "EQ" ? "earthquakes" : "disasters",
      source: "GDACS", freshness: "delayed", details: { alertLevel: String(p.alertlevel ?? "Unknown"),
        category: kind === "FL" ? "flood" : kind, ...(Number.isFinite(start) ? { eventStart: new Date(start).toISOString() } : {}) } }];
  });
}

export function environmentalFeeds(key?: string) {
  return [
    new PollFeed("USGS", 60_000, async () => usgsRows((await earthquakeFeed()).features)),
    new PollFeed("NASA EONET", 300_000, eonetRows),
    new PollFeed("GDACS", 300_000, gdacsRows),
    new PollFeed<GeoEvent>("NASA FIRMS", 900_000, key ? async () => firmsRows(await (await upstream(
      "https://firms.modaps.eosdis.nasa.gov/api/area/csv/" + encodeURIComponent(key) + "/VIIRS_NOAA20_NRT/world/1")).text()) : undefined),
  ];
}

type WeatherResult = { current?: Record<string, number | string>; hourly?: Record<string, (number | string | null)[]> };
const variables = "temperature_2m,precipitation,rain,showers,snowfall,weather_code,wind_speed_10m,wind_gusts_10m";
const weatherCache = new Map<string, { until: number; value: Promise<{ current: GeoEvent; hourly: GeoEvent[] }> }>();
export function weatherAt(lat: number, lon: number) {
  lat = Math.round(lat * 10) / 10;
  lon = Math.round(lon * 10) / 10;
  const key = lat + "," + lon;
  const cached = weatherCache.get(key);
  if (cached && cached.until > Date.now()) return cached.value;
  const value = loadWeather(lat, lon).catch(error => {
    if (weatherCache.get(key)?.value === value) weatherCache.delete(key);
    throw error;
  });
  if (weatherCache.size >= 256) weatherCache.delete(weatherCache.keys().next().value!);
  weatherCache.set(key, { until: Date.now() + 300_000, value });
  return value;
}

async function loadWeather(lat: number, lon: number) {
  const params = new URLSearchParams({ latitude: String(lat), longitude: String(lon), current: variables, hourly: variables, forecast_hours: "24", timezone: "UTC" });
  const data = await (await upstream("https://api.open-meteo.com/v1/forecast?" + params)).json() as WeatherResult;
  function record(fields: Record<string, unknown>, current: boolean): GeoEvent | undefined {
    const ts = Date.parse(String(fields.time) + "Z");
    if (!Number.isFinite(ts)) return;
    const details = Object.fromEntries(variables.split(",").flatMap(k => typeof fields[k] === "number" ? [[k, fields[k] as number]] : []));
    return { id: "weather:" + [lat, lon, ts].join(":"), layer: "weather", lat, lon, ts,
      name: current ? "Current conditions (model)" : "Hourly forecast", source: "Open-Meteo", freshness: "forecast", details };
  }
  const current = record(data.current ?? {}, true);
  if (!current) throw new Error("Invalid weather response");
  const hourly = (data.hourly?.time ?? []).flatMap((time, i) =>
    record({ time, ...Object.fromEntries(variables.split(",").map(k => [k, data.hourly?.[k]?.[i]])) }, false) ?? []);
  return { current, hourly };
}
