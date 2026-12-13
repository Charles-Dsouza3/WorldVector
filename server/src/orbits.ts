import { twoline2satrec, propagate, gstime, eciToGeodetic, degreesLat, degreesLong, degreesToRadians, eciToEcf, ecfToLookAngles } from "satellite.js";
import { cachedTles, type Tle } from "./satellites.js";
import type { Point } from "./geo.js";

function epochOf(tle: Tle) {
  const yy = Number(tle.line1.slice(18, 20));
  const year = yy >= 57 ? 1900 + yy : 2000 + yy;
  return Date.UTC(year, 0, 1) + (Number(tle.line1.slice(20, 32)) - 1) * 86_400_000;
}
export function orbit(tle: Tle) {
  const record = twoline2satrec(tle.line1, tle.line2);
  const epoch = epochOf(tle);
  return {
    id: "sat:" + record.satnum.trim(), name: tle.name, group: tle.group, source: tle.source,
    record, epoch, ageHours: (Date.now() - epoch) / 3_600_000, periodMinutes: 2 * Math.PI / record.no,
  };
}

type Orbit = ReturnType<typeof orbit>;
function position(o: Orbit, ts: number) {
  const date = new Date(ts);
  const pv = propagate(o.record, date);
  if (!pv || typeof pv.position !== "object" || !pv.position) return;
  const gmst = gstime(date);
  const geo = eciToGeodetic(pv.position, gmst);
  if (![geo.latitude, geo.longitude, geo.height].every(Number.isFinite)) return;
  const speedKmh = pv.velocity && typeof pv.velocity === "object"
    ? Math.hypot(pv.velocity.x, pv.velocity.y, pv.velocity.z) * 3600 : undefined;
  return { lat: degreesLat(geo.latitude), lon: degreesLong(geo.longitude), heightKm: geo.height, speedKmh, ts };
}

function describe(o: Orbit) {
  return { id: o.id, name: o.name, group: o.group, epoch: o.epoch, ageHours: o.ageHours, periodMinutes: o.periodMinutes,
    source: o.source, inclinationDegrees: o.record.inclo * 180 / Math.PI, eccentricity: o.record.ecco,
    freshness: "prediction", stale: o.ageHours > 72 };
}

export function satelliteQuery(query: string) {
  const normalized = query.trim().toLowerCase().replace(/^sat:/, "");
  if (["iss", "international space station", "iss (zarya)"].includes(normalized)) return "25544";
  if (["hubble", "hubble space telescope", "hst"].includes(normalized)) return "20580";
  if (["tiangong", "tiangong space station", "tianhe"].includes(normalized)) return "48274";
  return normalized;
}

export function searchOrbits(query: string, limit = 20) {
  const now = Date.now();
  const q = satelliteQuery(query);
  return cachedTles().filter(t => t.name.toLowerCase().includes(q) || t.line1.slice(2, 7).trim() === q)
    .slice(0, limit).map(t => {
      const o = orbit(t);
      return { ...describe(o), position: position(o, now) };
    });
}

export function predictOrbit(id: string, observer?: Point, now = Date.now()) {
  const tle = cachedTles().find(t => "sat:" + t.line1.slice(2, 7).trim() === id);
  if (!tle) return;
  const o = orbit(tle);
  const track = Array.from({ length: 91 }, (_, i) => position(o, now + i * o.periodMinutes * 60_000 / 90)).filter(p => p !== undefined);
  const passes: { start: number; end: number; peakAt: number; peakElevation: number; clipped: boolean }[] = [];
  if (observer && o.ageHours <= 168) {
    const ground = { latitude: degreesToRadians(observer.lat), longitude: degreesToRadians(observer.lon), height: 0 };
    const step = 20_000;
    let current: typeof passes[number] | undefined;
    for (let ts = now; ts <= now + 86_400_000; ts += step) {
      const date = new Date(ts);
      const pv = propagate(o.record, date);
      const elevation = pv && pv.position && typeof pv.position === "object"
        ? ecfToLookAngles(ground, eciToEcf(pv.position, gstime(date))).elevation * 180 / Math.PI : -90;
      if (elevation >= 10) {
        current ??= { start: ts, end: ts, peakAt: ts, peakElevation: elevation, clipped: ts === now };
        current.end = ts;
        if (elevation > current.peakElevation) { current.peakElevation = elevation; current.peakAt = ts; }
      } else if (current) {
        passes.push(current);
        current = undefined;
      }
    }
    if (current) passes.push({ ...current, clipped: true });
  }
  return { ...describe(o), track, passes, horizonHours: 24, passStepSeconds: 20, minimumElevation: 10,
    passStatus: !observer ? "observer_required" : o.ageHours > 168 ? "elements_too_old" : "computed",
    note: "Geometric line of sight, excluding illumination and cloud cover. Timing and elevation depend on the age and quality of the orbital elements." };
}
