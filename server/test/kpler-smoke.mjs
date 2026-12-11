import "dotenv/config";
import { URLSearchParams } from "node:url";

const base = "http://localhost:" + (process.env.PORT || "4000");
const regions = {
  Atlantic: "-70,-45,-15,55",
  "Indian Ocean": "45,-45,105,20",
  Pacific: "145,-45,-120,55",
};

async function get(path) {
  const response = await fetch(base + path, { signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error("Local API returned HTTP " + response.status);
  return response.json();
}

try {
  const health = await get("/health");
  const kpler = health.sources?.["Kpler AIS"];
  if (!kpler?.ok) throw new Error(kpler?.note || "Waiting for Kpler AIS. Start the backend and wait for one complete poll.");
  console.log("Kpler AIS last successful poll " + new Date(kpler.lastUpdate).toISOString() + " · " + kpler.count + " reports");
  let confirmedRegions = 0, satelliteReports = 0;
  for (const [name, bounds] of Object.entries(regions)) {
    const { entities } = await get("/api/entities?" + new URLSearchParams({ bounds, layers: "ships", limit: "24000" }));
    const ships = entities.filter(row => row.meta?.source === "Kpler AIS" && Number.isFinite(row.ts));
    const satellite = ships.filter(row => row.meta.aisSource === "S-AIS");
    const latest = ships.reduce((timestamp, row) => Math.max(timestamp, row.ts), 0);
    console.log(name + " · " + ships.length + " reports · " + satellite.length + " satellite" +
      (latest ? " · newest " + new Date(latest).toISOString() : ""));
    confirmedRegions += Number(ships.length > 0);
    satelliteReports += satellite.length;
  }
  if (confirmedRegions !== Object.keys(regions).length || !satelliteReports) {
    throw new Error("This snapshot did not establish coverage across all sample oceans and show satellite reports. Compare the next poll and confirm your Kpler entitlement.");
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
