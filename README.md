# WorldVector

WorldVector is a Next.js and Three.js globe with a Node.js, Express and WebSocket backend. It combines public aircraft and vessel reports, propagated satellites, natural events, weather forecasts, route planning and a Groq-backed tool assistant.

## Portfolio demo

Run `npm ci` and `npm run dev` in `web`, then open `http://localhost:3000/?demo=1`. The sample mode runs in the browser with simulated aircraft, vessels and earthquakes. It needs only the web app.

1. Watch the 3D opening fly-in. **Skip intro** and **Replay intro** control the animation, and the site honors reduced-motion settings.
2. Choose **Air traffic** to see reported positions grouped by H3 hexagon. The legend shows the number of aircraft in each cell. Select a cell to zoom in.
3. Search for **DX101**, load its sample trail, scrub the replay, and download the CSV. It includes UTC timestamps, coordinates and the sample source.
4. Use **Saved views** to restore a camera and its layers on the same device, or **Share view** to copy a reproducible link. A demo link opens in sample mode.

Use **Live globe** to switch to connected providers, satellite propagation, route planning and the assistant.

## Run locally

Use Node.js 24 and npm. Copy `server/.env.example` to `server/.env` and `web/.env.local.example` to `web/.env.local`. In two terminals run:

```sh
cd server
npm ci
npm run dev
```

```sh
cd web
npm ci
npm run dev
```

Open `http://localhost:3000`. Public data loads when upstream providers are reachable. With `DATABASE_URL` unset, the server keeps a bounded history for the current process. To persist it, follow [Deployment](docs/DEPLOYMENT.md).

## Use the globe

- Toggle aircraft, ships and satellites in **Layers**. Select a marker to see its details.
- Open **Explore** to find a place, jump to a preset, or switch to aircraft density. Press `/` to focus the command bar.
- Open **Environmental layers** for weather, wildfires, earthquakes, storms and disasters. Forecast at globe center fetches Open-Meteo current model conditions and hourly estimates for 24 hours.
- Use **Search records** to search by name or identifier, with optional layer and viewport filters. Wide views group nearby environmental markers. Select a cluster to zoom in.
- Use **Load trail** on aircraft or vessels to display recorded positions and replay them at 1×, 10×, 60× or 300×. Each replay marker uses a recorded position timestamp.
- Select a satellite to display a propagated orbital path and ground track. **Predict passes at globe center** samples geometric visibility above 10° over the next 24 hours.
- View **Alerts** and **Provider health** in Live Intelligence. Aircraft squawks are reported codes. Movement alerts use a rule based on implied speed between reports and may indicate bad data.
- Plan a route for car, motorcycle, bicycle or walking. The MapLibre workspace supports hybrid, road and satellite styles, and lets you choose any alternatives Valhalla returns.
- Try “What is the forecast in Mumbai?”, “List earthquakes near Tokyo in the last 24 hours”, or “Check ship coverage, then count vessels over Finland.” Groq requires a server-side key. Layer, camera and selection commands have a local or server rule-based fallback.

## Provider coverage

| Source | Coverage and freshness |
| --- | --- |
| OpenSky | Airborne network state vectors. Coverage varies by available receivers and account quota. OAuth client credentials are supported. |
| ADSB.lol | Regional aircraft fallback or standalone provider. Five Indian metro areas by default and up to 250 NM per configured center. Set `ADSBLOL_API_KEY` for authenticated requests. [Setup and polling limits](docs/DEPLOYMENT.md#adsblol-aircraft) |
| Kpler AIS | Latest Vessel Information WFS. A global terrestrial and satellite entitlement supplies sampled vessel positions across world sectors. WorldVector displays the actual report time and reception source. See [Kpler AIS setup](docs/DEPLOYMENT.md#kpler-ais). |
| Open Waters AIS | Browser-side vessel tiles when Kpler is unavailable. Tiles cover the selected map area and thin markers at wide zoom levels. Available ships depend on receiver coverage and report age. [Open Waters sources and licenses](https://openwaters.io/ais/#license) |
| CelesTrak | Space stations and visual groups load by default. The TLE endpoint can also request Starlink. Positions and passes are calculations using cached elements. |
| USGS | Earthquake catalog reports from the past day. Magnitude and location can be revised as USGS updates its catalog. |
| NASA FIRMS and EONET | FIRMS VIIRS thermal detections require a map key. Thermal detections may have causes other than wildfire. EONET supplies categorized events and is used without a key. |
| GDACS | Event-layer reports when reachable. Only point geometry is ingested. |
| Open-Meteo | On-demand model weather at requested positions rounded to one decimal degree. There is no global weather grid or official warning feed in this release. |
| Valhalla | Road routes and available alternatives. The public default endpoint is suitable for development. Raster map attribution is shown on the Leaflet map. |

## Architecture and operations

```mermaid
flowchart LR
  Providers[Public data providers] --> API[Express ingestion and API]
  API <-->|Recorded trails and events| DB[(PostgreSQL)]
  API -->|Viewport WebSocket snapshots| UI[Next.js and Three.js globe]
  UI -->|Commands and route requests| API
  API --> Groq[Groq tool selection]
  Fixtures[Bundled simulated data] --> UI
```

The browser uses the same 3D scene, density layer and replay controls in both modes. The sample mode reads fixtures directly. The live mode subscribes to the viewport over WebSockets and retrieves recorded positions from the history API.

- [API and WebSocket reference](docs/API.md)
- [Deployment and CI](docs/DEPLOYMENT.md)
- [Implementation status and test results](IMPLEMENTATION_STATUS.md)
- [58 agent evaluation prompts](server/eval/prompts.json)

Previous patch and roadmap documents remain in the repository as historical records. Use `IMPLEMENTATION_STATUS.md` for the current scope.


