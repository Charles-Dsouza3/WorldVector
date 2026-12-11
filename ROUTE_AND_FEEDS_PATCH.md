# WorldVector – route map and live-feed reliability patch

## What's changed

- Added a full-screen MapLibre route view that opens automatically after route calculation.
- Default basemap is **Hybrid**: Esri World Imagery with transportation and place-label reference layers.
- Added Road and Satellite basemap switches.
- The route is drawn as a thick, high-contrast line with A/B markers.
- Map camera fits the route bounds automatically; the globe is zoomed toward the route too.
- Added an ADSB.lol regional fallback when OpenSky returns 429 or another upstream error.
- Default fallback coverage centers cover Mumbai, Delhi, Bengaluru, Kolkata and Hyderabad (up to 250 nautical miles per center).
- Added `ADSBLOL_REGIONS` so additional areas can be configured.

## Install

From `web`:

```powershell
npm install
npm run dev
```

From `server`:

```powershell
npm install
npm run dev
```

The web package adds `maplibre-gl`. If your lockfile is tracked, regenerate it with `npm install` in `web`.

## Server environment

Keep your existing Groq settings and OpenSky credentials. Add this to `server/.env`:

```env
ADSBLOL_REGIONS=19.076,72.878,250;28.614,77.209,250;12.972,77.595,250;22.573,88.364,250;17.385,78.487,250
```

This fallback is regional, not a complete worldwide feed. Each ADSB.lol point query covers up to 250 NM. Add regional centers for places you want to monitor. OpenSky remains the primary global snapshot source when it is available. ADSB.lol API documentation: https://skmtc.dev/adsb/apis/adsb-lol-api/docs/v2/point/%3Alat/%3Alon/%3Aradius/get

## Important maritime coverage note

Digitraffic is a Finland-region AIS feed, not a worldwide AIS service. Selecting it will naturally show vessels mainly around Finland. A global ship picture requires a set of licensed/open regional AIS providers with coverage in the areas you care about, or a global AIS provider. Do not interpret the local count as global vessel coverage. Keep source provenance and coverage visible in the UI.

## Map tiles and attribution

The map uses Esri World Imagery and Esri reference tiles for hybrid mode, and OpenFreeMap's Liberty style for road mode. These are third-party tile services with their own availability, attribution and usage policies. For production/high traffic, use a commercial/self-hosted tile service and review its terms. MapLibre GL JS docs: https://maplibre.org/maplibre-gl-js/docs/

## Validation

After installing dependencies, run:

```powershell
# server
npm run typecheck

# web
npm run build
```

This archive was source-patched but a full dependency-backed build was not executed in this environment.
