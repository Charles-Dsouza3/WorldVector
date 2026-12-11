import "dotenv/config";

const base = "http://localhost:" + (process.env.PORT || "4000");
const openSky = Boolean(process.env.OPENSKY_CLIENT_ID?.trim() && process.env.OPENSKY_CLIENT_SECRET?.trim());
const providers = [
  { name: "Kpler AIS", configured: Boolean(process.env.KPLER_AIS_TOKEN?.trim() ||
      (process.env.KPLER_AIS_USERNAME?.trim() && process.env.KPLER_AIS_PASSWORD)),
    maxAge: Math.max(300, Number(process.env.KPLER_AIS_POLL_SECONDS) || 300) * 2000 },
  { name: "NASA FIRMS", configured: Boolean(process.env.FIRMS_MAP_KEY?.trim()), maxAge: 30 * 60_000 },
  { name: "OpenSky", configured: openSky, maxAge: 5 * 60_000 },
];

async function check(path, init) {
  const response = await fetch(base + path, { ...init, signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error("HTTP " + response.status);
  return response.json();
}

let health;
try {
  health = await check("/health");
} catch {
  console.error("Local health endpoint unavailable. Start the API at " + base + " first.");
  process.exit(1);
}

let failures = 0;
let pending = 0;
for (const { name, configured, maxAge } of providers) {
  if (!configured) {
    console.log(name + " — pending (credentials missing)");
    pending++;
    continue;
  }
  const status = health.sources?.[name];
  if (status?.ok && Number.isFinite(status.lastUpdate) && Date.now() - status.lastUpdate < maxAge) {
    console.log(name + " — recent upstream data (" + status.count + " records)");
  } else {
    console.log(name + " — waiting for a successful provider update");
    failures++;
  }
}

if (process.env.GROQ_API_KEY?.trim()) {
  const headers = { "Content-Type": "application/json" };
  if (process.env.STREAM_ACCESS_TOKEN) headers.Authorization = "Bearer " + process.env.STREAM_ACCESS_TOKEN;
  try {
    const result = await check("/api/command", {
      method: "POST", headers,
      body: JSON.stringify({ text: "Use the provider_health tool to report current provider status in one sentence." }),
    });
    if (result.engine !== "llm" || !result.tools?.includes("provider_health")) throw new Error("tool-backed response unavailable");
    console.log("Groq — provider_health tool executed through the model");
  } catch {
    console.log("Groq — no tool-backed model response");
    failures++;
  }
} else {
  console.log("Groq — pending (credentials missing)");
  pending++;
}

console.log(failures + " failed checks, " + pending + " pending credentials.");
process.exitCode = failures ? 1 : 0;
