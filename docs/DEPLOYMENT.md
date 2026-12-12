# Deployment

## Vercel and Render

1. Push this project to a GitHub repository named `worldvector`. Keep local environment files out of Git.
2. In Vercel, import the repository as a Next.js project. Set the root directory to `web` and use Node.js 24. Open the production URL with `/?demo=1` to verify the sample globe.
3. Create a Node web service in Render and select an instance region near your Neon database. The backend service uses the `server` root directory, `npm ci --include=dev && npm run build` as its build command, `npm start` as its start command and `/health` as its health check.
4. In Neon, open Connect, select the branch and database you migrated, and turn off connection pooling to copy the direct connection string. If the database is new, apply the migrations below from your laptop using that URL. Set `DATABASE_URL` on the Render service to the complete Neon URL and set `CORS_ORIGIN` to the exact Vercel production origin. Render supplies `PORT`.
5. Set the live provider credentials from `server/.env.example` on Render. Use the [Kpler AIS settings](#kpler-ais) for maritime feeds. Enter the backend origin on Vercel as `NEXT_PUBLIC_SERVER_URL` and redeploy the frontend.
6. Check that Render’s `/health` reports `"storage":"postgres"`. Open the production globe and verify the stream connects. Share the `/?demo=1` link with users who do not need the live token.

[Vercel build configuration](https://vercel.com/docs/builds/configure-a-build) · [Render Web Services](https://render.com/docs/web-services) · [Neon connection strings](https://neon.com/docs/connect/connect-from-any-app)

## Database

Provision PostgreSQL 16 or newer. Apply the SQL files in numeric order. The tables are safe to create again. Set `DATABASE_URL` for the server process and grant its database role access to the three tables.

```sh
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f server/migrations/001_history.sql
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f server/migrations/002_event_history.sql
```

The backend samples reports at most once every 30 seconds per track, batches writes and prunes expired records hourly. Retention defaults to seven days and is configurable from 1 to 365 days. In-memory history retains up to 120 samples per track with global bounds. Archive capture starts when this service starts receiving reports. It does not backfill time periods before deployment.

## Build and serve

```sh
npm ci --prefix server
npm run build --prefix server
npm ci --prefix web
NEXT_PUBLIC_SERVER_URL=https://api.example.com npm run build --prefix web
npm start --prefix server
npm start --prefix web
```

Run the server and web start commands as separate supervised processes. Put both behind TLS. Set `CORS_ORIGIN=https://your-web-origin` and route `/stream` with WebSocket upgrade support and an idle timeout beyond 40 seconds. Set the public URL before building the web application. Keep OpenSky, Kpler AIS, FIRMS, Groq and database credentials only in the server environment.

Configure `STREAM_ACCESS_TOKEN` for the stream, agent and alert acknowledgements. The token is entered in the browser when the stream reports LOCKED. For private deployments, protect both origins and all HTTP reads with your gateway or identity proxy. Configure gateway quotas as well, since the built-in rate counters and shared acknowledgements are local to a deployment.

Use a dedicated Valhalla instance or licensed endpoint if the service receives sustained traffic. Verify coverage, terms and map attribution for each provider in the deployment's intended region and use case. Monitor `/health`, log events `provider_failure` and `history_storage_unavailable`, and verify traffic through the external TLS endpoint before cutover.

## Aircraft providers

Set `ADSBLOL_API_KEY` in `server/.env` locally or in the Render API service's environment. The backend sends it as the `x-api-key` header. `AIRCRAFT_PROVIDER=auto` tries OpenSky first and uses ADSB.lol if OpenSky is unavailable. Set `AIRCRAFT_PROVIDER=adsblol` to skip OpenSky.

Each configured center in `ADSBLOL_REGIONS` costs one request per refresh and covers up to 250 nautical miles. For continuous use, estimate daily requests as `centers × 86400 / ADSBLOL_POLL_SECONDS`. Match the interval and region count to your key's quota. Longer intervals can leave gaps as old reports expire. WorldVector observes the provider's `Retry-After` cooldown after HTTP 429. [ADSB.lol authentication and limits](https://www.adsb.lol/docs/open-data/api)

### AirLabs worldwide snapshots

Set `AIRLABS_API_KEY` in `server/.env` locally or in Render's backend environment. Set `AIRCRAFT_PROVIDER=airlabs` to use worldwide AirLabs snapshots first, with ADSB.lol as a regional fallback if no usable AirLabs snapshot is cached. This mode skips OpenSky. In the other modes, AirLabs is used when earlier providers have no usable aircraft positions. The backend makes one unfiltered request and shares the result across viewers. It keeps the key server-side.

`AIRLABS_POLL_SECONDS` defaults to 3600 and accepts values from 3600 to 86400. One continuously running instance at the default makes up to 744 scheduled calls in a 31-day month. Count cold starts, concurrent instances, and any other use of the same key separately. The backend honors HTTP Retry-After and retains a successful snapshot for up to two polling intervals. The globe labels these positions as a snapshot and leaves them out of recorded trails. [AirLabs flight API](https://airlabs.co/docs/flights)

## Kpler AIS

If Kpler is unavailable, the globe loads recent Open Waters AIS vessel tiles directly in the browser. No Open Waters key is needed for these tiles. The app displays attribution and uses those positions only for the globe markers. Backend maritime analysis and stored trails continue to use the configured server-side feed. [Open Waters tile reference](https://openwaters.io/api/ais/#vessels) · [Source terms](https://openwaters.io/ais/#license)

1. Visit the [Kpler developer portal](https://developers.kpler.com/) and request access to **Geospatial Web Services → Latest Vessel Information (LVI) → WFS GeoJSON**. Ask for a **global satellite + terrestrial AIS entitlement**, a WFS token or WFS username and password, and confirmation that the agreement allows your intended display and PostgreSQL retention. Share the intended polling rate and ask whether the plan applies any extra result limits. [LVI authentication and schema](https://servicedocs-sm.kpler.com/latest-vessel-information-lvi/#authentication)
2. Add the WFS token to `server/.env` as `KPLER_AIS_TOKEN`. For HTTP Basic credentials, use `KPLER_AIS_USERNAME` and `KPLER_AIS_PASSWORD` and leave the token unset. Remove the retired `AISSTREAM_API_KEY` and `SHIP_PROVIDER` entries. On Render, set the Kpler values in the backend service environment.
3. Start the backend with `npm run dev` from `server`. In a second terminal in the same directory, run `node test/kpler-smoke.mjs` after its first poll. The script checks local provider health, counts reports in Atlantic, Indian Ocean and Pacific test windows, and checks for satellite provenance. It prints counts and report times. Open **Intelligence → Provider health** for the Kpler status, or select a ship for its **AIS reception** and **Last reported** fields.

```dotenv
KPLER_AIS_TOKEN=
KPLER_AIS_USERNAME=
KPLER_AIS_PASSWORD=
KPLER_AIS_POLL_SECONDS=300
KPLER_AIS_MAX_AGE_MINUTES=180
KPLER_AIS_RESULTS_PER_SECTOR=750
```

Eight world sectors are queried per poll, at most two in parallel. Results are sorted by the provider timestamp and capped per sector. The globe shows a sample of recent received reports. Each ship is drawn at its reported coordinate. The max age is configurable for the cadence of your satellite coverage. If a poll fails, the prior snapshot remains available until individual reports age out. Provider health shows the failure, and HTTP 429 honors the upstream cooldown.

HTTP 401 or 403 usually means the credential or LVI entitlement needs checking. A successful request can still return sparse coverage. Compare the timestamp and reception source in your regions with the provider's coverage and entitlement.

## Verify and release

### Route planner providers

- The 2D route map uses Leaflet with Esri imagery and reference labels for Satellite and Hybrid, and OpenStreetMap raster tiles for Road. Set `NEXT_PUBLIC_ROAD_TILE_URL` before building if you operate a compatible authorized road tile service. Review [OpenStreetMap tile usage](https://operations.osmfoundation.org/policies/tiles/) before using the public tiles at scale.
- Place suggestions use Photon, with a fallback for named places from Open-Meteo Geocoding. Set `PHOTON_URL` to a self-hosted or managed Photon base for regular traffic. [Photon documentation](https://github.com/komoot/photon).
- Valhalla serves road modes first. If it cannot return a car, bicycle, or walking route, WorldVector tries the corresponding OSRM profile. For motorcycle routes that exceed Valhalla’s limit, it can display a clearly labeled car-profile estimate. Set `OSRM_MOTORCYCLE_URL` to an OSRM instance built with motorcycle restrictions for an exact profile. Set `OSRM_CAR_URL`, `OSRM_BIKE_URL`, or `OSRM_FOOT_URL` to dedicated endpoints for regular production traffic. [FOSSGIS routing service and usage](https://routing.openstreetmap.de/about.html).
- Public transit needs `VALHALLA_TRANSIT_URL` pointing to a Valhalla deployment with GTFS transit tiles and timetable coverage for the intended region. Airplane routes use a snapshot of [public-domain OurAirports data](https://ourairports.com/data/) filtered to airports with scheduled service and an IATA code. They draw great-circle estimates. Ship routes use the [Eurostat SeaRoute network](https://eurostat.github.io/searoute/) via `searoute-ts` for port-to-port estimates. Neither estimate queries travel schedules, fares or availability.

```sh
npm run typecheck --prefix server
npm run lint --prefix server
npm test --prefix server
npm run typecheck --prefix web
npm run lint --prefix web
cd web
npx playwright install chromium
npm run test:e2e
```

For the PostgreSQL integration test, set `TEST_DATABASE_URL` to an isolated migrated database. Run `npm run smoke --prefix server` against a running backend to sample real upstreams. Set `SMOKE_BASE_URL` if the API is elsewhere. Smoke output reports unavailable integrations individually.

For agent evaluation, set the server's Groq key, run the server, and invoke `npm run eval --prefix server`. Set `EVAL_BASE_URL` and `STREAM_ACCESS_TOKEN` if necessary. `EVAL_LIMIT` runs the first N cases. Tool selection is mechanically scored, while each JSON result contains a rubric for factual accuracy and provenance review. These runs use the live Groq account and data sources.

GitHub Actions applies migrations in its PostgreSQL service, validates both applications, runs Vitest and Chromium, and creates a source release for a passing version tag. The workflow does not assume a cloud account or deploy to an unspecified production host.

## Storage and scaling decisions

PostgreSQL is used for per-entity time-window reads, retained events and alert history. A fixed grid in the Node process indexes in-memory viewport queries. RBush would help when mixed point and polygon data need more selective dynamic indexing. PostGIS would add value when persisted regional geometry queries and polygon joins are needed. TimescaleDB becomes worth benchmarking when compressed time partitions or larger sustained ingestion are required. Turf.js would help with polygon operations, while the current public APIs use rectangular viewport or geofence checks and a great-circle distance calculation.

Operate one ingest/API process per deployment for consistent live state and bounded provider load. Multi-replica state, cross-process fanout and sustained high-volume performance require additional engineering and validation.

