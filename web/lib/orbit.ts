import * as satellite from "satellite.js";
import type { Tle } from "./types";

export interface Orbiter {
  id: string;
  name: string;
  group: string;
  source: string;
  satrec: satellite.SatRec;
}

export interface OrbitPoint {
  lat: number;
  lon: number;
  heightKm: number;
  speedKmh: number;
}

export function buildOrbiters(tles: Tle[]): Orbiter[] {
  const out: Orbiter[] = [];
  for (const t of tles) {
    try {
      const satrec = satellite.twoline2satrec(t.line1, t.line2);
      // NORAD catalog number sits at columns 3-7 of line 1
      const id = `sat:${t.line1.slice(2, 7).trim()}`;
      out.push({ id, name: t.name, group: t.group, source: t.source ?? "CelesTrak", satrec });
    } catch {
      /* skip malformed TLE */
    }
  }
  return out;
}

export function propagateOrbiter(o: Orbiter, date: Date): OrbitPoint | null {
  const pv = satellite.propagate(o.satrec, date);
  // v6 reports decayed / failed propagation as `false` positions (or null) at runtime
  if (!pv || !pv.position || typeof pv.position !== "object" || !pv.velocity || typeof pv.velocity !== "object") {
    return null;
  }
  const gmst = satellite.gstime(date);
  const geo = satellite.eciToGeodetic(pv.position, gmst);
  const lat = satellite.degreesLat(geo.latitude);
  const lon = satellite.degreesLong(geo.longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || !Number.isFinite(geo.height)) return null;
  const v = pv.velocity;
  const speedKmh = Math.sqrt(v.x * v.x + v.y * v.y + v.z * v.z) * 3600;
  return { lat, lon, heightKm: geo.height, speedKmh };
}
