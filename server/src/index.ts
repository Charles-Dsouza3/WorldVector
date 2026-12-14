import "dotenv/config";
import http from "node:http";
import { timingSafeEqual } from "node:crypto";
import cors from "cors";
import express from "express";
import { WebSocketServer, WebSocket } from "ws";
import { AircraftSource } from "./aircraft.js";
import { KPLER_SOURCE, ShipSource } from "./ships.js";
import { AVAILABLE_GROUPS, getTles, satelliteIndex } from "./satellites.js";
import { handleCommand } from "./agent.js";
import type { Entity } from "./types.js";
import { calculateRoadRoute, isTravelMode } from "./routing.js";
import { readPlaceInput, searchPlaces } from "./places.js";
import { EVENT_LAYERS, cachedEarthquakeFeed, weatherAt } from "./environment.js";
import { parseBounds, validPoint, type Bounds } from "./geo.js";
import { Intelligence, type StreamLayer } from "./intelligence.js";
import { predictOrbit, searchOrbits } from "./orbits.js";

const PORT = Number(process.env.PORT ?? 4000);
const CORS_ORIGIN = process.env.CORS_ORIGIN ?? "*";
const ACCESS_TOKEN = process.env.STREAM_ACCESS_TOKEN;
const aircraft = new AircraftSource(30_000, process.env.ADSBLOL_REGIONS);
const ais = new ShipSource(process.env);
const intel = new Intelligence(ais.maxAgeMs);
const layers = new Set<string>(["aircraft", "ships", ...EVENT_LAYERS]);
const off = process.env.DISABLE_UPSTREAM_INGESTION === "1";
const app = express();
app.disable("x-powered-by");
app.use(cors({ origin: CORS_ORIGIN === "*" ? true : CORS_ORIGIN }));
app.use(express.json({ limit: "10kb" }));

const stats = { httpRequests: 0, streamSnapshots: 0, streamBytes: 0, streamSkipped: 0 };
app.use((_req, _res, next) => { stats.httpRequests++; next(); });
const buckets = new Map<string, { count: number; expires: number }>();
app.use("/api", (req, res, next) => {
  const heavy = ["/command", "/route", "/weather"].includes(req.path) || req.path.endsWith("/passes");
  const id = (req.ip ?? "unknown") + (heavy ? ":heavy" : ":read");
  const now = Date.now();
  let bucket = buckets.get(id);
  if (!bucket || bucket.expires <= now) {
    if (buckets.size >= 10_000) buckets.delete(buckets.keys().next().value!);
    buckets.set(id, bucket = { count: 0, expires: now + 60_000 });
  }
  if (++bucket.count > (heavy ? 30 : 240)) {
    res.setHeader("Retry-After", Math.ceil((bucket.expires - now) / 1000));
    res.status(429).json({ error: "Rate limit exceeded" });
    return;
  }
  next();
});

function providerStatus() {
  const cutoff = Date.now() - ais.maxAgeMs;
  const ships = { ...ais.status, count: ais.rows.filter(row => row.ts >= cutoff).length,
    note: ais.status.ok ? `Global-sector sample, up to ${ais.resultsPerSector} reports per sector` : ais.status.note };
  return { aircraft: aircraft.status, ships, ...aircraft.providers, [KPLER_SOURCE]: ships, ...intel.providers() };
}
function allowed(token: unknown) {
  if (!ACCESS_TOKEN) return true;
  if (typeof token !== "string" || token.length > 512) return false;
  const supplied = Buffer.from(token);
  const expected = Buffer.from(ACCESS_TOKEN);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}
function parseLayers(value: unknown) {
  if (value === undefined) return undefined;
  const list: unknown[] = typeof value === "string" ? (value ? value.split(",") : []) : Array.isArray(value) ? value : [];
  if ((!Array.isArray(value) && typeof value !== "string") || list.some(item => typeof item !== "string" || !layers.has(item))) throw new Error("Invalid layers");
  return new Set(list as StreamLayer[]);
}
function filters(query: express.Request["query"]) {
  return { bounds: parseBounds(query.bounds), layers: parseLayers(query.layers) };
}
function limit(value: unknown, fallback: number, max: number) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? Math.min(n, max) : fallback;
}
function observer(lat: unknown, lon: unknown) {
  if (typeof lat !== "string" || typeof lon !== "string" || !lat.trim() || !lon.trim()) return;
  const p = { lat: Number(lat), lon: Number(lon) };
  if (validPoint(p)) return p;
}
function snapshot(bounds?: Bounds, enabled?: Set<StreamLayer>, cap = 12000) {
  let entities = intel.entities(bounds, enabled);
  if (entities.length > cap) {
    const ships = entities.filter(e => e.type === "ship");
    const planes = entities.filter(e => e.type === "aircraft");
    const shipCount = Math.min(ships.length, Math.max(Math.floor(cap / 2), cap - planes.length));
    const planeCount = Math.min(planes.length, cap - shipCount);
    const selectedPlanes = planes.length > planeCount && planes[0]?.meta?.snapshotFetchedAt !== undefined
      ? Array.from({ length: planeCount }, (_, index) => planes[Math.floor(index * planes.length / planeCount)])
      : planes.slice(0, planeCount);
    entities = [...selectedPlanes, ...ships.slice(0, shipCount)];
  }
  return { kind: "snapshot", at: Date.now(), entities,
    events: intel.events(bounds, enabled).sort((a, b) => b.ts - a.ts).slice(0, 750) };
}
app.get("/health", (_req, res) => {
  const sources = providerStatus();
  res.json({ ok: true, aircraft: sources.aircraft, ships: sources.ships, sources, storage: intel.tracking.persisted ? "postgres" : process.env.DATABASE_URL ? "degraded" : "memory",
    uptimeSeconds: process.uptime(), streamClients: wss.clients.size, ...stats });
});
app.get("/api/entities", (req, res) => {
  try {
    const f = filters(req.query);
    const entities = intel.entities(f.bounds, f.layers);
    res.json({ at: Date.now(), total: entities.length, entities: entities.slice(0, limit(req.query.limit, 12000, 24000)) });
  } catch { res.status(400).json({ error: "Invalid viewport or layers" }); }
});
app.get("/api/events", (req, res) => {
  try {
    const f = filters(req.query);
    const events = intel.events(f.bounds, f.layers).sort((a, b) => b.ts - a.ts);
    res.json({ at: Date.now(), total: events.length, events: events.slice(0, limit(req.query.limit, 200, 2000)), providers: intel.providers() });
  } catch { res.status(400).json({ error: "Invalid viewport or layers" }); }
});
app.get("/api/search", (req, res) => {
  try {
    const f = filters(req.query);
    const since = req.query.since === undefined ? 0 : Number(req.query.since);
    const q = typeof req.query.q === "string" ? req.query.q.trim().slice(0, 120) : "";
    if (!Number.isFinite(since) || since < 0) throw new Error("Invalid time");
    const results = intel.search(f.bounds, f.layers, q, since).sort((a, b) => b.ts - a.ts);
    res.json({ total: results.length, results: results.slice(0, limit(req.query.limit, 30, 200)) });
  } catch { res.status(400).json({ error: "Invalid viewport, layers or time" }); }
});
app.get("/api/events/history", async (req, res) => {
  const to = Number(req.query.to ?? Date.now());
  const from = Number(req.query.from ?? to - 86_400_000);
  const layer = req.query.layer as typeof EVENT_LAYERS[number] | undefined;
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || to < from ||
      (layer !== undefined && !EVENT_LAYERS.includes(layer))) {
    res.status(400).json({ error: "Invalid event layer or time range" }); return;
  }
  res.json(await intel.tracking.eventHistory(from, to, limit(req.query.limit, 200, 2000), layer));
});
app.get("/api/clusters", (req, res) => {
  try {
    const f = filters(req.query);
    const degrees = limit(req.query.degrees, 10, 45);
    const clusters = intel.cluster(f.bounds, f.layers, degrees);
    res.json({ degrees, total: clusters.length, clusters: clusters.slice(0, 2000) });
  } catch { res.status(400).json({ error: "Invalid viewport or layers" }); }
});
app.get("/api/weather", async (req, res) => {
  const p = observer(req.query.lat, req.query.lon);
  if (!p) { res.status(400).json({ error: "Provide valid lat and lon" }); return; }
  try {
    const forecast = await weatherAt(p.lat, p.lon);
    intel.addWeather(forecast.current);
    res.json(forecast);
  } catch { res.status(502).json({ error: "Open-Meteo unavailable" }); }
});
app.get("/api/earthquakes", (_req, res) => {
  const collection = cachedEarthquakeFeed();
  if (!collection) { res.status(503).json({ error: "USGS has no available snapshot" }); return; }
  res.setHeader("Cache-Control", "public, max-age=60");
  res.json(collection);
});
app.get("/api/tles", async (req, res) => {
  const groups = String(req.query.groups ?? "stations,visual").split(",").filter(g => AVAILABLE_GROUPS.includes(g));
  const max = limit(req.query.limit, 300, 1000);
  res.json({ tles: off ? [] : await getTles([...new Set(groups)], max) });
});
app.get("/api/satellites", (req, res) => {
  const q = typeof req.query.q === "string" ? req.query.q.trim().slice(0, 120) : "";
  res.json({ available: satelliteIndex().length > 0, results: searchOrbits(q, limit(req.query.limit, 20, 100)) });
});
app.get("/api/satellites/:id/passes", (req, res) => {
  const p = observer(req.query.lat, req.query.lon);
  if (!p) { res.status(400).json({ error: "Provide valid observer lat and lon" }); return; }
  const prediction = predictOrbit(req.params.id.startsWith("sat:") ? req.params.id : "sat:" + req.params.id, p);
  if (!prediction) { res.status(404).json({ error: "Satellite unavailable in the current catalog" }); return; }
  res.json(prediction);
});
app.get("/api/history/:id", async (req, res) => {
  const to = Number(req.query.to ?? Date.now());
  const from = Number(req.query.from ?? to - 86_400_000);
  if (!/^(ac:[0-9a-f]{6}|sh:\d{9})$/.test(req.params.id) || !Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || to < from) {
    res.status(400).json({ error: "Invalid entity or time range" }); return;
  }
  res.json(await intel.tracking.trail(req.params.id, from, to, limit(req.query.limit, 2000, 5000)));
});
app.get("/api/alerts", (req, res) => {
  try { res.json({ alerts: intel.tracking.list(req.query.active !== "false", parseBounds(req.query.bounds)) }); }
  catch { res.status(400).json({ error: "Invalid viewport" }); }
});
app.post("/api/alerts/:id/ack", (req, res) => {
  if (!allowed(req.get("authorization")?.replace(/^Bearer /i, ""))) {
    res.status(401).json({ error: "Access token required" }); return;
  }
  const alert = intel.tracking.acknowledge(req.params.id);
  if (!alert) { res.status(404).json({ error: "Alert not found" }); return; }
  res.json({ alert });
});
app.get("/api/places", async (req, res) => {
  const query = typeof req.query.q === "string" ? req.query.q.trim() : "";
  if (query.length < 3 || query.length > 160) {
    res.status(400).json({ error: "Enter between 3 and 160 characters to search for a place." });
    return;
  }
  try {
    res.json({ places: await searchPlaces(query) });
  } catch {
    res.status(502).json({ error: "Place suggestions are temporarily unavailable." });
  }
});
app.post("/api/route", async (req, res) => {
  const origin = readPlaceInput(req.body?.origin);
  const destination = readPlaceInput(req.body?.destination);
  const mode = req.body?.mode;
  if (!origin || !destination || !isTravelMode(mode)) {
    res.status(400).json({ error: "Provide origin, destination and a supported travel mode." });
    return;
  }
  try { res.json(await calculateRoadRoute(origin, destination, mode)); }
  catch (err) {
    console.warn(JSON.stringify({ event: "route_provider_failure" }));
    res.status(502).json({ error: (err as Error).message || "Routing provider unavailable." });
  }
});
// Open Waters tiles are loaded in the browser. Use only the matching viewport
// reports supplied with this question, separately from trusted server feeds.
function commandVessels(value: unknown): Entity[] {
  if (!Array.isArray(value)) return [];
  const now = Date.now();
  return value.slice(0, 5).flatMap((row): Entity[] => {
    if (!row || typeof row.id !== "string" || !/^sh:\d{9}$/.test(row.id) ||
        typeof row.name !== "string" || !row.name.trim() || !validPoint(row) ||
        !Number.isFinite(row.ts) || row.ts < now - 90 * 60_000 || row.ts > now + 30_000 ||
        !Number.isFinite(row.speed) || row.speed < 0 || row.speed > 60 ||
        !Number.isFinite(row.heading) || row.heading < 0 || row.heading >= 360) return [];
    return [{
      id: row.id, name: row.name.trim().slice(0, 120), type: "ship",
      lat: row.lat, lon: row.lon, speed: row.speed, heading: row.heading, alt: 0, ts: row.ts,
      meta: { source: "Open Waters AIS", mmsi: row.id.slice(3) },
    }];
  });
}

app.post("/api/command", async (req, res) => {
  if (!allowed(req.get("authorization")?.replace(/^Bearer /i, ""))) {
    res.status(401).json({ error: "Access token required" }); return;
  }
  const text = typeof req.body?.text === "string" ? req.body.text : "";
  try {
    res.json(await handleCommand(text, {
      entities: () => intel.entities(), satellites: satelliteIndex, intel, sources: providerStatus,
      selectedId: typeof req.body?.selectedId === "string" && /^(ac|sh|sat):[a-z0-9:-]{1,70}$/i.test(req.body.selectedId)
        ? req.body.selectedId : undefined,
      selectedEventId: typeof req.body?.selectedEventId === "string" && req.body.selectedEventId.length <= 160
        ? req.body.selectedEventId : undefined,
      viewportVessels: commandVessels(req.body?.viewportVessels),
      groqKey: process.env.GROQ_API_KEY || undefined,
      groqModel: process.env.GROQ_MODEL ?? "openai/gpt-oss-120b",
      responseMode: req.body?.responseMode === "tool_evidence" ? "tool_evidence" : undefined,
      evaluation: req.body?.evaluation === true,
    }));
  } catch {
    res.status(500).json({ error: "Command failed" });
  }
});

const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true, maxPayload: 4096, perMessageDeflate: false });
server.on("upgrade", (request, socket, head) => {
  const reject = (request.url ?? "/").split("?")[0] !== "/stream" ||
    (CORS_ORIGIN !== "*" && request.headers.origin && request.headers.origin !== CORS_ORIGIN) || wss.clients.size >= 200;
  if (reject) { socket.destroy(); return; }
  wss.handleUpgrade(request, socket, head, ws => wss.emit("connection", ws));
});

type Subscription = { bounds?: Bounds; enabled?: Set<StreamLayer>; authenticated: boolean; alive: boolean; messages: number; window: number };
const subscriptions = new WeakMap<WebSocket, Subscription>();
function send(ws: WebSocket, payload: unknown) {
  if (ws.readyState !== WebSocket.OPEN) return;
  if (ws.bufferedAmount > 1_000_000) { stats.streamSkipped++; return; }
  const wire = JSON.stringify(payload);
  ws.send(wire);
  stats.streamBytes += Buffer.byteLength(wire);
}
function sendSnapshot(ws: WebSocket, sub: Subscription) {
  if (!sub.authenticated || !sub.bounds) return;
  const frame = snapshot(sub.bounds, sub.enabled, 6000);
  stats.streamSnapshots++;
  send(ws, frame);
}
function sendStatus(ws: WebSocket, sub: Subscription) {
  if (sub.authenticated) send(ws, { kind: "status", sources: providerStatus() });
}
wss.on("connection", ws => {
  const sub = { authenticated: !ACCESS_TOKEN, alive: true, messages: 0, window: Date.now() } as Subscription;
  subscriptions.set(ws, sub);
  ws.on("error", () => ws.terminate());
  ws.on("pong", () => { sub.alive = true; });
  const bootstrap = setTimeout(() => {
    if (!sub.authenticated) ws.close(1008, "Authentication required");
    else if (!sub.bounds) {
      sub.bounds = { south: -65, north: 85, west: 0, east: 155 };
      sub.enabled = new Set(["aircraft", "ships"]);
      sendSnapshot(ws, sub);
    }
  }, 3000);
  ws.on("close", () => clearTimeout(bootstrap));
  sendStatus(ws, sub);
  ws.on("message", (raw, binary) => {
    if (Date.now() - sub.window > 10_000) { sub.window = Date.now(); sub.messages = 0; }
    if (binary || ++sub.messages > 20) { ws.close(1008, "Invalid message rate or type"); return; }
    try {
      const msg = JSON.parse(raw.toString());
      if (msg?.kind !== "subscribe") throw new Error("Unknown frame");
      if (!sub.authenticated && !allowed(msg.token)) { ws.close(1008, "Authentication required"); return; }
      const bounds = parseBounds(msg.bounds);
      if (!bounds) throw new Error("Viewport is required");
      const enabled = parseLayers(msg.layers);
      sub.authenticated = true;
      sub.bounds = bounds;
      sub.enabled = enabled;
      sendSnapshot(ws, sub);
      sendStatus(ws, sub);
    } catch { send(ws, { kind: "error", error: "Invalid subscription" }); }
  });
});

function refresh() {
  intel.refresh([...aircraft.entities, ...ais.rows]);
}
const timers = [
  setInterval(() => {
    refresh();
    for (const ws of wss.clients) sendSnapshot(ws, subscriptions.get(ws)!);
  }, 5000),
  setInterval(() => {
    for (const ws of wss.clients) {
      const sub = subscriptions.get(ws)!;
      if (!sub.alive) { ws.terminate(); continue; }
      sub.alive = false;
      ws.ping();
      sendStatus(ws, sub);
    }
  }, 20_000),
];
if (!off) {
  aircraft.start(refresh);
  ais.start();
  void intel.start();
  void getTles(["stations", "visual"]);
  timers.push(setInterval(() => { void getTles(["stations", "visual"]); }, 300_000));
} else {
  void intel.tracking.start();
}
server.listen(PORT, () => console.log(JSON.stringify({ event: "server_listening", port: (server.address() as { port: number }).port })));

let stopping = false;
function shutdown() {
  if (stopping) return;
  stopping = true;
  timers.forEach(clearInterval);
  aircraft.stop();
  ais.stop();
  for (const ws of wss.clients) ws.terminate();
  wss.close();
  server.close();
  void intel.stop();
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

