import { defineConfig } from "@playwright/test";

const webPort = Number(process.env.E2E_WEB_PORT ?? 3107);
const apiPort = Number(process.env.E2E_API_PORT ?? 4107);
const frontend = "http://localhost:" + webPort;
const backend = "http://localhost:" + apiPort;
const reuseExistingServer = process.env.E2E_REUSE_SERVERS === "1";

export default defineConfig({
  testDir: "./test",
  timeout: 45000,
  use: { browserName: "chromium", baseURL: frontend, launchOptions: { args: ["--enable-unsafe-swiftshader"] } },
  webServer: [
    { command: "node --import tsx src/index.ts", cwd: "../server", url: backend + "/health",
      env: { PORT: String(apiPort), DISABLE_UPSTREAM_INGESTION: "1", STREAM_ACCESS_TOKEN: "", DATABASE_URL: "", GROQ_API_KEY: "", CORS_ORIGIN: frontend },
      timeout: 60000, reuseExistingServer },
    { command: "node node_modules/next/dist/bin/next dev --port " + webPort, url: frontend,
      env: { NEXT_PUBLIC_SERVER_URL: backend, WORLDVECTOR_TEST_DIST: ".next-e2e" }, timeout: 120000, reuseExistingServer },
  ],
});


