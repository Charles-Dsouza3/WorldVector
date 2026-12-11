# Implementation status

This continuation extends the archived Express API and Next.js globe in place.

## Portfolio globe and sample mode

- The globe opens with a skippable 3D camera animation. A reduced-motion preference opens directly at the final camera position. Earth textures are served locally.
- Explore, Routes, Intelligence and Saved views have distinct workspaces. Explore adds place suggestions, regional presets, a hexagonal aircraft-density overlay and shareable camera and layer settings.
- Recorded trails can be replayed and exported with UTC timestamps, coordinates and source provenance.
- The **Try demo** link opens the same globe with bundled simulated aircraft, ships and earthquakes. Place search and the example trail work without a backend. The live globe exposes satellite, route and assistant features.
- In the earlier live run, all 41 cases from GE-018 through GE-058 returned responses. The targeted checks passed in 39 cases. Live rechecks of the compound layer action and Hubble selection were paused at the user's request after Groq throttling.

## Route planner update

- The 2D route map uses an independent Canvas renderer. Hybrid, Road and Satellite switches do not reload the route overlay. The route stays visible when map imagery fails.
- Both endpoints offer live area suggestions with keyboard selection and exact coordinates. Walking routes use a pedestrian OSRM fallback for routes beyond the default Valhalla limit. Live checks returned a Mumbai–Pune walking route and Bandra West area suggestions.
- Motor scooter routing uses Valhalla. Airplane and ship modes show airport and port estimates and available geometry alternatives. Live data checks covered BOM–DEL and Mumbai–Singapore. Scheduled public transit requires a configured transit-enabled Valhalla deployment.

| Phase | Delivered and checked |
| --- | --- |
| 1. Aviation and maritime | OpenSky OAuth and provider status, ADSB.lol cooldown fallback, validation, stale filtering and newest-record deduplication. AISStream reconnect and timeout handling plus Digitraffic fallback. Vitest covers aviation failure and live smoke observed the regional feeds. |
| 2. Environmental intelligence | Cached USGS, NASA EONET, GDACS and credential-gated NASA FIRMS, plus Open-Meteo model current conditions and 24-hour forecasts. Globe controls, source timestamps, marker details and visual clustering. |
| 3. Geospatial data | Normalized position and event records, fixed-grid viewport index, antimeridian filters, search, aggregation, event history and source-scoped deduplication. The browser propagates the satellite layer and owns the current user route overlay. |
| 4. Agent | Added validated tools for weather, events, satellites, historical records, distances, provider health and alerts. Added an execution budget and retained existing UI actions and rule-based operation. The evaluation dataset has 58 cases with expected tools and manual accuracy rubrics. |
| 5. Satellite intelligence | CelesTrak cache with retry cooldown, catalog search, propagation, element age, orbital paths, ground tracks and approximate geometric passes. |
| 6. History and replay | PostgreSQL SQL migrations, configurable retention, bounded in-process fallback, movement trails, environmental event history and per-entity playback controls. |
| 7. Realtime and alerts | Viewport and layer subscriptions, heartbeat, validation, authentication, rate and connection limits, backpressure handling and reconnect. Squawk, implied-speed, geofence and environmental alerts with acknowledgement and history. |
| 8. Release engineering | TypeScript, lint, Vitest, Playwright, npm lockfiles, GitHub Actions test and tagged-release workflow, environment examples, deployment guide and API reference. |

## Verified on December 10, 2026

- Server Vitest passed all 15 tests on Node.js 24, including authenticated and invalid WebSocket subscriptions, aviation provider failure, geographic filtering, evidence-tool validation, and PostgreSQL movement and event persistence.
- Both database migrations applied to a disposable PostgreSQL 18 instance.
- Server TypeScript validation, ESLint and production compilation passed.
- Public live smoke requests verified ADSB.lol, Digitraffic, USGS, NASA EONET, GDACS, Open-Meteo, CelesTrak and Valhalla. OpenSky returned HTTP 429 and the regional aviation fallback returned records. The route request returned a primary bicycle route and two alternatives. The CelesTrak check returned a 91-point propagated ground track and three sampled passes for its test observer.
- Next.js production build, web TypeScript validation and ESLint passed. Chromium reported passes for globe/backend connection and layer commands, route-map styles and alternatives, and recorded aircraft replay.
- Browser and API tests use deterministic fixtures where indicated in their source. Public upstream checks are separate and use real data.

## Outstanding verification and limits

- Live provider coverage depends on credentials and upstream availability. The 58-case evaluation suite includes targeted automated checks and manual accuracy rubrics. The remaining live rechecks in the most recent batch are recorded above.
- Maritime fallback is regional. Aircraft coverage depends on sensor availability, credentials and regional fallback settings. Sparse AIS and ADS-B reports may create gaps in history, and the system only captures records from its own runtime.
- Environmental clustering is grid-based and provider records remain separately attributable. Reports from different providers may refer to the same incident. EONET and GDACS ingest point geometries. Open-Meteo forecasts are on demand and the strong-gust rule does not represent an official warning.
- Satellite predictions use geometric line of sight, omit the optical lighting/cloud check, and depend on TLE freshness. Predictions are suppressed once elements exceed seven days of age.
- Live ingest, alerts, quotas and shared access run on one process. Multi-replica delivery, high-load benchmarks, production deployment and executions of the GitHub Actions workflow remain unverified.

## Release file inventory

### Added

- `.github/workflows/ci.yml`
- `IMPLEMENTATION_STATUS.md`
- `docs/API.md`
- `docs/DEPLOYMENT.md`
- `server/eslint.config.mjs`
- `server/eval/prompts.json`
- `server/eval/run.mjs`
- `server/migrations/001_history.sql`
- `server/migrations/002_event_history.sql`
- `server/src/environment.ts`
- `server/src/geo.ts`
- `server/src/intelligence.ts`
- `server/src/orbits.ts`
- `server/src/providers.ts`
- `server/src/tracking.ts`
- `server/test/api.test.ts`
- `server/test/core.test.ts`
- `server/test/live-smoke.mjs`
- `web/components/Intelligence.tsx`
- `web/components/TrackTools.tsx`
- `web/eslint.config.mjs`
- `web/lib/intelligence.ts`
- `web/playwright.config.ts`
- `web/test/globe.spec.ts`

### Modified

- `.gitignore`
- `README.md`
- `server/.env.example`
- `server/package-lock.json`
- `server/package.json`
- `server/src/agent.ts`
- `server/src/aircraft.ts`
- `server/src/digitraffic.ts`
- `server/src/index.ts`
- `server/src/routing.ts`
- `server/src/satellites.ts`
- `server/src/ships.ts`
- `web/.env.local.example`
- `web/app/globals.css`
- `web/components/WorldVector.tsx`
- `web/components/RouteMap.tsx`
- `web/lib/scene.ts`
- `web/lib/types.ts`
- `web/lib/useStream.ts`
- `web/next.config.ts`
- `web/package-lock.json`
- `web/package.json`
- `web/tsconfig.json`
