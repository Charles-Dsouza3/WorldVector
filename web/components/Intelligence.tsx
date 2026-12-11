"use client";

import { useEffect, useState, type FormEvent } from "react";
import { EVENT_LAYERS, type Alert, type Bounds, type EventLayer, type GeoEvent, type Point, type SearchHit } from "@/lib/intelligence";
import { SERVER_URL } from "@/lib/useStream";
import type { SourceStatus } from "@/lib/types";

type Weather = { current: GeoEvent; hourly: GeoEvent[] };
type Sat = { id: string; name: string; source: string; epoch: number; position?: Point & { ts: number } };
const freshness = { observation: "Reported observation", delayed: "Delayed provider report", forecast: "Model forecast" };
const labels: Record<string, string> = {
  temperature_2m: "Temperature (°C)", precipitation: "Precipitation (mm)", wind_speed_10m: "Wind (km/h)", wind_gusts_10m: "Gusts (km/h)", weather_code: "WMO weather code",
};

export function EventDetail({ event, close }: { event: GeoEvent; close: () => void }) {
  return <section className="ge-panel ge-card ge-event-detail" aria-label="Event details">
    <button className="close" onClick={close} aria-label="Close event">×</button>
    <div className="kind">{EVENT_LAYERS.find(l => l.id === event.layer)?.name}</div>
    <h3>{event.name}</h3>
    <p>{event.source} · {freshness[event.freshness]}</p>
    <p>{new Date(event.ts).toLocaleString()} · {event.lat.toFixed(2)}°, {event.lon.toFixed(2)}°</p>
    <dl>{Object.entries(event.details ?? {}).map(([key, value]) => (
      <div className="row" key={key}><dt>{labels[key] ?? key}</dt><dd>{value}</dd></div>
    ))}</dl>
  </section>;
}

export default function IntelligencePanel({ events, visible, sources, token, view, setLayer, select, focus }: {
  events: GeoEvent[];
  visible: Record<EventLayer, boolean>;
  sources: Record<string, SourceStatus>;
  token: string;
  view: () => { center: Point; bounds: Bounds } | undefined;
  setLayer: (layer: EventLayer, visible: boolean) => void;
  select: (hit: SearchHit) => void;
  focus: (point: Point) => void;
}) {
  const [query, setQuery] = useState("");
  const [inView, setInView] = useState(false);
  const [searchLayer, setSearchLayer] = useState("");
  const [results, setResults] = useState<SearchHit[]>([]);
  const [searched, setSearched] = useState(false);
  const [alerts, setAlerts] = useState<Alert[]>([]);
  const [history, setHistory] = useState(false);
  const [weather, setWeather] = useState<Weather | null>(null);
  const [error, setError] = useState("");
  const [alertError, setAlertError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const response = await fetch(SERVER_URL + "/api/alerts?active=" + !history, { signal: controller.signal });
        if (!response.ok) throw new Error();
        const body: { alerts: Alert[] } = await response.json();
        if (!controller.signal.aborted) { setAlerts(body.alerts); setAlertError(""); }
      } catch { if (!controller.signal.aborted) setAlertError("Alerts unavailable."); }
    }
    void load();
    const timer = setInterval(load, 15_000);
    return () => { controller.abort(); clearInterval(timer); };
  }, [history]);

  async function search(event: FormEvent) {
    event.preventDefault();
    const text = query.trim();
    if (!text || busy) return;
    setBusy(true);
    setError("");
    try {
      const params = new URLSearchParams({ q: text, limit: "12" });
      const bounds = inView ? view()?.bounds : undefined;
      if (bounds) params.set("bounds", bounds.join(","));
      if (searchLayer && searchLayer !== "satellites") params.set("layers", searchLayer);
      const paths = [
        searchLayer !== "satellites" ? "/api/search?" + params : "",
        !searchLayer || searchLayer === "satellites" ? "/api/satellites?q=" + encodeURIComponent(text) + "&limit=5" : "",
      ];
      const [ground, orbit] = await Promise.all(paths.map(async path => {
        if (!path) return null;
        const response = await fetch(SERVER_URL + path);
        if (!response.ok) throw new Error();
        return response.json();
      }));
      const sats = (orbit?.results ?? []) as Sat[];
      const matches = sats.flatMap((sat): SearchHit[] => {
        if (!sat.position) return [];
        if (bounds) {
          const [w, s, e, n] = bounds;
          const { lat, lon } = sat.position;
          if (lat < s || lat > n || (w <= e ? lon < w || lon > e : lon < w && lon > e)) return [];
        }
        return [{ ...sat.position, id: sat.id, name: sat.name, source: sat.source, layer: "satellites" }];
      });
      setResults([...matches, ...(ground?.results ?? [])]);
      setSearched(true);
    } catch { setError("Search unavailable."); }
    finally { setBusy(false); }
  }

  async function loadWeather() {
    const center = view()?.center;
    if (!center || busy) return;
    setBusy(true);
    setError("");
    try {
      const response = await fetch(SERVER_URL + "/api/weather?" + new URLSearchParams({ lat: String(center.lat), lon: String(center.lon) }));
      if (!response.ok) throw new Error();
      setWeather(await response.json());
      setLayer("weather", true);
    } catch { setWeather(null); setError("Open-Meteo forecast unavailable for this location."); }
    finally { setBusy(false); }
  }

  async function acknowledge(alert: Alert) {
    try {
      const response = await fetch(SERVER_URL + "/api/alerts/" + encodeURIComponent(alert.id) + "/ack", {
        method: "POST", headers: token ? { Authorization: "Bearer " + token } : undefined,
      });
      if (!response.ok) throw new Error();
      const body: { alert: Alert } = await response.json();
      setAlerts(rows => rows.map(row => row.id === alert.id ? body.alert : row));
      setAlertError("");
    } catch { setAlertError("Acknowledgement unavailable. Check the stream access token."); }
  }

  const quakeCount = events.filter(e => e.layer === "earthquakes").length;
  return <aside className="ge-panel ge-intel" aria-label="Live intelligence">
    <h2>LIVE INTELLIGENCE</h2>
    <div className="ge-intel-row"><span>EARTHQUAKES IN VIEW</span><strong>{quakeCount}</strong></div>
    <details className="ge-tools">
      <summary>Environmental layers</summary>
      {EVENT_LAYERS.map(layer => <label className="ge-layer" key={layer.id}>
        <input type="checkbox" checked={visible[layer.id]} onChange={e => setLayer(layer.id, e.target.checked)} />
        <span className="swatch" style={{ background: layer.color }} /><span>{layer.name}</span>
      </label>)}
      <button type="button" onClick={loadWeather} disabled={busy}>Forecast at globe center</button>
      {weather && <div className="ge-tool-result">
        <p>{weather.current.lat.toFixed(2)}°, {weather.current.lon.toFixed(2)}° · Open-Meteo model</p>
        <p>{weather.current.details?.temperature_2m ?? "—"} °C · {weather.current.details?.wind_speed_10m ?? "—"} km/h wind</p>
        <details><summary>24-hour forecast</summary>
          <ul>{weather.hourly.map(hour => <li key={hour.id}>{new Date(hour.ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })} · {hour.details?.temperature_2m ?? "—"} °C · {hour.details?.precipitation ?? "—"} mm</li>)}</ul>
        </details>
      </div>}
    </details>
    <details className="ge-tools">
      <summary>Search records</summary>
      <form onSubmit={search}>
        <input value={query} onChange={e => setQuery(e.target.value)} placeholder="Name or identifier" aria-label="Entity or event search" maxLength={120} required />
        <select value={searchLayer} onChange={e => setSearchLayer(e.target.value)} aria-label="Search layer">
          <option value="">All layers</option><option value="aircraft">Aircraft</option><option value="ships">Ships</option><option value="satellites">Satellites</option>
          {EVENT_LAYERS.map(layer => <option key={layer.id} value={layer.id}>{layer.name}</option>)}
        </select>
        <label><input type="checkbox" checked={inView} onChange={e => setInView(e.target.checked)} /> Current viewport</label>
        <button disabled={busy}>Search</button>
      </form>
      {searched && !results.length && <p>No records in current provider coverage.</p>}
      {results.map(hit => <button type="button" className="ge-record" key={hit.id} onClick={() => select(hit)}>{hit.name}<small>{hit.layer} · {hit.source}</small></button>)}
    </details>
    <details className="ge-tools">
      <summary>Alerts {alerts.length ? "(" + alerts.length + ")" : ""}</summary>
      <label><input type="checkbox" checked={history} onChange={e => setHistory(e.target.checked)} /> Include expired</label>
      {alertError && <p role="status">{alertError}</p>}
      {!alerts.length && !alertError && <p>No alerts in the current feed.</p>}
      {alerts.slice(0, 25).map(alert => <article className="ge-alert-entry" key={alert.id}>
        <button type="button" className="ge-record" onClick={() => focus(alert)}>{alert.title}<small>{alert.severity} · {alert.source} · {new Date(alert.ts).toLocaleString()}</small></button>
        {alert.acknowledgedAt ? <small>Acknowledged</small> : <button type="button" onClick={() => acknowledge(alert)}>Acknowledge</button>}
      </article>)}
    </details>
    <details className="ge-tools">
      <summary>Provider health</summary>
      {!Object.keys(sources).length && <p>Waiting for source status.</p>}
      {Object.entries(sources).filter(([name]) => !["aircraft", "ships"].includes(name)).map(([name, source]) =>
        <p key={name}><strong>{name}</strong> · {source.ok ? "Available" : "Unavailable"}{source.note ? " · " + source.note : ""}
          {source.lastUpdate ? <small>Last update {new Date(source.lastUpdate).toLocaleTimeString()}</small> : null}</p>)}
    </details>
    {error && <p role="status">{error}</p>}
  </aside>;
}

