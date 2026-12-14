import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import WebSocket from "ws";
import { afterAll, beforeAll, expect, it } from "vitest";

let proc: ChildProcess;
let port: number;
beforeAll(async () => {
  proc = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
    env: { ...process.env, PORT: "0", DISABLE_UPSTREAM_INGESTION: "1", STREAM_ACCESS_TOKEN: "test-token",
      CORS_ORIGIN: "http://localhost:3000", DATABASE_URL: "", GROQ_API_KEY: "" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("API startup timeout")), 10000);
    proc.stdout?.on("data", chunk => {
      const selected = String(chunk).match(/"port":(\d+)/);
      if (selected) { port = Number(selected[1]); clearTimeout(timeout); resolve(); }
    });
    proc.once("error", reject);
    proc.once("exit", code => { clearTimeout(timeout); reject(new Error("API exited with " + code)); });
  });
}, 15000);
afterAll(async () => {
  if (proc?.exitCode === null) { const exit = once(proc, "exit"); proc.kill(); await exit; }
});

const api = (path: string, init?: RequestInit) => fetch("http://127.0.0.1:" + port + path, init);
it("returns health, validates geographic and historical filters, and distinguishes unavailable feed", async () => {
  expect(await (await api("/health")).json()).toMatchObject({ ok: true, storage: "memory" });
  expect((await api("/api/entities?bounds=170,0,-170,5&layers=ships")).status).toBe(200);
  expect((await api("/api/events?bounds=0,90,5,-90")).status).toBe(400);
  expect((await api("/api/events?layers=unknown")).status).toBe(400);
  expect((await api("/api/earthquakes")).status).toBe(503);
  expect((await api("/api/history/sh:123456789?from=9&to=1")).status).toBe(400);
  expect((await api("/api/weather?lat=no&lon=0")).status).toBe(400);
  expect((await api("/api/alerts/id/ack", { method: "POST" })).status).toBe(401);
});

it("answers questions about the selected vessel using validated viewport context", async () => {
  const report = { id: "sh:123456789", name: "Ocean Pioneer", lat: 18, lon: 72, speed: 4, heading: 42, ts: Date.now() };
  const command = async (viewportVessels: unknown[], text = "Tell me about this vessel") => {
    const response = await api("/api/command", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer test-token" },
      body: JSON.stringify({ text, selectedId: report.id, viewportVessels }),
    });
    expect(response.status).toBe(200);
    return response.json();
  };
  expect((await command([report])).reply).toMatch(/Ocean Pioneer.*Open Waters AIS.*browser viewport report/);
  expect((await command([report], "What is MMSI?")).reply).toContain("123456789");
  expect((await command([{ ...report, lat: 91 }])).reply).toContain("No available tracking report matched");
});

it("does not expose a WebSocket snapshot without its access token", async () => {
  const ws = new WebSocket("ws://127.0.0.1:" + port + "/stream");
  await once(ws, "open");
  const close = once(ws, "close");
  ws.send(JSON.stringify({ kind: "subscribe", bounds: [170, -10, -170, 10], layers: ["ships"] }));
  expect((await close)[0]).toBe(1008);
});

it("authenticates a viewport subscription and validates subsequent changes", async () => {
  const ws = new WebSocket("ws://127.0.0.1:" + port + "/stream", { origin: "http://localhost:3000" });
  await once(ws, "open");
  try {
    const next = once(ws, "message");
    ws.send(JSON.stringify({ kind: "subscribe", token: "test-token", bounds: [170, -10, -170, 10], layers: ["ships"] }));
    expect(JSON.parse(String((await next)[0]))).toMatchObject({ kind: "snapshot", entities: [], events: [] });
    const error = new Promise(resolve => ws.on("message", raw => {
      const message = JSON.parse(raw.toString());
      if (message.kind === "error") resolve(message);
    }));
    ws.send(JSON.stringify({ kind: "subscribe", bounds: [200, -10, -170, 10] }));
    expect(await error).toMatchObject({ kind: "error" });
  } finally { ws.terminate(); }
});


