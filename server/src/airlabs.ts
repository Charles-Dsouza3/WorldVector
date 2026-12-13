import { newest, validPoint } from "./geo.js";
import { upstream, UpstreamError } from "./providers.js";
import type { Entity } from "./types.js";

type Flight = {
  hex?: string; lat?: number; lng?: number; dir?: number; alt?: number; speed?: number;
  flight_icao?: string; flight_iata?: string; aircraft_icao?: string; status?: string; updated?: number;
  reg_number?: string; dep_iata?: string; dep_icao?: string; arr_iata?: string; arr_icao?: string;
};

export const AIRLABS_SOURCE = "AirLabs";
class AirLabsResponseError extends Error {}

export async function fetchAirLabs(key: string, maxCacheMs: number) {
  const url = new URL("https://airlabs.co/api/v9/flights");
  url.searchParams.set("api_key", key);
  const response = await upstream(url.href, { redirect: "error" }, 31 * 86_400_000);
  const body = await response.json() as { response?: Flight[]; error?: unknown } | null;
  if (body?.error) throw new AirLabsResponseError("AirLabs API rejected the request. Check your API key and quota.");
  if (!Array.isArray(body?.response)) throw new AirLabsResponseError("Invalid AirLabs response");

  const fetchedAt = Date.now();
  const expiresAt = fetchedAt + maxCacheMs;
  const rows = newest(body.response.flatMap((flight, index): Entity[] => {
    if (typeof flight?.lat !== "number" || typeof flight.lng !== "number" ||
        (flight.status && flight.status !== "en-route")) return [];
    const point = { lat: flight.lat, lon: flight.lng };
    if (!validPoint(point)) return [];
    const hex = typeof flight.hex === "string" && /^[0-9a-f]{6}$/i.test(flight.hex) ? flight.hex.toLowerCase() : undefined;
    const callsign = flight.flight_icao || flight.flight_iata;
    const reportTime = Number(flight.updated) * 1000;
    const hasReportTime = Number.isFinite(reportTime) && reportTime > 0;
    if (hasReportTime && (reportTime > fetchedAt + 30_000 || reportTime < fetchedAt - maxCacheMs)) return [];
    return [{
      ...point, type: "aircraft", id: hex ? "ac:" + hex : "ac:airlabs:" + fetchedAt + ":" + index,
      name: callsign || hex?.toUpperCase() || flight.aircraft_icao || "Aircraft",
      ts: hasReportTime ? reportTime : fetchedAt, alt: Number(flight.alt) || 0,
      heading: Number(flight.dir) || 0, speed: Math.max(0, Number(flight.speed) || 0) / 3.6,
      meta: { source: AIRLABS_SOURCE, snapshotExpiresAt: expiresAt, snapshotFetchedAt: fetchedAt,
        timestampBasis: hasReportTime ? "provider report" : "snapshot fetch",
        aircraftType: flight.aircraft_icao ?? null, icao24: hex ?? null, registration: flight.reg_number ?? null,
        flightIata: flight.flight_iata ?? null, flightIcao: flight.flight_icao ?? null,
        departure: flight.dep_iata ?? flight.dep_icao ?? null, arrival: flight.arr_iata ?? flight.arr_icao ?? null },
    }];
  }));
  if (!rows.length) throw new AirLabsResponseError("AirLabs returned no usable aircraft positions");
  return { rows, fetchedAt, expiresAt };
}

export function airLabsFailureNote(error: unknown) {
  return error instanceof UpstreamError || error instanceof AirLabsResponseError
    ? error.message : "Unavailable or invalid response";
}
