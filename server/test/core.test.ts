import { afterEach, describe, expect, it, vi } from "vitest";
import { distanceKm, newest, parseBounds, SpatialIndex } from "../src/geo.js";
import { firmsRows, gdacsRows, weatherAt } from "../src/environment.js";
import { PollFeed, upstream } from "../src/providers.js";
import { Tracking } from "../src/tracking.js";
import { toolArguments, handleCommand } from "../src/agent.js";
import { AircraftSource } from "../src/aircraft.js";
import { calculateRoadRoute } from "../src/routing.js";
import { readPlaceInput, searchPlaces } from "../src/places.js";
import { Intelligence } from "../src/intelligence.js";
import type { Entity } from "../src/types.js";
import { satelliteQuery } from "../src/orbits.js";
import { inRegion } from "../src/regions.js";

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

it("indexes viewport boundaries across the antimeridian", () => {
  const index = new SpatialIndex([{ lat: 2, lon: 179 }, { lat: 2, lon: -178 }, { lat: 2, lon: 5 }]);
  expect(index.query(parseBounds("170,0,-170,5"))).toHaveLength(2);
  expect(() => parseBounds(["", 0, 1, 2])).toThrow();
  expect(() => parseBounds("0,90,5,-90")).toThrow();
  expect(distanceKm({ lat: 0, lon: 179 }, { lat: 0, lon: -179 })).toBeCloseTo(222.39, 2);
  expect(newest([{ id: "a", ts: 3 }, { id: "a", ts: 2 }])).toEqual([{ id: "a", ts: 3 }]);
});

it("normalizes FIRMS timestamps and drops invalid and repeated detections", () => {
  const header = "latitude,longitude,acq_date,acq_time,confidence";
  const detection = "12.4,-18.5,2026-12-08,0030,h";
  const rows = firmsRows([header, detection, detection, "95,3,2026-12-08,1200,n"].join("\n"));
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ ts: Date.parse("2026-12-08T00:30Z"), freshness: "delayed", source: "NASA FIRMS" });
  expect(() => firmsRows("Invalid key")).toThrow();
});

it("uses the GDACS data host when its primary GeoJSON feed fails", async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ error: "Unexpected response" }))
    .mockResolvedValueOnce(Response.json({ features: [{
      geometry: { type: "Point", coordinates: [72, 19] },
      properties: { eventid: 23, eventtype: "FL", name: "Flood", fromdate: "2026-12-10" },
    }] }));
  vi.stubGlobal("fetch", fetch);

  expect(await gdacsRows()).toMatchObject([{ id: "gdacs:FL:23", source: "GDACS", lat: 19, lon: 72 }]);
  expect(fetch).toHaveBeenNthCalledWith(2,
    "https://data.gdacs.org/gdacsapi/api/Events/geteventlist/SEARCH", expect.anything());
});

it("uses one AMSAT fetch for both unavailable CelesTrak groups and retains attribution", async () => {
  const iss = [
    "ISS (ZARYA)",
    "1 25544U 98067A   26344.55044189  .00007326  00000-0  13703-3 0  9990",
    "2 25544  51.6301 145.6523 0007214 116.1012 244.0720 15.49825926599141",
  ].join("\n");
  const fetch = vi.fn(async (url: string) => {
    if (url.includes("celestrak.org")) return new Response("Unavailable", { status: 503 });
    return new Response(iss);
  });
  vi.stubGlobal("fetch", fetch);

  const { getTles, cachedTles } = await import("../src/satellites.js");
  const catalog = await getTles(["stations", "visual"]);
  expect(catalog).toMatchObject([{ name: "ISS (ZARYA)", group: "stations", source: "AMSAT" }]);
  expect(cachedTles()).toEqual(catalog);
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(fetch).toHaveBeenLastCalledWith("https://www.amsat.org/tle/current/nasabare.txt", expect.anything());

  const deps = { entities: () => [], satellites: () => [{ id: "sat:25544", name: "ISS (ZARYA)" }],
    groqModel: "fixture", selectedId: "sat:25544" };
  expect((await handleCommand("What is the NORAD ID?", deps)).reply).toContain("25544");
  expect((await handleCommand("What is Element epoch?", deps)).reply).toMatch(/2026-12-10T\d{2}:\d{2}:\d{2}/);
});


it("backs off a failed provider and keeps its last valid rows", async () => {
  vi.useFakeTimers();
  const load = vi.fn<() => Promise<number[]>>().mockResolvedValueOnce([1]).mockRejectedValue(new Error("offline"));
  const feed = new PollFeed("test adapter", 1000, load);
  feed.start();
  await vi.advanceTimersByTimeAsync(1000);
  expect(feed.rows).toEqual([1]);
  expect(feed.status.ok).toBe(false);
  await vi.advanceTimersByTimeAsync(1999);
  expect(load).toHaveBeenCalledTimes(2);
  feed.stop();
});

it("honors upstream Retry-After", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 429, headers: { "Retry-After": "30" } })));
  await expect(upstream("https://example.invalid")).rejects.toMatchObject({ status: 429, retryMs: 30000 });
});

it("switches from rate-limited OpenSky to normalized regional ADS-B", async () => {
  vi.stubGlobal("fetch", vi.fn(async (url: string) => String(url).includes("opensky-network.org")
    ? new Response(null, { status: 429, headers: { "Retry-After": "60" } })
    : Response.json({ ac: [
      { hex: "ABC123", lat: 10, lon: 20, alt_baro: 10000, gs: 200, squawk: "7700", seen: 2 },
      { hex: "abc123", lat: 10, lon: 30, seen: 20 },
      { hex: "fffaaa", lat: 90.1, lon: 30, seen: 0 },
    ] })));
  const source = new AircraftSource(30000, "10,20,100", {});
  await new Promise<void>(resolve => source.start(resolve));
  source.stop();
  expect(source.providers.OpenSky.ok).toBe(false);
  expect(source.providers["ADSB.lol"].ok).toBe(true);
  expect(source.entities).toHaveLength(1);
  expect(source.entities[0]).toMatchObject({ id: "ac:abc123", lon: 20, alt: 3048, meta: { squawk: "7700" } });
});

it("distinguishes rejected OpenSky OAuth credentials from a regional coverage gap", async () => {
  const request = vi.fn(async (url: string) => url.includes("/protocol/openid-connect/token")
    ? Response.json({ error: "unauthorized_client" }, { status: 401 })
    : Response.json({ ac: [] }));
  vi.stubGlobal("fetch", request);
  const source = new AircraftSource(30_000, "10,20,100", { OPENSKY_CLIENT_ID: "test", OPENSKY_CLIENT_SECRET: "fixture" });
  await new Promise<void>(resolve => source.start(resolve));
  source.stop();
  expect(source.providers.OpenSky.note).toContain("OAuth rejected the API client (HTTP 401)");
  expect(source.providers["ADSB.lol"].ok).toBe(true);
  expect(request).toHaveBeenCalledTimes(2);
});

it.each([
  ["token timeout", "OpenSky OAuth token request timed out"],
  ["states connection failure", "OpenSky aircraft states request failed to connect (ECONNRESET)"],
  ["empty snapshot", "OpenSky aircraft states returned no recent airborne positions (0 states received)"],
])("reports safe diagnostics for an OpenSky %s", async (scenario, note) => {
  const fetch = vi.fn(async (url: string) => {
    if (url.includes("auth.opensky-network.org")) {
      if (scenario === "token timeout") throw new DOMException("private request detail", "TimeoutError");
      return Response.json({ access_token: "test-token" });
    }
    if (url.includes("opensky-network.org")) {
      if (scenario === "states connection failure") {
        throw new TypeError("private request detail", { cause: { code: "ECONNRESET" } });
      }
      return Response.json({ time: Math.floor(Date.now() / 1000), states: [] });
    }
    return Response.json({ ac: [] });
  });
  vi.stubGlobal("fetch", fetch);
  const source = new AircraftSource(30_000, "10,20,100", { OPENSKY_CLIENT_ID: "fixture", OPENSKY_CLIENT_SECRET: "fixture" });
  await new Promise<void>(resolve => source.start(resolve));
  source.stop();
  expect(source.providers.OpenSky).toMatchObject({ ok: false, note });
});

it("sends the ADSB.lol key only to its regional endpoint and honors long cooldowns", async () => {
  vi.useFakeTimers();
  let source: AircraftSource | undefined;
  try {
    const request = vi.fn(async (_url: string, _options?: RequestInit) =>
      new Response(null, { status: 429, headers: { "Retry-After": "7200" } }));
    vi.stubGlobal("fetch", request);
    source = new AircraftSource(30_000, "10,20,100", {
      AIRCRAFT_PROVIDER: "adsblol", ADSBLOL_API_KEY: "fixture-key",
    });
    await new Promise<void>(resolve => source!.start(resolve));
    expect(request).toHaveBeenCalledTimes(1);
    const [url, options] = request.mock.calls[0];
    expect(url).toBe("https://api.adsb.lol/v2/point/10/20/100");
    expect(new Headers(options?.headers).get("x-api-key")).toBe("fixture-key");
    expect(options?.redirect).toBe("error");
    expect(source.status.note).toContain("retrying in 7200s");
    await vi.advanceTimersByTimeAsync(7_199_000);
    expect(request).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(request).toHaveBeenCalledTimes(2);
  } finally {
    source?.stop();
    vi.useRealTimers();
  }
});

it("falls back to a shared AirLabs worldwide snapshot and respects its hourly polling interval", async () => {
  vi.useFakeTimers();
  const now = Date.now();
  const request = vi.fn(async (value: string, _options?: RequestInit) => {
    const url = new URL(value);
    if (url.hostname === "opensky-network.org" || url.hostname === "api.adsb.lol") {
      return new Response(null, { status: 429, headers: { "Retry-After": "86400" } });
    }
    return Response.json({ response: [
      { hex: "AB1234", lat: 40, lng: -74, speed: 720, alt: 9000, updated: Date.now() / 1000 },
      { aircraft_icao: "A320", lat: -34, lng: 151, dir: 220 },
      { hex: "cd5678", lat: 51, lng: 0, status: "landed" },
      { hex: "ef1234", lat: 91, lng: 0 },
    ] });
  });
  vi.stubGlobal("fetch", request);
  const source = new AircraftSource(30_000, "10,20,100", { AIRLABS_API_KEY: "fixture" });
  try {
    await new Promise<void>(resolve => source.start(resolve));
    expect(source.status).toMatchObject({ ok: true, count: 2, note: expect.stringContaining("AirLabs worldwide snapshot") });
    expect(source.entities).toMatchObject([
      { id: "ac:ab1234", lon: -74, speed: 200, alt: 9000, ts: now, meta: { source: "AirLabs" } },
      { id: expect.stringMatching(/^ac:airlabs:/), lon: 151, name: "A320", meta: { timestampBasis: "snapshot fetch" } },
    ]);
    expect(request.mock.calls.map(([url]) => new URL(url).hostname))
      .toEqual(["opensky-network.org", "api.adsb.lol", "airlabs.co"]);
    const [url, init] = request.mock.calls[2];
    expect(new URL(url).searchParams.toString()).toBe("api_key=fixture");
    expect(init?.redirect).toBe("error");

    const airLabsRequests = () => request.mock.calls.filter(([url]) => new URL(url).hostname === "airlabs.co");
    await vi.advanceTimersByTimeAsync(3_599_000);
    const intel = new Intelligence();
    intel.refresh(source.entities);
    expect(intel.entities()).toHaveLength(2);
    expect((await intel.tracking.trail("ac:ab1234", now - 1000, Date.now(), 10)).points).toEqual([]);
    expect(airLabsRequests()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(airLabsRequests()).toHaveLength(2);
  } finally {
    source.stop();
  }
});

it("uses worldwide AirLabs snapshots first and skips OpenSky and regional polling", async () => {
  const request = vi.fn(async (_url: string) =>
    Response.json({ response: [{ hex: "ab1234", lat: -34, lng: 151 }] }));
  vi.stubGlobal("fetch", request);
  const source = new AircraftSource(30_000, "10,20,100", {
    AIRCRAFT_PROVIDER: "airlabs", AIRLABS_API_KEY: "fixture",
    OPENSKY_CLIENT_ID: "test", OPENSKY_CLIENT_SECRET: "fixture",
  });
  await new Promise<void>(resolve => source.start(resolve));
  source.stop();

  expect(request.mock.calls.map(([url]) => new URL(url).hostname)).toEqual(["airlabs.co"]);
  expect(source.status).toMatchObject({ ok: true, count: 1, note: expect.stringContaining("AirLabs worldwide snapshot") });
  expect(source.entities[0].meta?.source).toBe("AirLabs");
  expect(source.providers.OpenSky.note).toBe("Disabled by AIRCRAFT_PROVIDER=airlabs");
});

it("serves regional ADSB.lol after AirLabs fails and switches back on its next successful poll", async () => {
  vi.useFakeTimers();
  let airLabsCalls = 0;
  const request = vi.fn(async (url: string) => {
    if (new URL(url).hostname !== "airlabs.co") {
      return Response.json({ ac: [{ hex: "ba4321", lat: 10, lon: 20, seen_pos: 1 }] });
    }
    if (++airLabsCalls === 1) return new Response(null, { status: 503 });
    return Response.json({ response: [{ hex: "ab1234", lat: -34, lng: 151 }] });
  });
  vi.stubGlobal("fetch", request);
  const source = new AircraftSource(30_000, "10,20,100", { AIRCRAFT_PROVIDER: "airlabs", AIRLABS_API_KEY: "fixture" });
  try {
    await new Promise<void>(resolve => source.start(resolve));
    expect(source.entities[0].meta?.source).toBe("ADSB.lol");
    await vi.advanceTimersByTimeAsync(3_599_000);
    expect(source.entities[0].meta?.source).toBe("ADSB.lol");
    expect(airLabsCalls).toBe(1);

    await vi.advanceTimersByTimeAsync(1000);
    expect(airLabsCalls).toBe(2);
    expect(source.entities[0].meta?.source).toBe("AirLabs");
    expect(source.status.note).toContain("AirLabs worldwide snapshot");
  } finally {
    source.stop();
  }
});

it("keeps AirLabs on standby while ADSB.lol supplies aircraft", async () => {
  const request = vi.fn(async (url: string) => url.includes("opensky-network.org")
    ? new Response(null, { status: 503 })
    : Response.json({ ac: [{ hex: "ab1234", lat: 10, lon: 20, seen_pos: 1 }] }));
  vi.stubGlobal("fetch", request);
  const source = new AircraftSource(30_000, "10,20,100", { AIRLABS_API_KEY: "fixture" });
  await new Promise<void>(resolve => source.start(resolve));
  source.stop();
  expect(source.entities[0].meta?.source).toBe("ADSB.lol");
  expect(source.providers.AirLabs).toMatchObject({ ok: false, note: "Worldwide snapshot standby" });
  expect(request).toHaveBeenCalledTimes(2);
});

it("labels Open-Meteo current values and hourly estimates as model forecasts", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({
    current: { time: "2026-12-08T00:00", temperature_2m: 10 },
    hourly: { time: ["2026-12-08T01:00"], temperature_2m: [11] },
  })));
  const result = await weatherAt(11.12, 22.24);
  expect(result.current).toMatchObject({ lat: 11.1, lon: 22.2, freshness: "forecast", details: { temperature_2m: 10 } });
  expect(result.hourly[0].details?.temperature_2m).toBe(11);
});

it("preserves travel modes and parses Valhalla alternate trips", async () => {
  const trip = { summary: { length: 12, time: 1200 }, legs: [{ shape: "??AA", maneuvers: [{ instruction: "Continue" }] }] };
  const fetcher = vi.fn(async (_url: string) => Response.json({ trip, alternates: [{ trip: { ...trip, summary: { length: 14, time: 1500 } } }, {}] }));
  vi.stubGlobal("fetch", fetcher);
  const route = await calculateRoadRoute("10,20", "11,21", "bicycle");
  expect(route.alternatives).toHaveLength(1);
  expect(route.alternatives[0].distanceKm).toBe(14);
  expect(JSON.parse(new URL(fetcher.mock.calls[0][0]).searchParams.get("json")!)).toMatchObject({ costing: "bicycle", alternates: 2 });
});

it("resolves area suggestions and validates selected coordinates", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ features: [
    { properties: { name: "Bandra West", city: "Mumbai" }, geometry: { coordinates: [72.83, 19.06] } },
    { properties: { name: "Invalid" }, geometry: { coordinates: [72, 95] } },
  ] })));
  expect(await searchPlaces("Bandra Wes")).toEqual([{ label: "Bandra West", detail: "Mumbai", lat: 19.06, lon: 72.83 }]);
  expect(readPlaceInput({ label: "A", lat: 95, lon: 0 })).toBeUndefined();
  expect(readPlaceInput({ label: "B", lat: 19.06, lon: 72.83, extra: true })).toEqual({ label: "B", lat: 19.06, lon: 72.83 });
});

it("uses the pedestrian fallback for a walk beyond the public Valhalla limit", async () => {
  const fetcher = vi.fn(async (_url: string) => Response.json({ routes: [{
    distance: 178419, duration: 122000, geometry: { coordinates: [[72.8777, 19.076], [73.8567, 18.5204]] },
  }] }));
  vi.stubGlobal("fetch", fetcher);
  const route = await calculateRoadRoute("19.076,72.8777", "18.5204,73.8567", "walking");
  expect(fetcher.mock.calls[0][0]).toContain("/routed-foot/");
  expect(route).toMatchObject({ mode: "walking", distanceKm: 178.419, geometry: [[19.076, 72.8777], [18.5204, 73.8567]] });
});

it.each([
  ["car", "OSRM_CAR_URL", "driving", undefined],
  ["bicycle", "OSRM_BIKE_URL", "cycling", undefined],
  ["motorcycle", "OSRM_CAR_URL", "driving", true],
  ["motorcycle", "OSRM_MOTORCYCLE_URL", "motorcycle", undefined],
] as const)("returns a long %s route through the configured OSRM profile", async (mode, variable, profile, estimated) => {
  const base = "https://example.test/" + profile;
  vi.stubEnv(variable, base);
  const fetcher = vi.fn(async (url: string) => {
    if (!url.startsWith(base + "/")) return Response.json({
      error_code: 154, error: "Path distance exceeds the max distance limit: 150000 meters",
    }, { status: 400 });
    return Response.json({ routes: [{
      distance: 1899507, duration: 130000, geometry: { coordinates: [[73, 19], [88, 22]] },
    }] });
  });
  vi.stubGlobal("fetch", fetcher);
  try {
    const route = await calculateRoadRoute("19,73", "22,88", mode);
    expect(fetcher.mock.calls[1][0]).toContain(base + "/route/");
    expect(route).toMatchObject({ mode, provider: "OSRM", distanceKm: 1899.507, geometry: [[19, 73], [22, 88]] });
    expect("estimated" in route ? route.estimated : undefined).toBe(estimated);
    if (estimated) expect(route).toHaveProperty("note", expect.stringContaining("car profile"));
  } finally {
    vi.unstubAllEnvs();
  }
});

it("explains missing transit timetable configuration before making a route request", async () => {
  vi.stubEnv("VALHALLA_TRANSIT_URL", "");
  const fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);
  try {
    await expect(calculateRoadRoute("19,73", "22,88", "transit")).rejects.toThrow("no timetable provider configured");
    expect(fetcher).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllEnvs();
  }
});

it("labels direct airport geometry as an estimate", async () => {
  const route = await calculateRoadRoute("BOM", "DEL", "airplane");
  expect(route).toMatchObject({ estimated: true, mode: "airplane", label: "BOM → DEL" });
  expect(route.geometry.length).toBeGreaterThan(2);
  expect(route.distanceKm).toBeGreaterThan(1000);
});

it("filters viewport subscriptions by enabled layer and rejects stale or duplicate positions", () => {
  const now = Date.now();
  const intel = new Intelligence();
  const row = { id: "ac:abc123", name: "Sample", type: "aircraft" as const, lat: 0, lon: 178, alt: 4000,
    speed: 100, heading: 90, ts: now, meta: { source: "Fixture" } };
  intel.refresh([row, { ...row, ts: now - 2000 }, { ...row, id: "ac:abc124", ts: now - 130_000 }], now);
  const bounds = parseBounds("170,-10,-170,10");
  expect(intel.entities(bounds, new Set(["aircraft"]))).toEqual([row]);
  expect(intel.entities(bounds, new Set(["ships"]))).toEqual([]);
  expect(intel.entities(parseBounds("-5,-5,5,5"))).toEqual([]);
});

describe("history and alerts", () => {
  const makeAircraft = (ts: number, lon = 0) => ({
    id: "ac:abcd12", name: "Test aircraft", type: "aircraft" as const, lat: 0, lon, alt: 9000, heading: 90, speed: 200, ts,
    meta: { source: "Test adapter", squawk: "7700" },
  });
  const record = () => {
    const now = Date.now();
    const first = makeAircraft(now - 40000);
    return { first, next: makeAircraft(now, 2), now };
  };

  it("samples trails, deduplicates squawks and records geofence changes", async () => {
    const { first, next, now } = record();
    const tracking = new Tracking(undefined, "test=-1,-1,1,1");
    tracking.capture([first], []);
    tracking.capture([next], []);
    tracking.capture([next], []);
    expect((await tracking.trail(first.id, now - 60000, now)).points).toHaveLength(2);
    const alerts = tracking.list(true);
    expect(alerts.filter(a => a.title.includes("squawk"))).toHaveLength(1);
    expect(alerts.some(a => a.title.includes("exited test"))).toBe(true);
    expect(alerts.some(a => a.title.includes("possible position anomaly"))).toBe(true);
    expect(tracking.acknowledge(alerts[0].id)?.acknowledgedAt).toBeGreaterThan(0);
  });

  it.skipIf(!process.env.TEST_DATABASE_URL)("commits positions to PostgreSQL and reads them after restart", async () => {
    const { first, next, now } = record();
    const writer = new Tracking(process.env.TEST_DATABASE_URL);
    const reader = new Tracking(process.env.TEST_DATABASE_URL);
    try {
      await writer.start();
      writer.capture([first], [{ id: "test:quake", ts: now, lat: 0, lon: 1, name: "Fixture earthquake",
        layer: "earthquakes", source: "Fixture", freshness: "observation", details: { magnitude: 5 } }]);
      await vi.waitFor(async () => expect((await reader.trail(first.id, first.ts, first.ts)).points).toHaveLength(1));
      await vi.waitFor(async () => expect((await reader.eventHistory(now, now, 10, "earthquakes")).events).toHaveLength(1));
      writer.capture([next], []);
      await vi.waitFor(async () => expect((await reader.trail(first.id, first.ts, now)).points).toHaveLength(2));
      expect((await reader.trail(first.id, first.ts, now)).status).toBe("postgres");
    } finally { await writer.close(); await reader.close(); }
  });
});

it("rejects invalid tool arguments and unregistered tools", () => {
  expect(toolArguments("set_layer", '{"layer":"ships","visible":true}')).toEqual({ layer: "ships", visible: true });
  expect(toolArguments("set_layer", '{"layer":"ships","visible":"yes"}')).toBeUndefined();
  expect(toolArguments("fly_to", '{"altitude":2}')).toBeUndefined();
  expect(toolArguments("get_alerts", '{"__proto__":{}}')).toBeUndefined();
  expect(toolArguments("track_history", '{"id":"sh:123456789","hours":190}')).toBeUndefined();
  expect(toolArguments("search_intelligence", '{"radius_km":100,"layer":"wildfires"}')).toBeDefined();
});

it("counts disconnected regions by their polygons and preserves explicitly requested bounding boxes", () => {
  const region: Parameters<typeof inRegion>[0] = {
    bounds: { west: -70, south: 10, east: 9, north: 56 },
    polygons: [
      [[[3, 50], [8, 50], [8, 55], [3, 55], [3, 50]], [[4, 51], [5, 51], [5, 52], [4, 52], [4, 51]]],
      [[[-69, 11], [-67, 11], [-67, 13], [-69, 13], [-69, 11]]],
    ],
  };
  expect(inRegion(region, { lat: 53, lon: 6 }, "boundary")).toBe(true);
  expect(inRegion(region, { lat: 12, lon: -68 }, "boundary")).toBe(true);
  expect(inRegion(region, { lat: 51.5, lon: 4.5 }, "boundary")).toBe(false);
  expect(inRegion(region, { lat: 48, lon: -12 }, "boundary")).toBe(false);
  expect(inRegion(region, { lat: 48, lon: -12 }, "bounding_box")).toBe(true);
});

it("returns a retryable model issue when Groq rate-limits a command", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 429, headers: { "Retry-After": "17" } })));
  const response = await handleCommand("Show aircraft above 35,000 feet.", {
    entities: () => [], satellites: () => [], groqKey: "fixture", groqModel: "openai/gpt-oss-120b",
  });
  expect(response).toMatchObject({ engine: "rules", modelIssue: { code: "rate_limited", retryAfterSeconds: 17 } });
});

it("preserves the real aircraft sample when Groq rate-limits answer synthesis", async () => {
  const call = { id: "filter", function: { name: "filter_entities", arguments: '{"layer":"aircraft","min_altitude_ft":5000,"max_altitude_ft":15000}' } };
  const upstream = vi.fn()
    .mockResolvedValueOnce(Response.json({ choices: [{ message: { tool_calls: [call] } }] }))
    .mockResolvedValueOnce(new Response(null, { status: 429, headers: { "Retry-After": "4", "x-ratelimit-reset-tokens": "18.2s" } }));
  vi.stubGlobal("fetch", upstream);
  const fixture = { id: "ac:a12345", type: "aircraft" as const, name: "TEST42", alt: 3600, speed: 200,
    lat: 19.1, lon: 72.8, ts: Date.now(), heading: 90, meta: { source: "Test adapter" } };
  const result = await handleCommand("List aircraft between 5,000 and 15,000 feet.", {
    entities: () => [fixture, { ...fixture, id: "ac:b12345", name: "OUTSIDE", alt: 6000 }],
    satellites: () => [], groqKey: "fixture", groqModel: "openai/gpt-oss-120b",
  });
  expect(result).toMatchObject({ engine: "llm", tools: ["filter_entities"], modelIssue: { code: "rate_limited", retryAfterSeconds: 19 } });
  expect(result.reply).toContain("Sample: 1 of 1 records.");
  expect(result.reply).toContain("TEST42 (ac:a12345)");
  expect(result.reply).not.toContain("OUTSIDE");
});

it("gives the model an exact UTC timestamp for a nearest-entity report", async () => {
  const report = "2026-12-10T13:32:32.000Z";
  const call = { id: "nearest", function: { name: "nearest_entity", arguments: '{"place":"Mumbai","layer":"aircraft"}' } };
  const fetcher = vi.fn()
    .mockResolvedValueOnce(Response.json({ choices: [{ message: { tool_calls: [call] } }] }))
    .mockResolvedValueOnce(Response.json({ results: [{ name: "Mumbai", latitude: 19.1, longitude: 72.8 }] }))
    .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: report } }] }));
  vi.stubGlobal("fetch", fetcher);
  await handleCommand("Find the nearest tracked aircraft to Mumbai.", {
    entities: () => [{ id: "ac:a12345", type: "aircraft", name: "TEST42", alt: 3600, speed: 200,
      lat: 19.11, lon: 72.81, ts: Date.parse(report), heading: 90, meta: { source: "Test adapter" } }],
    satellites: () => [], groqKey: "fixture", groqModel: "openai/gpt-oss-120b",
  });
  const messages = JSON.parse(fetcher.mock.calls[2][1].body).messages;
  expect(JSON.parse(messages.at(-1).content)).toMatchObject({ reportedAtUtc: report, source: "Test adapter" });
});

it("renders a heading evaluation after one model call using the actual count and speed floor", async () => {
  const call = { id: "heading", function: { name: "heading_toward", arguments: '{"place":"Bengaluru","layer":"aircraft","min_speed_knots":250}' } };
  const fetcher = vi.fn()
    .mockResolvedValueOnce(Response.json({ choices: [{ message: { tool_calls: [call] } }] }))
    .mockResolvedValueOnce(Response.json({ results: [{ name: "Bengaluru", latitude: 0, longitude: 0 }] }));
  vi.stubGlobal("fetch", fetcher);
  const makeAircraft = (n: number): Entity => ({ id: "ac:" + String(n).padStart(6, "0"), type: "aircraft",
    name: "TEST" + n, alt: 3600, speed: 135, lat: 0, lon: -n, ts: Date.now(), heading: 90, meta: { source: "Test adapter" } });
  const result = await handleCommand("Are any fast-moving aircraft pointed toward Bengaluru?", {
    entities: () => [...Array.from({ length: 9 }, (_, i) => makeAircraft(i + 1)), { ...makeAircraft(10), speed: 70 }],
    satellites: () => [], groqKey: "fixture", groqModel: "openai/gpt-oss-120b", responseMode: "tool_evidence",
  });
  expect(fetcher.mock.calls.filter(([url]) => String(url).includes("api.groq.com"))).toHaveLength(1);
  expect(result).toMatchObject({ engine: "llm", tools: ["heading_toward"], answerMode: "tool_evidence" });
  expect(result.reply).toContain("9 aircraft");
  expect(result.reply).toContain("Minimum speed: 250 kt");
  expect(result.reply).toContain("Nearest 8 of 9 matches");
  expect(result.reply).toContain("Heading alignment does not establish a destination");
  expect(result.reply).not.toContain("TEST10");
});

it("resolves common satellite names to their catalog numbers", () => {
  expect(satelliteQuery("Hubble Space Telescope")).toBe("20580");
  expect(satelliteQuery("TIANGONG")).toBe("48274");
  expect(satelliteQuery("sat:25544")).toBe("25544");
});

it("answers place-to-place distance via the shared route planner place search", async () => {
  const coordinates: Record<string, [number, number]> = {
    mumbai: [72.8777, 19.076], pune: [73.8567, 18.5204],
    "navi mumbai": [73.0158, 19.033], kolkata: [88.3639, 22.5726],
  };
  const fetcher = vi.fn(async (value: string) => {
    const query = new URL(value).searchParams.get("q") ?? "";
    const point = coordinates[query.toLowerCase()];
    return Response.json({ features: point ? [{ geometry: { coordinates: point }, properties: { name: query, country: "India" } }] : [] });
  });
  vi.stubGlobal("fetch", fetcher);
  const deps = { entities: () => [], satellites: () => [], groqModel: "fixture" };
  const short = await handleCommand("What is the distance between Mumbai and Pune?", deps);
  const long = await handleCommand("How far is Navi Mumbai from Kolkata?", deps);
  expect(short.reply).toMatch(/12[0-9]\.\d km straight-line distance/);
  expect(long.reply).toMatch(/16[0-9][0-9]\.\d km straight-line distance/);
  expect(short.tools).toEqual(["distance_between"]);
  expect(long.tools).toEqual(["distance_between"]);
});

it("combines selected aircraft details and browser vessel lookups with source attribution", async () => {
  const now = Date.now();
  const aircraft: Entity = { id: "ac:abc123", type: "aircraft", name: "AIC101", lat: 20, lon: 71, alt: 9000,
    speed: 200, heading: 40, ts: now, meta: { source: "AirLabs", snapshotFetchedAt: now, flightIata: "AI101" } };
  const ship: Entity = { id: "sh:123456789", type: "ship", name: "Ocean Pioneer", lat: 18, lon: 72, alt: 0,
    speed: 4, heading: 20, ts: now, meta: { source: "Open Waters AIS", mmsi: "123456789" } };
  const deps = { entities: () => [aircraft], satellites: () => [], groqModel: "fixture",
    selectedId: aircraft.id, viewportVessels: [ship] };

  const selected = await handleCommand("Tell me about this aircraft", deps);
  const vessel = await handleCommand("Details for vessel MMSI 123456789", deps);
  expect(selected.reply).toMatch(/AIC101.*AirLabs.*cached snapshot/);
  expect(selected.reply).toContain("AI101");
  expect(vessel.reply).toMatch(/Ocean Pioneer.*Open Waters AIS.*browser viewport report/);
  expect(vessel.reply).toContain("MMSI: 123456789");
  expect((await handleCommand("How many ships are tracked?", deps)).reply).toContain("0 vessels");
});

it("defines tracking fields without Groq and returns only the requested available value", async () => {
  const aircraft: Entity = { id: "ac:abc123", type: "aircraft", name: "AIC101", lat: 20, lon: 71, alt: 9000,
    speed: 200, heading: 40, ts: Date.now(), meta: { source: "AirLabs" } };
  const deps = { entities: () => [aircraft], satellites: () => [], groqModel: "fixture", groqKey: "fixture" };
  const request = vi.fn();
  vi.stubGlobal("fetch", request);
  const standalone = await handleCommand("What is ICAO24?", deps);
  expect(standalone.reply).toContain("six hexadecimal characters");
  expect(standalone.reply).not.toContain("ABC123");
  const selected = { ...deps, selectedId: aircraft.id };
  expect((await handleCommand("What's its ICAO24?", selected)).reply).toContain("ABC123");
  expect((await handleCommand("What is AIC101's squawk?", selected)).reply).toContain("no Squawk value");
  expect((await handleCommand("What does ICAO24 mean?", selected)).reply).not.toContain("ABC123");
  expect(request).not.toHaveBeenCalled();
});

it("explains environment layers and counts the available satellite catalog", async () => {
  const deps = { entities: () => [], satellites: () => [{ id: "sat:25544", name: "ISS" }], groqModel: "fixture" };
  expect((await handleCommand("Explain environmental layers", deps)).reply).toContain("NASA FIRMS");
  expect((await handleCommand("How many satellites are tracked?", deps)).reply).toContain("1 object");
});

it("selects Hubble by its catalog ID when the command also requests orbital elements", async () => {
  const calls = [
    { id: "select", function: { name: "find_entity", arguments: '{"query":"HUBBLE"}' } },
    { id: "orbit", function: { name: "get_satellites", arguments: '{"query":"HUBBLE"}' } },
  ];
  vi.stubGlobal("fetch", vi.fn()
    .mockResolvedValueOnce(Response.json({ choices: [{ message: { tool_calls: calls } }] }))
    .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: "Here are the orbital elements." } }] })));
  const result = await handleCommand("Focus on HUBBLE and report the timestamp of its orbital elements.", {
    entities: () => [], satellites: () => [{ id: "sat:20580", name: "HST" }],
    groqKey: "fixture", groqModel: "openai/gpt-oss-120b", evaluation: true,
  });
  expect(result.tools).toEqual(["find_entity", "get_satellites"]);
  expect(result.actions).toEqual([{ type: "select", id: "sat:20580", label: "HST" }]);
  expect(result.evaluation?.traces[0].result).toMatchObject({
    match: { id: "sat:20580", name: "HST" }, snapshotUtc: expect.stringMatching(/Z$/),
  });
});

it("computes weather forecast summaries from reported model hours with exact UTC timestamps", async () => {
  const call = { id: "weather", function: { name: "get_weather", arguments: '{"place":"Helsinki"}' } };
  const fetcher = vi.fn()
    .mockResolvedValueOnce(Response.json({ choices: [{ message: { tool_calls: [call] } }] }))
    .mockResolvedValueOnce(Response.json({ results: [{ name: "Helsinki", country: "Finland", latitude: 60.17, longitude: 24.94 }] }))
    .mockResolvedValueOnce(Response.json({
      current: { time: "2026-12-10T13:00", temperature_2m: 2, wind_speed_10m: 8, wind_gusts_10m: 14 },
      hourly: { time: ["2026-12-10T13:00", "2026-12-10T14:00"], temperature_2m: [2, 3], precipitation: [0, 1.2] },
    }));
  vi.stubGlobal("fetch", fetcher);
  const result = await handleCommand("Do the forecast hours for Helsinki include precipitation?", {
    entities: () => [], satellites: () => [], groqKey: "fixture", groqModel: "openai/gpt-oss-120b",
    responseMode: "tool_evidence", evaluation: true,
  });
  expect(result.evaluation?.modelCalls).toBe(1);
  expect(result.reply).toContain("2026-12-10T13:00:00.000Z");
  expect(result.reply).toContain("1 of 2 reported forecast hours");
  expect(result.reply).toContain("1.2 mm");
  expect(result.evaluation?.traces[0].result).toMatchObject({ forecastWindow: { precipitationAmountMm: 1.2, hoursWithPrecipitation: 1 } });
});

it("continues evaluation long enough to execute both requested layer actions", async () => {
  vi.useFakeTimers();
  const toolCall = (id: string, args: object) => Response.json({ choices: [{ message: { tool_calls: [
    { id, function: { name: "set_layer", arguments: JSON.stringify(args) } },
  ] } }] });
  const fetcher = vi.fn()
    .mockResolvedValueOnce(toolCall("a", { layer: "earthquakes", visible: true }))
    .mockResolvedValueOnce(Response.json({}, { status: 429, headers: { "retry-after": "1" } }))
    .mockResolvedValueOnce(toolCall("b", { layer: "weather", visible: false }));
  vi.stubGlobal("fetch", fetcher);
  const pending = handleCommand("Show earthquakes and turn off weather.", {
    entities: () => [], satellites: () => [], groqKey: "fixture", groqModel: "openai/gpt-oss-120b",
    responseMode: "tool_evidence", evaluation: true,
  });
  await vi.advanceTimersByTimeAsync(2000);
  const reply = await pending;
  expect(reply.actions).toEqual([
    { type: "set_layer", layer: "earthquakes", visible: true },
    { type: "set_layer", layer: "weather", visible: false },
  ]);
  expect(reply.evaluation?.modelCalls).toBe(3);
  expect(fetcher.mock.calls[1][1].body).toBe(fetcher.mock.calls[2][1].body);
  const fallback = await handleCommand("Show earthquakes and turn off weather.", {
    entities: () => [], satellites: () => [], groqModel: "openai/gpt-oss-120b",
  });
  expect(fallback.engine).toBe("rules");
  expect(fallback.actions).toEqual(reply.actions);
});

it("composes multi-tool replies from the completed records and actions", async () => {
  const timestamp = "2026-12-10T13:00:00.000Z";
  vi.stubGlobal("fetch", vi.fn()
    .mockResolvedValueOnce(Response.json({ choices: [{ message: { tool_calls: [
      { id: "a", function: { name: "set_layer", arguments: '{"layer":"weather","visible":true}' } },
      { id: "b", function: { name: "provider_health", arguments: '{"category":"aircraft"}' } },
    ] } }] }))
    .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: "Incorrect synthesis says the provider updated in 2024." } }] })));
  const result = await handleCommand("Turn on weather and report aircraft provider health.", {
    entities: () => [], satellites: () => [], groqKey: "fixture", groqModel: "openai/gpt-oss-120b",
    sources: () => ({ OpenSky: { ok: true, count: 5, lastUpdate: Date.parse(timestamp) } }),
  });
  expect(result.reply).toContain("Showing weather.");
  expect(result.reply).toContain(timestamp);
  expect(result.reply).not.toContain("2024");
  expect(result.actions).toEqual([{ type: "set_layer", layer: "weather", visible: true }]);
});

it("retries a model-rejected tool call without the short completion budget", async () => {
  const fetcher = vi.fn()
    .mockResolvedValueOnce(Response.json({ error: { code: "tool_use_failed" } }, { status: 400 }))
    .mockResolvedValueOnce(Response.json({ choices: [{ message: { tool_calls: [
      { id: "a", function: { name: "clear_selection", arguments: "{}" } },
    ] } }] }));
  vi.stubGlobal("fetch", fetcher);
  const reply = await handleCommand("Deselect the current object.", {
    entities: () => [], satellites: () => [], groqKey: "fixture", groqModel: "openai/gpt-oss-120b",
    responseMode: "tool_evidence", evaluation: true,
  });
  expect(reply).toMatchObject({ engine: "llm", actions: [{ type: "clear_selection" }] });
  expect(JSON.parse(fetcher.mock.calls[0][1].body)).toHaveProperty("max_completion_tokens");
  expect(JSON.parse(fetcher.mock.calls[1][1].body)).not.toHaveProperty("max_completion_tokens");
});

it("filters alert categories before reducing the alert list to 200", () => {
  const tracking = new Tracking();
  const now = Date.now();
  tracking.capture([], [
    { id: "usgs:older", layer: "earthquakes", name: "Test earthquake", lat: 0, lon: 0, ts: now - 6000,
      source: "USGS", freshness: "observation", details: { magnitude: 6 } },
    ...Array.from({ length: 205 }, (_, i) => ({
      id: "firms:test:" + i, layer: "wildfires" as const, name: "Test detection", lat: 0, lon: 0, ts: now,
      source: "NASA FIRMS", freshness: "delayed" as const, details: { confidence: "h" },
    })),
  ], now);
  expect(tracking.list(true)).toHaveLength(200);
  expect(tracking.list(true, undefined, a => a.eventLayer === "earthquakes").map(a => a.id)).toEqual(["usgs:older"]);
});

it("feeds multiple validated tool results to Groq-compatible completions", async () => {
  const requests: { messages: { role: string }[] }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
    requests.push(JSON.parse(String(init?.body)));
    return Response.json({ choices: [{ message: requests.length === 1 ? { tool_calls: [
      { id: "c1", function: { name: "set_layer", arguments: '{"layer":"storms","visible":true}' } },
      { id: "c2", function: { name: "provider_health", arguments: "{}" } },
    ] } : { content: "Storms enabled. Provider coverage is unavailable." } }] });
  }));
  const reply = await handleCommand("Show storms and say whether the feed is available.", {
    entities: () => [], satellites: () => [], groqKey: "fixture", groqModel: "openai/gpt-oss-120b",
  });
  expect(reply).toMatchObject({ engine: "llm", actions: [{ type: "set_layer", layer: "storms", visible: true }] });
  expect(requests[1].messages.filter(m => m.role === "tool")).toHaveLength(2);
});


