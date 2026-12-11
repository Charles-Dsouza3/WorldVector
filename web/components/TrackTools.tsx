"use client";

import { useEffect, useRef, useState } from "react";
import type { Point, TrackPoint } from "@/lib/intelligence";
import { SERVER_URL } from "@/lib/useStream";
import type { Selected } from "@/lib/types";

type History = { points: TrackPoint[]; status: string; truncated: boolean };
type Pass = { start: number; end: number; peakAt: number; peakElevation: number; clipped: boolean };
type Prediction = { note: string; ageHours: number; passStatus: string; passes: Pass[] };

function exportTrail(id: string, points: TrackPoint[]) {
  const csvText = (value: string) => '"' + (/^[=+\-@\t\r]/.test(value) ? "'" : "") + value.replaceAll('"', '""') + '"';
  const rows = points.map(point => [
    csvText(id), new Date(point.ts).toISOString(), point.lat, point.lon, csvText(point.source),
  ].join(","));
  const blob = new Blob(["entity_id,observed_at_utc,latitude,longitude,source\r\n", rows.join("\r\n"), "\r\n"], { type: "text/csv;charset=utf-8" });
  const href = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = href;
  link.download = id.replace(/[^a-zA-Z0-9_-]/g, "-") + "-trail.csv";
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(href), 1000);
}

export default function TrackTools({ selected, center, trail, replay, sampleTrail }: {
  selected: Selected;
  center: () => Point | undefined;
  trail: (points: TrackPoint[]) => void;
  replay: (point?: TrackPoint) => void;
  sampleTrail?: (id: string) => TrackPoint[];
}) {
  const [history, setHistory] = useState<History>();
  const [days, setDays] = useState(1);
  const [time, setTime] = useState(0);
  const [speed, setSpeed] = useState(60);
  const [playing, setPlaying] = useState(false);
  const [prediction, setPrediction] = useState<Prediction>();
  const [latitude, setLatitude] = useState("");
  const [longitude, setLongitude] = useState("");
  const [message, setMessage] = useState("");
  const [working, setWorking] = useState(false);
  const request = useRef<AbortController | null>(null);
  const first = history?.points[0]?.ts ?? 0;
  const last = history?.points.at(-1)?.ts ?? 0;

  useEffect(() => () => { trail([]); replay(); }, [trail, replay]);
  useEffect(() => {
    if (!playing || last <= first) return;
    const timer = setInterval(() => setTime(t => Math.min(t + speed * 150, last)), 150);
    return () => clearInterval(timer);
  }, [playing, last, first, speed]);
  useEffect(() => {
    const points = history?.points;
    if (!points?.length) return;
    const next = points.findIndex(p => p.ts > time);
    replay(next === -1 ? points.at(-1) : points[Math.max(0, next - 1)]);
  }, [time, history, replay]);
  useEffect(() => () => request.current?.abort(), []);

  function showTrail(data: History) {
    setHistory(data);
    trail(data.points);
    setTime(data.points[0]?.ts ?? 0);
    setPlaying(false);
    if (!data.points.length) { replay(); setMessage("No recorded positions in this window."); }
  }

  async function load() {
    setMessage("");
    if (sampleTrail) {
      showTrail({ points: sampleTrail(selected.id), status: "sample", truncated: false });
      return;
    }
    setWorking(true);
    const dispose = new AbortController();
    request.current?.abort();
    request.current = dispose;
    try {
      const to = Date.now();
      const response = await fetch(SERVER_URL + "/api/history/" + encodeURIComponent(selected.id) + "?from=" + (to - days * 86400000) + "&to=" + to, { signal: dispose.signal });
      if (!response.ok) throw new Error();
      showTrail(await response.json());
    } catch { if (!dispose.signal.aborted) setMessage("Position history unavailable."); }
    finally { if (!dispose.signal.aborted) setWorking(false); }
  }

  async function passes() {
    const observer = latitude.trim() || longitude.trim() ? { lat: Number(latitude), lon: Number(longitude) } : center();
    if (!observer) return;
    if ((latitude.trim() && !longitude.trim()) || (longitude.trim() && !latitude.trim()) ||
      !Number.isFinite(observer.lat) || !Number.isFinite(observer.lon) || Math.abs(observer.lat) > 90 || Math.abs(observer.lon) > 180) {
      setMessage("Enter both observer coordinates in decimal degrees.");
      return;
    }
    setMessage("");
    setWorking(true);
    const dispose = new AbortController();
    request.current?.abort();
    request.current = dispose;
    try {
      const url = SERVER_URL + "/api/satellites/" + encodeURIComponent(selected.id) + "/passes?" +
        new URLSearchParams({ lat: String(observer.lat), lon: String(observer.lon) });
      const response = await fetch(url, { signal: dispose.signal });
      if (!response.ok) throw new Error();
      setPrediction(await response.json());
    } catch { if (!dispose.signal.aborted) setMessage("Pass prediction unavailable."); }
    finally { if (!dispose.signal.aborted) setWorking(false); }
  }

  return <div className="ge-track-tools">
    {selected.layer === "satellites" ? <>
      <label>Observer latitude <input type="number" value={latitude} onChange={e => setLatitude(e.target.value)} min={-90} max={90} step="any" /></label>
      <label>Observer longitude <input type="number" value={longitude} onChange={e => setLongitude(e.target.value)} min={-180} max={180} step="any" /></label>
      <button type="button" onClick={passes} disabled={working}>{latitude || longitude ? "Predict passes" : "Predict passes at globe center"}</button>
      {prediction && <>
        <p>{prediction.note} Element age {prediction.ageHours.toFixed(1)} h.</p>
        {prediction.passStatus === "elements_too_old" ? <p>Elements are too old for pass prediction.</p>
          : !prediction.passes.length ? <p>No passes above 10° in the next 24 hours.</p>
          : <ul>{prediction.passes.slice(0, 5).map(pass => <li key={pass.start}>{new Date(pass.start).toLocaleString()} · peak {pass.peakElevation.toFixed(1)}°{pass.clipped ? " · partial" : ""}</li>)}</ul>}
      </>}
    </> : <>
      {!sampleTrail && <label>History <select value={days} onChange={e => setDays(Number(e.target.value))} aria-label="History range">
        <option value={1}>24 hours</option><option value={3}>3 days</option><option value={7}>7 days</option>
      </select></label>}
      <button type="button" onClick={load} disabled={working}>{sampleTrail ? "Load sample trail" : "Load trail"}</button>
      {!!history?.points.length && <button type="button" onClick={() => exportTrail(selected.id, history.points)}>Download trail CSV</button>}
      {history && <p>{history.points.length} positions · {history.status === "sample" ? "Simulated sample" : history.status === "postgres" ? "PostgreSQL" : history.status === "memory" ? "Session history" : "Storage unavailable · session records"}{history.truncated ? " · limited to newest samples" : ""}</p>}
      {!!first && <>
        <label>Replay time <input type="range" min={first} max={last} step={1000} value={time} onChange={e => setTime(Number(e.target.value))} aria-label="Replay time" /></label>
        <p>{new Date(time).toLocaleString()}</p>
        <button type="button" disabled={last <= first} onClick={() => {
          if (time >= last) { setTime(first); setPlaying(true); }
          else setPlaying(p => !p);
        }}>{playing && time < last ? "Pause" : "Play"}</button>
        <select value={speed} onChange={e => setSpeed(Number(e.target.value))} aria-label="Replay speed">
          <option value={1}>1×</option><option value={10}>10×</option><option value={60}>60×</option><option value={300}>300×</option>
        </select>
      </>}
    </>}
    {message && <p role="status">{message}</p>}
  </div>;
}

