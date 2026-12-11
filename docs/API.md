# API and WebSocket reference

The backend listens on port 4000 by default. Coordinates use WGS84. REST search coordinates are decimal degrees, route polylines use `[lat, lon]`, and viewport bounds use `west,south,east,north`. West greater than east crosses the antimeridian. Timestamps are Unix milliseconds unless explicitly formatted.

## HTTP endpoints

| Method and path | Parameters and behavior |
| --- | --- |
| `GET /health` | Process liveness, source status, storage mode, stream client count and cumulative frame/byte counters. |
| `GET /api/entities` | Current aircraft and ships. Optional `bounds`, `layers` and `limit`. |
| `GET /api/events` | Current environmental records and poll status. Optional `bounds`, `layers` and `limit`. |
| `GET /api/search` | Current movement and environmental records. Optional `q`, `bounds`, `layers`, `since` and `limit`. |
| `GET /api/clusters` | Grid summaries for current movement and events. Optional `bounds`, `layers` and `degrees`. |
| `GET /api/events/history` | Recorded environmental reports. Optional `from`, `to`, `layer` and `limit`. |
| `GET /api/history/:id` | Sampled movement by `ac:<ICAO24>` or `sh:<MMSI>`. Optional `from`, `to` and `limit`. Newest results are capped and returned in timestamp order. |
| `GET /api/alerts` | Up to 200 alerts. Set `active=false` to include expired entries. Optional `bounds`. |
| `POST /api/alerts/:id/ack` | Acknowledge an alert for this server. Use the configured Bearer token. |
| `GET /api/weather` | Required `lat` and `lon`. Returns model current conditions and up to 24 hourly records. |
| `GET /api/earthquakes` | Compatibility USGS GeoJSON endpoint. Returns 503 before a usable feed snapshot. |
| `GET /api/tles` | Optional `groups` and `limit` per group. Supported groups include stations, visual and starlink. |
| `GET /api/satellites` | Current catalog search by name or NORAD ID with `q` and optional `limit`. Includes calculated positions, element age and approximate period. |
| `GET /api/satellites/:id/passes` | Required observer `lat` and `lon`. Returns a sampled orbital ground track and 24-hour geometric passes above 10°, using 20-second samples. Elements over seven days old suppress pass calculations. |
| `GET /api/places` | `q` (3–160 characters). Returns `places` with `label`, `lat`, `lon`, and optional `detail`. Results use Photon with an Open-Meteo place-name fallback. |
| `POST /api/route` | JSON `origin`, `destination`, and `mode` from car, motorcycle, bicycle, walking, scooter, transit, airplane or ship. Each endpoint accepts a place name, latitude/longitude text, or the selected suggestion's `{ label, lat, lon }`. Airplane also accepts IATA airport codes and ship accepts UN/LOCODE port codes. Returns geometry, duration, source, optional alternatives and an estimate flag when applicable. |
| `POST /api/command` | JSON `text`. Returns `reply`, `actions`, `engine` and validated LLM tool names when available. Supports Bearer authentication when configured. |

`layers` is a comma-separated list drawn from aircraft, ships, weather, wildfires, earthquakes, storms and disasters. Response records use provider IDs, timestamps and explicit source fields. An empty list means the query matched no cached records. Check provider state for gaps in coverage. Environment records distinguish `observation`, `delayed` and `forecast`. Archive responses include the storage state and a truncation indicator.

## WebSocket

Connect to `/stream` and send a subscription:

```json
{"kind":"subscribe","bounds":[70,10,85,27],"layers":["aircraft","ships","storms"],"token":"configured-token"}
```

Omit `token` in open local mode. An empty `layers` array selects no data. The server sends `snapshot` with `at`, `entities` and `events`, and `status` with provider health. Subscribers receive an immediate snapshot, then updates every five seconds. Frames are snapshots for the specified viewport and layers. The web client replaces its previous records and resubscribes after reconnect.

The server sends WebSocket protocol pings every 20 seconds. It terminates unresponsive clients on the next heartbeat, caps buffered output at 1 MB before skipping another send, accepts up to 200 connections per process and enforces a 4 KB inbound frame limit. Close code 1008 indicates an authentication or protocol problem. The application supplies one shared token. To restrict all read APIs, add an identity layer at the reverse proxy.


