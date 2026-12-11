import { distanceKm } from "./geo.js";
import { resolvePlace, type Place, type PlaceInput } from "./places.js";
import airportRows from "./data/airports.json" with { type: "json" };
import { seaRouteAlternatives } from "searoute-ts";
import { PORTS, lookupPort } from "searoute-ts/ports";

type Airport = Place & { code: string };
const airports: Airport[] = (airportRows as [string, string, number, number][]).map(([code, name, lat, lon]) => ({
  code, label: name + " (" + code + ")", lat, lon,
}));

function nearby<T extends Place>(point: Place, rows: T[], maxKm: number, count: number) {
  return rows.map(place => ({ place, km: distanceKm(point, place) })).filter(row => row.km <= maxKm)
    .sort((a, b) => a.km - b.km).slice(0, count).map(row => row.place);
}

function airGeometry(a: Place, b: Place): [number, number][] {
  const rad = Math.PI / 180;
  const unit = ({ lat, lon }: Place) => [Math.cos(lat * rad) * Math.cos(lon * rad), Math.cos(lat * rad) * Math.sin(lon * rad), Math.sin(lat * rad)];
  const u = unit(a), v = unit(b);
  const dot = Math.max(-1, Math.min(1, u.reduce((s, value, i) => s + value * v[i], 0)));
  const arc = Math.acos(dot);
  const cross = v.map((value, i) => value - dot * u[i]);
  const norm = Math.hypot(...cross);
  if (norm < 1e-9) return [[a.lat, a.lon], [b.lat, b.lon]];
  const steps = Math.max(2, Math.ceil(arc / rad));
  return Array.from({ length: steps + 1 }, (_, i) => {
    const angle = i / steps * arc;
    const [x, y, z] = u.map((value, k) => value * Math.cos(angle) + cross[k] / norm * Math.sin(angle));
    return [Math.atan2(z, Math.hypot(x, y)) / rad, Math.atan2(y, x) / rad];
  });
}

async function airEndpoints(input: PlaceInput) {
  const exact = typeof input === "string" ? airports.find(a => a.code === input.trim().toUpperCase()) : undefined;
  return exact ? [exact] : nearby(await resolvePlace(input), airports, 200, 3);
}

export async function estimateFlight(from: PlaceInput, to: PlaceInput) {
  const [origins, destinations] = await Promise.all([airEndpoints(from), airEndpoints(to)]);
  if (!origins.length || !destinations.length) throw new Error("Choose areas within 200 km of a scheduled-service airport or enter airport codes.");
  if (origins[0].code === destinations[0].code) throw new Error("Both locations use the same nearest airport. Choose different airports for a flight estimate.");
  const pairs = [[origins[0], destinations[0]], [origins[0], destinations[1]], [origins[1], destinations[0]]]
    .filter(([a, b]) => a && b && a.code !== b.code);
  const choices = pairs.map(([origin, destination]) => {
    const km = distanceKm(origin, destination);
    return { origin, destination, label: origin.code + " → " + destination.code, geometry: airGeometry(origin, destination),
      distanceKm: km, durationSeconds: km / 800 * 3600, maneuvers: [] };
  });
  const [primary, ...alternatives] = choices;
  if (!primary || primary.distanceKm <= 0) throw new Error("Choose distinct airports.");
  return { ...primary, alternatives, provider: "OurAirports", mode: "airplane", estimated: true,
    note: "Airport-to-airport great-circle estimate at 800 km/h. Flight availability, schedules and ground transfers are not included." };
}

async function portEndpoint(input: PlaceInput) {
  const exact = typeof input === "string" && /^[a-z]{2}\s?[a-z0-9]{3}$/i.test(input) ? lookupPort(input) : undefined;
  if (exact) return { label: exact.name + " (" + exact.code + ")", lat: exact.coordinates[1], lon: exact.coordinates[0] };
  const place = await resolvePlace(input);
  const ports = Object.entries(PORTS).map(([code, port]) => ({
    label: port.name + " (" + code + ")", lat: port.coordinates[1], lon: port.coordinates[0],
  }));
  const [port] = nearby(place, ports, 100, 1);
  if (!port) throw new Error("No listed seaport within 100 km of " + place.label + ". Choose a coastal area or a port code.");
  return port;
}

export async function estimateShip(from: PlaceInput, to: PlaceInput) {
  const [origin, destination] = await Promise.all([portEndpoint(from), portEndpoint(to)]);
  if (distanceKm(origin, destination) < 1) throw new Error("Choose two different seaports.");
  const paths = seaRouteAlternatives([origin.lon, origin.lat], [destination.lon, destination.lat], {
    k: 3, units: "kilometers", speedKnots: 18, maxSnapDistanceKm: 100, returnPassages: true,
  });
  const choices = paths.flatMap((route, i) => {
    const geometry = route.geometry.coordinates.map(([lon, lat]): [number, number] => [lat, lon]);
    const km = route.properties.length;
    return geometry.length < 2 || !Number.isFinite(km) || km <= 0 ? [] : [{
      origin, destination, geometry, distanceKm: km,
      durationSeconds: (route.properties.durationHours ?? km / (18 * 1.852)) * 3600,
      maneuvers: [], label: i === 0 ? "Shortest sea route" : "Sea alternative " + i,
    }];
  });
  const [primary, ...alternatives] = choices;
  if (!primary) throw new Error("No sea route found between the selected ports. Try two other ports.");
  return { ...primary, alternatives, provider: "Eurostat SeaRoute", mode: "ship", estimated: true,
    note: "Port-to-port sea-network estimate at 18 knots. Ferry schedules, ticket availability and navigational conditions are not included." };
}
