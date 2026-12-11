# WorldVector — Engineering Roadmap

This roadmap separates what is already integrated in this upgrade from the next production-grade milestones. Avoid implementing every subsystem in one giant PR: ship each behind a feature flag and add observability before increasing data volume.

## Integrated in this upgrade

- Groq defaults to `openai/gpt-oss-120b`.
- The agent uses a bounded, multi-turn tool loop (maximum five model turns).
- Grounded live-snapshot tools: `count_in_region`, `filter_entities`, `nearest_entity`, and `heading_toward`.
- Aircraft squawks 7500/7600/7700 pulse red in the instanced aircraft layer and appear in the intelligence panel.
- USGS all-day earthquake feed is proxied and rendered as animated rings.
- Valhalla-backed road route endpoint and UI for car, motorcycle, bicycle, and walking.
- Digitraffic REST adapter selectable with `SHIP_PROVIDER=digitraffic`. This source is regional (Finnish waters), not worldwide.

## Architecture target

```text
OpenSky ─┐
CelesTrak ├─> Source adapters ─> Normalizer ─> Event bus ─> Spatial index
Digitraffic (regional) ┤                                ├─> Live WS gateway
Regional AIS providers ┘                                ├─> Postgres/TimescaleDB
USGS / weather / wildfire ──────────────────────────────┘
                                                              |
Next.js + globe.gl <──────── viewport-filtered diffs ─────────┤
   |                                                          |
   ├─ Road navigation UI ─> Valhalla / managed routing         |
   └─ Voice/text UI ──────> Groq agent ─> grounded query tools ┘
```

Keep the agent read-only against live telemetry by default. Actions that change UI state (focus, toggle layers, set route) should remain a separate, explicit allowlist.

## Next milestones

### 1. Satellite pass prediction

- Add a browser worker that propagates TLEs and computes topocentric look angles for a geolocation observer.
- Search the next 24 hours for rise / culmination / set events; return maximum elevation and azimuth.
- Calculate eclipse state from the satellite and Sun vectors. Only show a visibility/brightness *estimate*; actual visual magnitude depends on satellite attitude, solar panels, observer conditions and atmospheric transparency.
- Cache pass calculations by observer grid cell and TLE epoch; invalidate when the TLE changes.

### 2. History and replay

- Persist normalized positions to Postgres with TimescaleDB hypertables (or plain Postgres partitions initially).
- Suggested table: `(entity_id, entity_type, observed_at, lat, lon, altitude_m, heading_deg, speed_mps, source, quality, metadata)`.
- Index `(entity_id, observed_at DESC)` and a spatial index on the geography/geometry column.
- Downsample older tracks into time buckets; preserve raw points for a short retention window.
- Add a replay API with bounded time ranges, interpolation, and a client time controller.
- Do not treat interpolated or dead-reckoned positions as observations; mark their provenance.

### 3. Spatial analytics and viewport subscriptions

- Use H3 or Flatbush/R-tree for in-memory point lookup. Rebuild or incrementally update the index on each source snapshot.
- Add `POST /api/viewport` or a WebSocket subscription message containing a validated bounding box and zoom level.
- Send initial viewport snapshot, then entity upserts/deletes only; use sequence numbers and periodic resync snapshots.
- Apply server-side limits, bounding-box validation, per-client quotas and backpressure.
- Benchmark JSON vs MessagePack with realistic entity counts before choosing binary transport.

### 4. AI agent quality

- Keep tool schemas strict and make every analytic tool return `{value, unit, scope, observedAt, source, quality}`.
- Add polygon-based region queries rather than the current geocoded bounding-box approximation.
- Add `compare_regions`, `summarize_airspace`, `detect_anomaly`, `explain_track`, `estimate_arrival`, and `create_geofence_alert` as separate tools.
- Require citations/provenance from the tool result in the agent response. The model must never calculate counts from samples.
- Add request budgets, timeouts, cancellation, tool-call allowlists and JSON schema validation.
- Store agent traces with prompt/version, model id, tool arguments, tool outputs, latency and final response. Redact secrets and avoid retaining unnecessary personal data.

### 5. Evaluation harness

- Create a versioned dataset of 50–100 utterances with expected tool names, validated argument ranges, and expected outcomes.
- Include adversarial cases: ambiguous place names, no matching entities, stale feeds, antimeridian boxes, empty snapshots, invalid units, and requests outside the data's coverage.
- Score tool selection, argument exactness, grounded numeric correctness, abstention quality, latency and token cost.
- Compare rules-only, GPT-OSS 120B, and hybrid routing. Run deterministic tests in CI; use a fixed recorded snapshot for numeric assertions.
- Add LangSmith or OpenTelemetry tracing only after defining redaction and retention policy.

### 6. Maritime coverage

Digitraffic provides AIS data for Finnish waterways. It must not be described as worldwide coverage. Implement a provider registry keyed by geographic region and terms of service:
- Finland: Digitraffic.
- Other regions: select official open AIS feeds where available, or a licensed provider with explicit global coverage.
- Merge duplicate MMSIs carefully and retain `source`, `observedAt`, and source confidence per position.
- Do not imply global completeness when coverage is fragmented.

### 7. Road navigation quality

- The integrated route panel uses Valhalla geometry and maneuvers. The public demo endpoint is for development only.
- Production: self-host Valhalla or contract a routing API, add caching, rate limits and request timeouts.
- Add current-position origin, route alternatives, avoid tolls/ferries/highways, route elevation, rerouting, and step-by-step guidance.
- Live traffic is a separate data product. Do not present standard OSM routing ETA as traffic-aware Google Maps ETA unless a traffic source is integrated.
- Add MapLibre route overview as an optional 2D navigation pane while keeping the 3D globe as the situational-awareness view.

### 8. Systems and deployment

- Add Vitest for geospatial math, source normalization, tool schemas and agent loop behavior.
- Add Playwright tests for globe boot, layer toggles, route request, emergency alert rendering and voice/text command submission.
- Add GitHub Actions: install, lint, typecheck, unit tests, build, E2E smoke test.
- Add `/metrics` (Prometheus) for source freshness, request latency, WS clients, snapshot size, route latency, agent tool latency and upstream failures.
- Add structured logs with request IDs and source names.
- Deploy Next.js to Vercel and the long-lived Node/WebSocket server to Fly.io/Render. Put secrets only in server environment variables.
- Add health/readiness endpoints, graceful shutdown, rate limits, CORS allowlists and uptime checks.

### 9. Advanced visualization

- Day/night terminator using a solar ephemeris and a globe polygon layer.
- Aircraft/ship density heatmaps with time and altitude filters.
- Wind and weather vector fields; avoid rendering more than the viewport can support.
- GPU interpolation/dead reckoning only after profiling shows CPU interpolation is a bottleneck.
- Use Web Workers for propagation and expensive spatial calculations; transfer typed arrays instead of cloning large object graphs.
- Add custom shaders only after a benchmark demonstrates measurable frame-time improvement.

## Definition of done for a portfolio release

- A reproducible demo dataset and a public live demo link.
- README architecture diagram, data-source coverage/limitations, setup instructions and screenshots.
- Automated tests and CI badge.
- A 20-second demo GIF showing: live entities → an emergency alert → an analytic question → a route → historical replay.
- A short performance report with entity count, FPS, WS bandwidth, API p95 latency and agent evaluation scores.
