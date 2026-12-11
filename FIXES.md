# WorldVector – rendering fixes

## What was fixed

1. Removed an accidental aircraft-only emergency-squawk block from `writeSats()`.
   It referenced `layer`, `e`, and `now`, which do not exist in that function. This
   caused a `ReferenceError` during the animation frame and stopped the scene update
   loop before satellite instances could be rendered or picked.
2. Configured `globe.gl` path accessors explicitly. The route and orbit path data are
   arrays of `[latitude, longitude, altitudeFraction]`; without `pathPoints`,
   `pathPointLat`, and `pathPointLng`, globe.gl treated them as GeoJSON-like objects
   and did not have usable coordinates to draw.

## Apply

Replace your current `web/lib/scene.ts` with the one in this archive, or copy the two
changes above into your existing file.

Then restart both processes:

```powershell
# stop each dev server with Ctrl+C first
cd .\server
npm run dev
```

In another terminal:

```powershell
cd .\web
npm run dev
```

Hard-refresh the browser with Ctrl+Shift+R.

## Aircraft feed warning

The screenshot also shows `OpenSky rate limit (429)`. This is independent of the
globe rendering bug. The server currently has zero aircraft because OpenSky rejected
the request. Add valid OpenSky credentials to `server/.env` (`OPENSKY_USER` and
`OPENSKY_PASS`) if your OpenSky account/API access supports them, or configure a
second ADS-B data provider/fallback. Do not interpret a 0 aircraft count during a
429 as proof that no aircraft are flying.
