import { EVENT_LAYERS, type EventLayer } from "./intelligence";
import type { LayerId } from "./types";

export const GLOBE_LAYERS = ["aircraft", "ships", "satellites", ...EVENT_LAYERS.map(layer => layer.id)] as const;
export type GlobeLayer = LayerId | EventLayer;
export type CameraView = { lat: number; lon: number; altitude: number };
export type GlobeView = CameraView & { layers: GlobeLayer[]; density?: boolean };
export type SavedView = GlobeView & { id: string; name: string };

export const HOME_CAMERA: CameraView = { lat: 23, lon: 78, altitude: 2.25 };

export const EXPLORATION_VIEWS: { name: string; description: string; view: GlobeView }[] = [
  { name: "Air traffic", description: "Density over central Europe", view: { lat: 49, lon: 12, altitude: 0.61, layers: ["aircraft"], density: true } },
  { name: "Maritime", description: "Vessels in the Gulf of Finland", view: { lat: 60.2, lon: 24, altitude: 0.21, layers: ["ships"] } },
  { name: "Low Earth orbit", description: "Satellites and orbital paths", view: { lat: 14, lon: 24, altitude: 2.65, layers: ["satellites"] } },
  { name: "Seismic activity", description: "Earthquake reports around Japan", view: { lat: 37, lon: 142, altitude: 0.56, layers: ["earthquakes"] } },
];

export function parseView(hash: string): GlobeView | undefined {
  const params = new URLSearchParams(hash.replace(/^#/, ""));
  const camera = params.get("view")?.split(",");
  if (!camera || camera.length !== 3 || camera.some(value => !value.trim())) return;
  const [lat, lon, altitude] = camera.map(Number);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || !Number.isFinite(altitude) ||
      Math.abs(lat) > 90 || Math.abs(lon) > 180 || altitude < 0.12 || altitude > 8) return;
  const layers = params.get("layers")?.split(",");
  return { lat, lon, altitude, layers: GLOBE_LAYERS.filter(layer => layers ? layers.includes(layer) : true), density: params.get("density") === "1" };
}

export function viewHash({ lat, lon, altitude, layers, density }: GlobeView) {
  const params = new URLSearchParams({ view: [lat.toFixed(4), lon.toFixed(4), altitude.toFixed(4)].join(","), layers: layers.join(",") });
  if (density) params.set("density", "1");
  return "#" + params;
}

const SAVED_VIEWS_KEY = "worldvector:saved-views:v1";
const LEGACY_SAVED_VIEWS_KEY = "gods-eye:saved-views:v1";
export const SAVED_VIEWS_LIMIT = 12;

export function readSavedViews(): SavedView[] {
  try {
    const rows: unknown = JSON.parse(window.localStorage.getItem(SAVED_VIEWS_KEY) ?? window.localStorage.getItem(LEGACY_SAVED_VIEWS_KEY) ?? "[]");
    if (!Array.isArray(rows)) return [];
    return rows.slice(0, SAVED_VIEWS_LIMIT).flatMap(row => {
      if (!row || typeof row.id !== "string" || typeof row.name !== "string" || typeof row.hash !== "string") return [];
      const view = parseView(row.hash);
      return view ? [{ ...view, id: row.id, name: row.name.slice(0, 48) }] : [];
    });
  } catch { return []; }
}

export function writeSavedViews(views: SavedView[]) {
  window.localStorage.setItem(SAVED_VIEWS_KEY, JSON.stringify(views.map(view => ({
    id: view.id, name: view.name, hash: viewHash(view),
  }))));
}
