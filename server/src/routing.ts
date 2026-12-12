import { distanceKm, validPoint } from "./geo.js";
import { resolvePlace, type Place, type PlaceInput } from "./places.js";
import { estimateFlight, estimateShip } from "./transport-estimates.js";

const COSTING = {
  car: "auto", motorcycle: "motorcycle", bicycle: "bicycle", walking: "pedestrian",
  scooter: "motor_scooter", transit: "multimodal",
} as const;

type RoadMode = keyof typeof COSTING;
export type TravelMode = RoadMode | "airplane" | "ship";
export function isTravelMode(mode: unknown): mode is TravelMode {
  return typeof mode === "string" && (Object.hasOwn(COSTING, mode) || mode === "airplane" || mode === "ship");
}

// Valhalla returns a polyline6 shape. Decode it server-side so the browser receives
// ordinary [lat, lon] coordinates and does not need a routing-specific decoder.
function decodePolyline6(encoded: string): [number, number][] {
  let index = 0, lat = 0, lon = 0;
  const coordinates: [number, number][] = [];
  const read = () => {
    let result = 0, shift = 0, byte: number;
    do {
      if (index >= encoded.length) throw new Error("Malformed route geometry.");
      byte = encoded.charCodeAt(index++) - 63;
      if (byte < 0 || byte > 63 || shift > 30) throw new Error("Malformed route geometry.");
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20);
    return (result & 1) ? ~(result >> 1) : (result >> 1);
  };
  while (index < encoded.length) {
    lat += read(); lon += read();
    coordinates.push([lat / 1e6, lon / 1e6]);
  }
  if (coordinates.length < 2 || coordinates.some(([lat, lon]) =>
    !Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180
  )) throw new Error("Routing provider returned invalid coordinates.");
  return coordinates;
}

const DEFAULT_VALHALLA = "https://valhalla1.openstreetmap.de";
const OSRM_PUBLIC = "https://routing.openstreetmap.de";
const OSRM_PROFILES = {
  car: { path: "routed-car", env: "OSRM_CAR_URL" },
  bicycle: { path: "routed-bike", env: "OSRM_BIKE_URL" },
  walking: { path: "routed-foot", env: "OSRM_FOOT_URL" },
} as const;
type OsrmMode = keyof typeof OSRM_PROFILES | "motorcycle";
let nextPublicOsrmRequest = 0;

class ValhallaRouteError extends Error {
  constructor(message: string, readonly distanceLimited: boolean) { super(message); }
}

export async function calculateRoadRoute(originText: PlaceInput, destinationText: PlaceInput, mode: TravelMode) {
  if (mode === "airplane") return estimateFlight(originText, destinationText);
  if (mode === "ship") return estimateShip(originText, destinationText);
  const transitBase = process.env.VALHALLA_TRANSIT_URL?.trim();
  if (mode === "transit" && !transitBase) {
    throw new Error("Transit directions are unavailable because WorldVector has no timetable provider configured.");
  }
  const [origin, destination] = await Promise.all([resolvePlace(originText), resolvePlace(destinationText)]);
  if (distanceKm(origin, destination) < 0.005) throw new Error("Choose a different destination.");
  const base = (mode === "transit" ? transitBase! : process.env.VALHALLA_URL || DEFAULT_VALHALLA).replace(/\/$/, "");
  if (mode === "walking" && base === DEFAULT_VALHALLA && distanceKm(origin, destination) > 100) {
    return osrmRoute(origin, destination, mode);
  }
  try {
    return await valhallaRoute(origin, destination, mode, base);
  } catch (error) {
    const limited = error instanceof ValhallaRouteError && error.distanceLimited;
    if (mode === "walking" || mode === "bicycle" || mode === "car" ||
        (mode === "motorcycle" && (limited || process.env.OSRM_MOTORCYCLE_URL?.trim()))) {
      return osrmRoute(origin, destination, mode);
    }
    if (mode === "transit" && limited) {
      throw new Error("The transit provider does not cover trips of this length. Try a shorter journey or check intercity rail or bus schedules.");
    }
    throw error;
  }
}

async function valhallaRoute(origin: Place, destination: Place, mode: RoadMode, base: string) {
  const payload = {
    locations: [{ lat: origin.lat, lon: origin.lon }, { lat: destination.lat, lon: destination.lon }],
    costing: COSTING[mode],
    units: "kilometers",
    alternates: mode === "transit" ? 0 : 2,
    ...(mode === "transit" ? { date_time: { type: 0 } } : {}),
    shape_format: "polyline6",
    directions_options: { units: "kilometers", language: "en-US" },
  };
  const response = await fetch(base + "/route?json=" + encodeURIComponent(JSON.stringify(payload)), { signal: AbortSignal.timeout(20_000) });
  const body = await response.json() as { trip?: ValhallaTrip; alternates?: { trip?: ValhallaTrip }[]; error?: string; error_code?: number };
  if (!response.ok || !body.trip) {
    const limited = body.error_code === 154 || /path distance exceeds the max distance limit/i.test(body.error ?? "");
    throw new ValhallaRouteError(body.error || "Valhalla could not find a route (" + response.status + ").", limited);
  }
  const primary = parseTrip(body.trip);
  const alternatives = (body.alternates ?? []).slice(0, 2).flatMap(({ trip }) => {
    if (!trip) return [];
    try { return [parseTrip(trip)]; } catch { return []; }
  });
  return { provider: "Valhalla", mode, origin, destination, ...primary, alternatives };
}

async function osrmRoute(origin: Place, destination: Place, mode: OsrmMode) {
  const profile = OSRM_PROFILES[mode === "motorcycle" ? "car" : mode];
  const motorcycleBase = mode === "motorcycle" ? process.env.OSRM_MOTORCYCLE_URL?.trim() : undefined;
  const estimate = mode === "motorcycle" && !motorcycleBase;
  const base = (motorcycleBase || process.env[profile.env]?.trim() || OSRM_PUBLIC + "/" + profile.path).replace(/\/$/, "");
  const publicProvider = new URL(base).origin === OSRM_PUBLIC;
  if (publicProvider) {
    if (Date.now() < nextPublicOsrmRequest) throw new Error("The backup routing provider is busy. Try again in a few seconds.");
    nextPublicOsrmRequest = Date.now() + 1100;
  }
  const waypoints = [origin, destination].map(p => p.lon.toFixed(6) + "," + p.lat.toFixed(6)).join(";");
  const response = await fetch(base + "/route/v1/driving/" + waypoints + "?overview=full&geometries=geojson&steps=true", {
    headers: { "User-Agent": "WorldVector route planner/1.0" }, signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    if (response.status === 429 || response.status >= 500) {
      throw new Error("The backup routing provider is unavailable. Try again shortly.");
    }
    throw new Error("No " + mode + " route was found. Choose endpoints on a connected road or path network.");
  }
  const data = await response.json() as { routes?: {
    distance: number; duration: number; geometry?: { coordinates?: number[][] };
    legs?: { steps?: { distance: number; name?: string; maneuver?: { type?: string; modifier?: string } }[] }[];
  }[] };
  const route = data.routes?.[0];
  const geometry = route?.geometry?.coordinates?.map(([lon, lat]): [number, number] => [lat, lon]) ?? [];
  if (!route || geometry.length < 2 || geometry.some(([lat, lon]) => !validPoint({ lat, lon })) ||
    !Number.isFinite(route.distance) || route.distance <= 0 || !Number.isFinite(route.duration) || route.duration <= 0) {
    throw new Error("No " + mode + " route was found. Choose endpoints on a connected road or path network.");
  }
  const maneuvers = (route.legs ?? []).flatMap(leg => leg.steps ?? []).map(step => {
    const kind = step.maneuver?.type;
    const modifier = step.maneuver?.modifier;
    const action = kind === "arrive" ? "Arrive" : kind === "depart" ? "Depart"
      : kind === "roundabout" || kind === "rotary" ? "Enter the roundabout"
      : [kind && kind !== "new name" ? kind : "Continue", modifier].filter(Boolean).join(" ");
    return { instruction: action[0].toUpperCase() + action.slice(1) + (step.name ? " · " + step.name : ""), distanceKm: step.distance / 1000 };
  });
  return { provider: publicProvider ? "OSRM / FOSSGIS" : "OSRM", mode, origin, destination, geometry,
    distanceKm: route.distance / 1000, durationSeconds: route.duration, maneuvers, alternatives: [],
    ...(estimate ? { estimated: true, note: "Road route uses the car profile. Motorcycle access and travel time are unverified." } : {}) };
}

type ValhallaTrip = {
  summary?: { length: number; time: number };
  legs?: { shape?: string; maneuvers?: { instruction?: string; length?: number; time?: number; type?: number }[] }[];
};

function parseTrip(trip: ValhallaTrip) {
  if (!trip.legs?.length || trip.legs.some(leg => !leg.shape)) throw new Error("Routing provider returned no geometry.");
  const geometry = trip.legs.flatMap((leg, i) => decodePolyline6(leg.shape!).slice(i ? 1 : 0));
  const distanceKm = Number(trip.summary?.length);
  const durationSeconds = Number(trip.summary?.time);
  if (!Number.isFinite(distanceKm) || distanceKm <= 0 || !Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    throw new Error("Routing provider returned invalid distance or duration.");
  }
  return {
    distanceKm, durationSeconds, geometry,
    maneuvers: trip.legs.flatMap(leg => leg.maneuvers ?? []).map(m => ({
      instruction: m.instruction || "Continue",
      distanceKm: m.length ?? 0,
      durationSeconds: m.time ?? 0,
      type: m.type ?? 0,
    })),
  };
}
