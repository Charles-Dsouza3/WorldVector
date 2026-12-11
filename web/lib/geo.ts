export const EARTH_RADIUS_M = 6_371_000;
const DEG = Math.PI / 180;

/** Dead-reckon a position forward along its heading (flat-earth approximation, fine for seconds). */
export function advance(
  lat: number,
  lon: number,
  headingDeg: number,
  speedMs: number,
  dtSec: number,
): { lat: number; lon: number } {
  if (speedMs <= 0 || dtSec <= 0) return { lat, lon };
  const dist = speedMs * dtSec;
  const h = headingDeg * DEG;
  const dLat = (dist * Math.cos(h)) / 111_320;
  const cosLat = Math.max(0.05, Math.cos(lat * DEG));
  const dLon = (dist * Math.sin(h)) / (111_320 * cosLat);
  let nLon = lon + dLon;
  if (nLon > 180) nLon -= 360;
  if (nLon < -180) nLon += 360;
  return { lat: Math.max(-89.9, Math.min(89.9, lat + dLat)), lon: nLon };
}

/**
 * globe.gl altitude is a fraction of Earth's radius. Real aircraft altitude (~10 km) is
 * invisible at that scale, so exaggerate it a little. Satellites use true height.
 */
export function aircraftAltFrac(altMeters: number): number {
  return 0.004 + (Math.max(0, altMeters) / EARTH_RADIUS_M) * 6;
}

export function satelliteAltFrac(heightKm: number): number {
  return Math.min(1.5, (heightKm * 1000) / EARTH_RADIUS_M);
}

export function fmtCoord(lat: number, lon: number): string {
  const ns = lat >= 0 ? "N" : "S";
  const ew = lon >= 0 ? "E" : "W";
  return `${Math.abs(lat).toFixed(2)}°${ns} ${Math.abs(lon).toFixed(2)}°${ew}`;
}
