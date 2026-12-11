const base = process.env.SMOKE_BASE_URL ?? "http://localhost:4000";
async function check(name, path, valid, init) {
  try {
    const result = await fetch(base + path, { ...init, signal: AbortSignal.timeout(30000) });
    const data = await result.json();
    const value = valid(data);
    console.log(JSON.stringify({ name, status: result.status, outcome: result.ok && value !== false ? "verified" : "unavailable", value }));
  } catch (error) {
    console.log(JSON.stringify({ name, outcome: "unavailable", error: error.message }));
  }
}
await Promise.all([
  check("environment", "/api/events?limit=20", d => d.providers ? { total: d.total, providers: d.providers } : false),
  check("aviation and maritime", "/health", d => d.sources ? { OpenSky: d.sources.OpenSky, ADSB: d.sources["ADSB.lol"],
    Kpler: d.sources["Kpler AIS"], storage: d.storage } : false),
  check("USGS", "/api/earthquakes", d => Array.isArray(d.features) ? { reports: d.features.length } : false),
  check("Open-Meteo", "/api/weather?lat=19.076&lon=72.878", d => d.current?.source === "Open-Meteo" && d.hourly?.length === 24
    ? { classification: d.current.freshness, hours: d.hourly.length } : false),
  check("CelesTrak", "/api/satellites?q=25544", d => d.results?.[0]?.position ? { id: d.results[0].id, elementAgeHours: d.results[0].ageHours } : false),
  check("satellite passes", "/api/satellites/25544/passes?lat=19.076&lon=72.878", d => d.passStatus === "computed"
    ? { trackPoints: d.track.length, passes: d.passes.length, stepSeconds: d.passStepSeconds } : false),
  check("Valhalla", "/api/route", d => d.geometry?.length > 1 ? { points: d.geometry.length, alternatives: d.alternatives?.length } : false,
    { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ origin: "52.5163,13.3777", destination: "52.5219,13.4132", mode: "bicycle" }) }),
]);

