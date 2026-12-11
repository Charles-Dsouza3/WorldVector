import { VectorTile } from "@mapbox/vector-tile";
import { PbfReader } from "pbf";
import type { Bounds } from "./intelligence";
import type { Entity } from "./types";

export const OPEN_WATERS_NAME = "Open Waters AIS";
const MAX_AGE_SECONDS = 90 * 60;
const MAX_MERCATOR_LAT = 85.05112878;

type Tile = { z: number; x: number; y: number };

export function vesselTiles([west, south, east, north]: Bounds): Tile[] {
  for (let z = 5; z >= 0; z--) {
    const size = 2 ** z;
    const clamp = (n: number) => Math.max(0, Math.min(size - 1, Math.floor(n)));
    const x = (lon: number) => clamp((lon + 180) / 360 * size);
    const y = (lat: number) => {
      const bounded = Math.max(-MAX_MERCATOR_LAT, Math.min(MAX_MERCATOR_LAT, lat)) * Math.PI / 180;
      return clamp((1 - Math.asinh(Math.tan(bounded)) / Math.PI) * size / 2);
    };
    const minY = y(north), maxY = y(south);
    const columns = west <= east ? [[x(west), x(east)]] : [[x(west), size - 1], [0, x(east)]];
    if (columns.reduce((sum, [start, end]) => sum + end - start + 1, 0) * (maxY - minY + 1) > 20) continue;
    const tiles = new Map<string, Tile>();
    for (const [start, end] of columns) {
      for (let column = start; column <= end; column++) {
        for (let row = minY; row <= maxY; row++) tiles.set(column + ":" + row, { z, x: column, y: row });
      }
    }
    return [...tiles.values()];
  }
  return [];
}

export function readVesselTile(buffer: ArrayBuffer, { z, x, y }: Tile, snapshotTime: number): Entity[] {
  const layer = new VectorTile(new PbfReader(buffer)).layers.vessels;
  if (!layer) return [];
  const vessels: Entity[] = [];
  for (let i = 0; i < layer.length; i++) {
    const feature = layer.feature(i);
    if (feature.type !== 1) continue;
    const { mmsi: rawMmsi, name, age_s, kind, sog, hdg, source } = feature.properties;
    const mmsi = String(rawMmsi ?? feature.id ?? "");
    if (!/^\d{9}$/.test(mmsi) || kind !== "vessel" || typeof age_s !== "number" ||
        !Number.isFinite(age_s) || age_s < 0 || age_s > MAX_AGE_SECONDS) continue;
    const { geometry } = feature.toGeoJSON(x, y, z);
    if (geometry.type !== "Point") continue;
    const [lon, lat] = geometry.coordinates;
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lon) > 180 || Math.abs(lat) > 90) continue;
    vessels.push({
      id: "sh:" + mmsi, type: "ship", name: typeof name === "string" && name.trim() ? name.trim().slice(0, 120) : "MMSI " + mmsi,
      lat, lon, alt: 0, speed: typeof sog === "number" && sog >= 0 && sog < 102.3 ? sog * 0.514444 : 0,
      heading: typeof hdg === "number" && hdg >= 0 && hdg < 360 ? hdg : 0,
      ts: snapshotTime - age_s * 1000, meta: {
        mmsi, source: OPEN_WATERS_NAME, aisSource: typeof source === "string" ? source : null,
        expiresAt: snapshotTime + (MAX_AGE_SECONDS - age_s) * 1000,
      },
    });
  }
  return vessels;
}

export async function loadVesselTiles(tiles: Tile[], signal: AbortSignal) {
  const unique = new Map<string, Entity>();
  let failed = 0;
  for (let index = 0; index < tiles.length && !signal.aborted; index += 5) {
    const responses = await Promise.allSettled(tiles.slice(index, index + 5).map(async tile => {
      const url = `https://ais.openwaters.io/v1/vessels/tiles/${tile.z}/${tile.x}/${tile.y}?kind=vessel&max_age=90m&max_age_moving=90m`;
      const response = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(9000)]) });
      if (response.status === 204) return [];
      if (!response.ok) throw new Error("HTTP " + response.status);
      const date = Date.parse(response.headers.get("date") ?? "");
      return readVesselTile(await response.arrayBuffer(), tile, Number.isFinite(date) ? date : Date.now());
    }));
    for (const result of responses) {
      if (result.status === "rejected") { failed++; continue; }
      for (const vessel of result.value) {
        if ((unique.get(vessel.id)?.ts ?? 0) < vessel.ts) unique.set(vessel.id, vessel);
      }
    }
  }
  return { vessels: [...unique.values()].sort((a, b) => b.ts - a.ts).slice(0, 20_000), failed };
}
