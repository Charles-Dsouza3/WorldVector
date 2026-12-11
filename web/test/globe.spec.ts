import { test, expect } from "@playwright/test";

test("opens the globe, connects to the backend, and submits a layer command", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "WorldVector" })).toBeVisible();
  await expect(page.getByText("LIVE", { exact: true })).toBeVisible({ timeout: 30000 });
  await page.getByRole("button", { name: "Intelligence", exact: true }).click();
  await page.getByText("Environmental layers", { exact: true }).click();
  await expect(page.getByRole("checkbox", { name: "Wildfires" })).toBeChecked();
  const dock = page.locator(".ge-command");
  await dock.locator("input").fill("hide wildfires");
  await dock.locator("input").press("Enter");
  await expect(page.getByRole("checkbox", { name: "Wildfires" })).not.toBeChecked({ timeout: 15000 });
});

test("retains the route workspace, style switches and alternative selection", async ({ page }) => {
  // The Valhalla payload is a deterministic browser fixture. Live routing is checked separately.
  await page.route("**/api/route", route => route.fulfill({ json: {
    origin: { label: "A" }, destination: { label: "B" }, distanceKm: 12, durationSeconds: 700,
    mode: "bicycle", geometry: [[19, 72], [19.03, 72.2]], maneuvers: [],
    alternatives: [{ distanceKm: 14.4, durationSeconds: 900, geometry: [[19, 72], [19.04, 72.2]], maneuvers: [] }],
  } }));
  await page.goto("/");
  await page.getByRole("button", { name: "Routes", exact: true }).click();
  await page.getByRole("combobox", { name: "Travel mode" }).selectOption("bicycle");
  await page.getByRole("button", { name: "FIND ROUTE" }).click();
  const map = page.getByRole("region", { name: "Route map" });
  await expect(map).toBeVisible();
  await expect(map.locator("[data-route-ready=true]")).toBeVisible({ timeout: 15000 });
  await expect(map.locator(".ge-route-marker")).toHaveCount(2);
  await map.getByRole("button", { name: "ROAD", exact: true }).click();
  await expect(map.locator("[data-basemap=road]")).toBeVisible();
  await map.getByRole("button", { name: "SATELLITE", exact: true }).click();
  await expect(map.getByRole("button", { name: "SATELLITE", exact: true })).toHaveClass("active");
  await map.getByRole("combobox", { name: "Route alternative" }).selectOption("1");
  await expect(map.getByRole("combobox", { name: "Route alternative" })).toHaveValue("1");
  await expect(map.locator("canvas").first()).toBeVisible({ timeout: 25000 });
});

test("keeps the full route planner on screen on desktop and mobile", async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 850 });
  await page.goto("/");
  await page.getByRole("button", { name: "Routes", exact: true }).click();
  const planner = page.getByRole("complementary", { name: "Route planner" });
  for (const width of [1920, 390]) {
    await page.setViewportSize({ width, height: 850 });
    const box = await planner.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.x).toBeGreaterThanOrEqual(8);
    expect(box!.x + box!.width).toBeLessThanOrEqual(width - 8);
    await expect(planner.getByRole("combobox", { name: "Route origin" })).toBeInViewport();
    await expect(planner.getByRole("button", { name: "FIND ROUTE" })).toBeInViewport();
  }
});

test("selects both area suggestions and sends their coordinates for a walking route", async ({ page }) => {
  const errors: Error[] = [];
  page.on("pageerror", error => errors.push(error));
  await page.route(/server\.arcgisonline\.com|tile\.openstreetmap\.org/, route => route.abort());
  const from = { label: "Bandra West", detail: "Mumbai, Maharashtra", lat: 19.06, lon: 72.83 };
  const to = { label: "Bandra East", detail: "Mumbai, Maharashtra", lat: 19.06, lon: 72.86 };
  await page.route("**/api/places?*", route => route.fulfill({ json: {
    places: new URL(route.request().url()).searchParams.get("q")?.includes("West") ? [from] : [to],
  } }));
  await page.route("**/api/route", route => {
    expect(route.request().postDataJSON()).toMatchObject({
      mode: "walking", origin: { lat: from.lat, lon: from.lon }, destination: { lat: to.lat, lon: to.lon },
    });
    return route.fulfill({ json: { origin: from, destination: to, provider: "OSRM / FOSSGIS", distanceKm: 4,
      durationSeconds: 2700, maneuvers: [], geometry: [[from.lat, from.lon], [to.lat, to.lon]] } });
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Routes", exact: true }).click();
  const start = page.getByRole("combobox", { name: "Route origin", exact: true });
  await start.fill("Bandra West");
  await expect(page.getByRole("option", { name: /Bandra West/ })).toBeVisible();
  await start.press("ArrowDown");
  await start.press("Enter");
  await page.getByRole("combobox", { name: "Route destination", exact: true }).fill("Bandra East");
  await page.getByRole("option", { name: /Bandra East/ }).click();
  await page.getByRole("combobox", { name: "Travel mode" }).selectOption("walking");
  await page.getByRole("button", { name: "FIND ROUTE" }).click();
  const map = page.getByRole("region", { name: "Route map" });
  await expect(map.locator("[data-route-ready=true]")).toBeVisible();
  await expect(map.locator("canvas")).toBeVisible();
  await expect(map.getByRole("status")).toHaveText("Basemap tiles are unavailable. The route is still displayed.");
  expect(errors).toEqual([]);
});

test("selects a reported aircraft and plays a recorded trail", async ({ page }) => {
  // Replay fixtures exercise the UI without relying on provider counts or live positions.
  const ts = Date.now();
  await page.routeWebSocket("**/stream", ws => ws.onMessage(() => ws.send(JSON.stringify({
    kind: "snapshot", at: ts, events: [], entities: [{ id: "ac:abc123", type: "aircraft", name: "FX123",
      lat: 20, lon: 78, alt: 3000, heading: 90, speed: 100, ts, meta: { source: "Test adapter" } }],
  }))));
  await page.route("**/api/history/**", route => route.fulfill({ json: { status: "memory", truncated: false,
    points: [{ lat: 20, lon: 77, ts: ts - 90000, source: "Test adapter" }, { lat: 20, lon: 78, ts, source: "Test adapter" }] } }));
  await page.goto("/");
  await expect(page.getByText("LIVE", { exact: true })).toBeVisible({ timeout: 25000 });
  const dock = page.locator(".ge-command");
  await dock.locator("input").fill("FX123");
  await dock.locator("input").press("Enter");
  await expect(page.getByRole("heading", { name: "FX123" })).toBeVisible();
  await page.getByRole("button", { name: "Load trail" }).click();
  await expect(page.getByText("2 positions", { exact: false })).toBeVisible();
  const downloaded = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download trail CSV" }).click();
  expect((await downloaded).suggestedFilename()).toBe("ac-abc123-trail.csv");
  const slider = page.getByRole("slider", { name: "Replay time" });
  const initial = await slider.inputValue();
  await page.getByRole("combobox", { name: "Replay speed" }).selectOption("300");
  await page.getByRole("button", { name: "Play", exact: true }).click();
  await expect(slider).not.toHaveValue(initial);
});

test("animates the globe, jumps to a density view and restores a saved view after reload", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("gods-eye:saved-views:v1", JSON.stringify([
      { id: "legacy", name: "Saved before rename", hash: "#view=60,24,0.45&layers=ships" },
    ]));
  });
  await page.goto("/");
  await expect(page.locator(".ge-globe canvas")).toBeVisible();
  await expect(page.getByRole("button", { name: "Replay intro" })).toBeVisible();
  await page.getByRole("button", { name: "Replay intro" }).click();
  await expect(page.locator("main")).toHaveAttribute("data-intro", "playing");
  await page.getByRole("button", { name: "Skip intro" }).click();
  await expect(page.locator("main")).toHaveAttribute("data-intro", "idle");
  await page.getByRole("button", { name: /Air traffic/ }).click();
  await expect(page.getByRole("button", { name: "Aircraft density" })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("checkbox", { name: /Ships/ })).not.toBeChecked();
  await page.getByRole("button", { name: "Saved views", exact: true }).click();
  await expect(page.getByRole("button", { name: "Saved before rename", exact: true })).toBeVisible();
  await page.getByRole("textbox", { name: "View name" }).fill("Europe traffic");
  await page.getByRole("button", { name: "Save current view" }).click();
  await expect(page.getByText("View saved on this device.")).toBeVisible();
  await page.reload();
  await page.getByRole("button", { name: "Saved views", exact: true }).click();
  await page.getByRole("button", { name: "Europe traffic", exact: true }).click();
  await expect(page.getByRole("button", { name: "Aircraft density" })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("checkbox", { name: /Ships/ })).not.toBeChecked();
  await expect(page.getByRole("button", { name: "Saved before rename", exact: true })).toBeVisible();
});

test("restores shared layer choices on mobile and honors reduced motion", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/#view=60.2,24,0.45&layers=ships");
  await expect(page.locator("main")).toHaveAttribute("data-intro", "idle");
  await expect(page.getByRole("button", { name: "Replay intro" })).toBeHidden();
  await page.getByRole("button", { name: "Layers", exact: true }).click();
  await expect(page.getByRole("checkbox", { name: /Ships/ })).toBeChecked();
  await expect(page.getByRole("checkbox", { name: /Aircraft/ })).not.toBeChecked();
  await page.getByRole("button", { name: "Routes", exact: true }).click();
  await expect(page.getByRole("combobox", { name: "Route origin" })).toBeVisible();
});

test("runs the sample globe and trail without API or WebSocket requests", async ({ page }) => {
  const upstream: string[] = [];
  page.on("request", request => {
    if (new URL(request.url()).pathname.startsWith("/api/")) upstream.push(request.url());
  });
  page.on("websocket", socket => {
    if (!new URL(socket.url()).pathname.startsWith("/_next/")) upstream.push(socket.url());
  });
  await page.goto("/?demo=1");
  await expect(page.getByText("DEMO", { exact: true })).toBeVisible();
  await expect(page.locator(".ge-globe canvas")).toBeVisible();
  const place = page.getByRole("combobox", { name: "Find a place" });
  await place.fill("Munich");
  await page.getByRole("option", { name: /Munich/ }).click();
  await page.getByRole("button", { name: "DX101", exact: true }).click();
  await expect(page.getByRole("heading", { name: "DX101" })).toBeVisible();
  await page.getByRole("button", { name: "Load sample trail" }).click();
  await expect(page.getByText("25 positions · Simulated sample")).toBeVisible();
  await expect(page.getByRole("slider", { name: "Replay time" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Download trail CSV" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Live globe" })).toHaveAttribute("href", "/");
  expect(upstream).toEqual([]);
});

