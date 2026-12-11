# WorldVector — implementation update

## Scope completed in this patch

This patch addresses specific Phase 1 defects found in the supplied archive. It is not a completion of the full master upgrade prompt.

### Critical route-map rendering
- `RouteMap` was imported by `WorldVector.tsx` but was never mounted in the JSX. As a result, the `OPEN FULL ROUTE MAP` control only changed state and no MapLibre workspace appeared.
- The route map is now mounted when a valid route exists and the user opens it.
- The root receives the `ge-route-map-active` class while the navigation workspace is open, activating the existing layout rules.
- The client validates route coordinates, coordinate ranges, distance and duration before treating a routing response as successful.

### Route geometry validation
- Valhalla polyline6 decoding now rejects malformed encoded values.
- Decoded geometry must contain at least two valid latitude/longitude points.
- Invalid or zero distance/duration values are rejected instead of being presented as a successful route.
- MapLibre continues to convert the server's `[latitude, longitude]` points into GeoJSON `[longitude, latitude]` coordinates.

### Aircraft feed reliability
- OpenSky responses with no usable airborne positions now trigger the configured ADSB.lol fallback rather than silently replacing the current feed with an empty snapshot.
- Aircraft coordinates are validated before ingestion.
- ADSB.lol regional requests are handled independently: successful regions can still contribute data if another configured region fails.
- The status note identifies successful regions and failed regions. This remains a regional fallback, not global coverage.
- Aircraft records older than two minutes are removed from the active snapshot, preventing indefinitely stale aircraft from remaining visible.

### Maritime feed reliability
- AISStream positions now validate MMSI and geographic coordinates.
- Older position reports do not overwrite newer records.
- Source timestamps are used when the feed supplies a parseable UTC timestamp; otherwise receipt time is used.
- Valid vessel updates trigger an immediate snapshot callback.
- Reconnect timers are cleared on shutdown and do not intentionally restart a stopped source.
- Digitraffic positions now validate coordinate ranges, discard stale reports and avoid overwriting newer vessel positions.

## Files changed

- `web/components/WorldVector.tsx`
- `server/src/routing.ts`
- `server/src/aircraft.ts`
- `server/src/ships.ts`
- `server/src/digitraffic.ts`

## Verification performed

- All `.ts` and `.tsx` files passed a TypeScript transpilation/syntax diagnostic pass using the globally installed TypeScript compiler API.
- Full dependency installation was attempted for both frontend and backend, but `npm ci` timed out in this environment.
- Consequently, dependency-backed semantic typechecks, Next.js production build, backend runtime tests, provider integration tests and Playwright tests could not be completed. They are not claimed as passing.

## Remaining work

The archive still does not implement most of the master prompt. In particular, it does not yet contain a full unified multi-provider global intelligence platform, worldwide AIS coverage, a broad ADS-B provider registry, weather/wildfire layers, a PostGIS historical store, historical replay, viewport-filtered WebSocket subscriptions, a full cross-domain AI tool suite, a 50-command evaluation harness, Prometheus metrics, CI/CD or the complete requested E2E suite.

External provider credentials and licensing are still required for expanded aircraft and maritime coverage. Digitraffic is regional (Finnish waterways), and the default ADSB.lol fallback remains limited to configured geographic centers.

## Local verification commands

From `server/`:

```bash
npm ci
npm run typecheck
```

From `web/`:

```bash
npm ci
npm run build
```

Then run both processes and verify a Mumbai-to-Pune car route in the browser. Confirm the full-screen MapLibre workspace opens, displays the route line and A/B markers, and remains fitted after switching basemaps.
