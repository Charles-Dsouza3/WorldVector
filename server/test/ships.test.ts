import { afterEach, expect, it, vi } from "vitest";
import { ShipSource } from "../src/ships.js";
import { Intelligence } from "../src/intelligence.js";

afterEach(() => vi.unstubAllGlobals());

it("loads each world sector with the Kpler token and preserves distinct reception and report times", async () => {
  const reportTime = new Date(Date.now() - 90 * 60_000).toISOString().slice(0, 19) + "Z";
  const oldTime = new Date(Date.now() - 240 * 60_000).toISOString();
  const read = vi.fn(async (input: string) => {
    const url = new URL(input);
    const [lon, lat] = url.searchParams.get("cql_filter")!.match(/POLYGON\(\((-?\d+) (-?\d+)/)!.slice(1).map(Number);
    const mmsi = String(200000001 + (lon + 180) * 2 + (lat + 90));
    const feature = { properties: { mmsi, longitude: lon + 15, latitude: lat + 22, source: "S-AIS", heading: 511,
      cog: 80, sog: 10, ts_pos_utc: Number(reportTime.replace(/\D/g, "")) } };
    return Response.json({ type: "FeatureCollection", features: [
      feature, { properties: { ...feature.properties, mmsi: "230000001", ts_pos_utc: "", dt_pos_utc: oldTime } },
      { properties: { ...feature.properties, longitude: 400 } }, feature,
    ] });
  });
  vi.stubGlobal("fetch", read);
  const source = new ShipSource({ KPLER_AIS_TOKEN: "fixture" });
  source.start();
  try {
    await vi.waitFor(() => expect(source.status.ok).toBe(true));
    const urls = read.mock.calls.map(([input]) => new URL(input));
    expect(urls).toHaveLength(8);
    expect(new Set(urls.map(url => url.searchParams.get("cql_filter"))).size).toBe(8);
    expect(urls.every(url => url.host === "services.exactearth.com" && url.searchParams.get("authKey") === "fixture")).toBe(true);
    expect(source.rows).toHaveLength(8);
    expect(source.rows[0]).toMatchObject({ ts: Date.parse(reportTime), heading: 80, speed: 5.14444,
      meta: { source: "Kpler AIS", aisSource: "S-AIS", expiresAt: Date.parse(reportTime) + source.maxAgeMs } });
    const intel = new Intelligence(source.maxAgeMs);
    intel.refresh(source.rows);
    expect(intel.entities()).toHaveLength(8);
    await intel.stop();
  } finally { source.stop(); }
});

it("accepts WFS Basic credentials and writes a safe rate-limit status", async () => {
  const fake = vi.fn(async () => new Response(null, { status: 429, headers: { "retry-after": "90" } }));
  vi.stubGlobal("fetch", fake);
  const source = new ShipSource({ KPLER_AIS_USERNAME: "sample", KPLER_AIS_PASSWORD: "secret" });
  source.start();
  try {
    await vi.waitFor(() => expect(source.status.note).toBe("HTTP 429"));
    expect(fake).toHaveBeenCalledTimes(2);
    expect(fake).toHaveBeenCalledWith(expect.not.stringContaining("secret"), expect.objectContaining({
      headers: { Accept: "application/json", Authorization: "Basic " + Buffer.from("sample:secret").toString("base64") },
      redirect: "error",
    }));
  } finally { source.stop(); }
});
