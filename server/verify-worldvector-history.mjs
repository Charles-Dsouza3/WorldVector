import { readFile, writeFile } from "node:fs/promises";

const [action, witness = "worldvector-history-witness.json", base = "http://localhost:4000"] = process.argv.slice(2);
const routeBase = base.replace(/\/$/, "");

async function get(path) {
  const response = await fetch(routeBase + path, { signal: AbortSignal.timeout(8000) });
  if (!response.ok) throw new Error(path + " returned HTTP " + response.status);
  return response.json();
}

async function health() {
  const result = await get("/health");
  if (result.storage !== "postgres") throw new Error("Expected PostgreSQL storage. Backend reports " + result.storage + ".");
  if (!Number.isFinite(result.uptimeSeconds)) throw new Error("Backend uptime unavailable.");
  return Date.now() - result.uptimeSeconds * 1000;
}

async function history(id, from, to) {
  return get("/api/history/" + encodeURIComponent(id) + "?" + new URLSearchParams({ from: String(from), to: String(to), limit: "20" }));
}

async function capture() {
  const startedAt = await health();
  const snapshot = await get("/api/entities?layers=aircraft&limit=12");
  const now = Date.now();
  for (const entity of snapshot.entities) {
    const trail = await history(entity.id, now - 600_000, now);
    if (trail.status !== "postgres" || trail.points.length < 2) continue;
    const points = trail.points.slice(-2);
    await writeFile(witness, JSON.stringify({ id: entity.id, startedAt, points }, null, 2) + "\n", { flag: "wx" });
    console.log("Captured two reports for " + entity.id + " in " + witness + ".");
    return;
  }
  throw new Error("Waiting for two real aircraft position samples. Leave the backend running for about a minute and try capture again.");
}

async function verify() {
  const before = JSON.parse(await readFile(witness, "utf8"));
  const startedAt = await health();
  if (startedAt < before.startedAt + 2000) throw new Error("The backend still appears to be the same process. Restart it before verifying.");
  const trail = await history(before.id, before.points[0].ts, before.points.at(-1).ts);
  const survived = before.points.every(point => trail.points.some(current =>
    current.ts === point.ts && current.lat === point.lat && current.lon === point.lon && current.source === point.source));
  if (trail.status !== "postgres" || !survived) throw new Error("One or more original position reports are missing after restart.");
  console.log("Verified: both original reports for " + before.id + " survived the backend restart.");
}

try {
  if (action === "capture") await capture();
  else if (action === "verify") await verify();
  else throw new Error("Usage: node verify-worldvector-history.mjs <capture|verify> [witness.json] [http://localhost:4000]");
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}

