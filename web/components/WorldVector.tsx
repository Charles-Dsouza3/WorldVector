"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { Scene } from "@/lib/scene";
import IntelligencePanel, { EventDetail } from "@/components/Intelligence";
import TrackTools from "@/components/TrackTools";
import { type EventLayer, type GeoEvent, type SearchHit, type TrackPoint, EVENT_LAYERS } from "@/lib/intelligence";
import RouteMap from "@/components/RouteMap";
import PlaceInput, { type Place } from "@/components/PlaceInput";
import { SERVER_URL, useStream } from "@/lib/useStream";
import { listenOnce, speak, speechRecognitionSupported, type Listener } from "@/lib/voice";
import type { Action, CommandResult, Entity, LayerId, Selected, Tle } from "@/lib/types";
import { EXPLORATION_VIEWS, GLOBE_LAYERS, SAVED_VIEWS_LIMIT, parseView, readSavedViews, viewHash, writeSavedViews, type GlobeView, type SavedView } from "@/lib/globe-view";
import { DEMO_ENTITIES, DEMO_EVENTS, SAMPLE_TIME, demoPlaces, demoTrail } from "@/lib/demo";
import { loadVesselTiles, OPEN_WATERS_NAME, vesselTiles } from "@/lib/open-waters";

const LAYERS: { id: LayerId; label: string; color: string }[] = [
  { id: "aircraft", label: "Aircraft", color: "#ffd166" },
  { id: "ships", label: "Ships", color: "#4cc9f0" },
  { id: "satellites", label: "Satellites", color: "#ff6b9d" },
];

const EXAMPLES = ["Show flights over Mumbai", "Where is the ISS?", "How many aircraft over India?"];
const WORKSPACES = [
  { id: "explore", label: "Explore" }, { id: "routes", label: "Routes" },
  { id: "intelligence", label: "Intelligence" }, { id: "saved", label: "Saved views" },
  { id: "layers", label: "Layers" },
] as const;
type Workspace = typeof WORKSPACES[number]["id"];
const TRAVEL_MODES = {
  car: "Car", motorcycle: "Motorcycle", bicycle: "Bicycle", walking: "Walking",
  scooter: "Motor scooter", transit: "Public transit", airplane: "Airplane (estimate)", ship: "Ship (estimate)",
} as const;
type RoadMode = keyof typeof TRAVEL_MODES;
type RoadOption = {
  distanceKm: number; durationSeconds: number; label?: string; geometry: [number, number][];
  origin?: Place; destination?: Place; maneuvers: { instruction: string; distanceKm: number }[];
};
type RoadRoute = RoadOption & {
  alternatives?: RoadOption[]; origin: Place; destination: Place; mode: RoadMode;
  provider: string; estimated?: boolean; note?: string;
};
function travelDuration(seconds: number) {
  const minutes = Math.round(seconds / 60);
  const hours = Math.floor(minutes / 60);
  return hours ? hours + " h " + (minutes % 60) + " min" : minutes + " min";
}

export default function WorldVector() {
  const [demo] = useState(() => new URLSearchParams(window.location.search).get("demo") === "1");
  const containerRef = useRef<HTMLDivElement>(null);
  const sceneRef = useRef<Scene | null>(null);
  const pendingRef = useRef<Entity[] | null>(null);
  const openWatersRows = useRef<Entity[]>([]);
  const pendingSelection = useRef<{ id: string; until: number } | null>(null);
  const listenerRef = useRef<Listener | null>(null);
  const commandRef = useRef<HTMLInputElement>(null);

  const [counts, setCounts] = useState<Record<LayerId, number>>({ aircraft: 0, ships: 0, satellites: 0 });
  const [globeUnavailable, setGlobeUnavailable] = useState(false);
  const [introPlaying, setIntroPlaying] = useState(false);
  const [density, setDensity] = useState(false);
  const [workspace, setWorkspace] = useState<Workspace>("explore");
  const [placeQuery, setPlaceQuery] = useState("");
  const [exploredPlace, setExploredPlace] = useState<Place | null>(null);
  const [viewName, setViewName] = useState("");
  const [activeView, setActiveView] = useState("");
  const [savedViews, setSavedViews] = useState(readSavedViews);
  const [viewStatus, setViewStatus] = useState("");
  const [shareUrl, setShareUrl] = useState("");
  const [visible, setVisible] = useState<Record<LayerId, boolean>>({ aircraft: true, ships: true, satellites: !demo });
  const [selected, setSelected] = useState<Selected | null>(null);
  const [input, setInput] = useState("");
  const [reply, setReply] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [listening, setListening] = useState(false);
  const [openWatersStatus, setOpenWatersStatus] = useState<{ ok: boolean; count: number; lastUpdate: number | null; note: string }>();
  const [canListen, setCanListen] = useState(false);
  const [events, setEvents] = useState<GeoEvent[]>([]);
  const [event, setEvent] = useState<GeoEvent | null>(null);
  const [eventVisible, setEventVisible] = useState<Record<EventLayer, boolean>>({
    weather: true, wildfires: true, earthquakes: true, storms: true, disasters: true,
  });
  const [token, setToken] = useState("");
  const [tokenDraft, setTokenDraft] = useState("");
  const [origin, setOrigin] = useState("Mumbai");
  const [destination, setDestination] = useState("Pune");
  const [originPlace, setOriginPlace] = useState<Place | null>(null);
  const [destinationPlace, setDestinationPlace] = useState<Place | null>(null);
  const [roadMode, setRoadMode] = useState<RoadMode>("car");
  const [roadRoute, setRoadRoute] = useState<RoadRoute | null>(null);
  const [routeIndex, setRouteIndex] = useState(0);
  const routeChoices = roadRoute ? [roadRoute, ...(roadRoute.alternatives ?? [])] : [];
  const currentRoute = routeChoices[routeIndex] ?? roadRoute;
  const [routeBusy, setRouteBusy] = useState(false);
  const [routeError, setRouteError] = useState<string | null>(null);
  const [routeMapOpen, setRouteMapOpen] = useState(false);

  const updateEntities = useCallback(() => {
    const records = pendingRef.current ?? [];
    const extra = openWatersRows.current;
    if (!extra.length) { sceneRef.current?.setEntities(records); return; }
    const existing = new Set(records.filter(row => row.type === "ship").map(row => row.id));
    const now = Date.now();
    sceneRef.current?.setEntities([...records, ...extra.filter(row => Number(row.meta?.expiresAt) > now && !existing.has(row.id))]);
  }, []);

  const onSnapshot = useCallback((entities: Entity[], events: GeoEvent[]) => {
    const scene = sceneRef.current;
    pendingRef.current = entities;
    updateEntities();
    setEvents(events);
    const pending = pendingSelection.current;
    if (scene && pending && (pending.until < Date.now() || scene.select(pending.id))) pendingSelection.current = null;
  }, [updateEntities]);
  const { connection, sources, subscribe } = useStream(onSnapshot, token, !demo);
  const showOpenWaters = !demo && visible.ships && !sources["Kpler AIS"]?.ok;
  const view = useCallback(() => sceneRef.current?.view(), []);
  const viewCenter = useCallback(() => view()?.center, [view]);
  const focus = useCallback(({ lat, lon }: { lat: number; lon: number }) => sceneRef.current?.flyTo(lat, lon, 0.42), []);
  const trail = useCallback((points: TrackPoint[]) => sceneRef.current?.setTrail(points), []);
  const replay = useCallback((point?: TrackPoint) => sceneRef.current?.replayAt(point), []);

  const setLayer = useCallback((layer: LayerId | EventLayer, on: boolean) => {
    if (layer !== "aircraft" && layer !== "ships" && layer !== "satellites") {
      setEventVisible(v => ({ ...v, [layer]: on }));
      if (!on) setEvent(e => e?.layer === layer ? null : e);
      return;
    }
    setVisible(v => ({ ...v, [layer]: on }));
    sceneRef.current?.setLayerVisible(layer, on);
  }, []);

  const applyView = useCallback((next: GlobeView, name = "", duration = 1250) => {
    setActiveView(name);
    pendingSelection.current = null;
    sceneRef.current?.clearSelection();
    setEvent(null);
    for (const layer of GLOBE_LAYERS) setLayer(layer, next.layers.includes(layer) && (!demo || layer !== "satellites"));
    setDensity(!!next.density);
    sceneRef.current?.setAircraftDensity(!!next.density);
    sceneRef.current?.flyTo(next.lat, next.lon, next.altitude, duration);
  }, [demo, setLayer]);

  useEffect(() => {
    if (demo) return;
    const sync = () => {
      if (introPlaying) return;
      const viewport = view();
      if (!viewport) return;
      subscribe({ bounds: viewport.bounds, layers: [
        ...(visible.aircraft ? ["aircraft" as const] : []),
        ...(visible.ships ? ["ships" as const] : []),
        ...EVENT_LAYERS.filter(layer => eventVisible[layer.id]).map(layer => layer.id),
      ] });
    };
    sync();
    const timer = setInterval(sync, 900);
    return () => clearInterval(timer);
  }, [demo, subscribe, view, visible, eventVisible, introPlaying]);

  useEffect(() => {
    sceneRef.current?.setEvents(events.filter(e => eventVisible[e.layer]));
  }, [eventVisible, events]);

  useEffect(() => {
    if (!showOpenWaters) return;
    const controller = new AbortController();
    let lastKey = "";
    let lastFetch = 0;
    let active = false;
    async function refresh() {
      if (active || controller.signal.aborted) return;
      const viewport = view();
      if (!viewport) return;
      const tiles = vesselTiles(viewport.bounds);
      const key = tiles.map(tile => `${tile.z}/${tile.x}/${tile.y}`).join(" ");
      const now = Date.now();
      if (!key || now - lastFetch < (key === lastKey ? 60_000 : 8_000)) return;
      active = true;
      lastKey = key;
      lastFetch = now;
      try {
        const { vessels, failed } = await loadVesselTiles(tiles, controller.signal);
        if (controller.signal.aborted) return;
        if (failed === tiles.length) {
          openWatersRows.current = [];
          setOpenWatersStatus({ ok: false, count: 0, lastUpdate: null, note: "Vessel tiles unavailable. Retrying shortly." });
        } else {
          openWatersRows.current = vessels;
          const note = failed ? "Some vessel tiles are unavailable." : "Recent AIS reports. Wide views show fewer markers in busy areas.";
          setOpenWatersStatus({ ok: true, count: vessels.length, lastUpdate: Date.now(), note });
        }
        updateEntities();
      } finally { active = false; }
    }
    const timer = setInterval(() => void refresh(), 2000);
    void refresh();
    return () => {
      controller.abort();
      clearInterval(timer);
      openWatersRows.current = [];
      updateEntities();
    };
  }, [showOpenWaters, updateEntities, view]);

  // ---- scene lifecycle ----
  useEffect(() => {
    if (!containerRef.current) return;
    let scene: Scene;
    try {
      scene = new Scene(containerRef.current, {
        onSelect: selected => {
          setSelected(selected);
          if (selected) setEvent(null);
        },
        onEvent: event => { scene.clearSelection(); setEvent(event); },
        onStats: setCounts,
        onIntro: setIntroPlaying,
      }, demo ? SAMPLE_TIME : undefined);
    } catch {
      containerRef.current.replaceChildren();
      setGlobeUnavailable(true);
      return;
    }
    sceneRef.current = scene;
    if (pendingRef.current) updateEntities();
    if (demo) {
      scene.setLayerVisible("satellites", false);
      onSnapshot(DEMO_ENTITIES, DEMO_EVENTS);
    } else setCanListen(speechRecognitionSupported());
    const restoreView = () => {
      const shared = parseView(window.location.hash);
      if (shared) applyView(shared, "Shared view", 0);
      return !!shared;
    };
    if (!restoreView()) scene.playIntro();
    window.addEventListener("hashchange", restoreView);

    let cancelled = false;
    const loadTles = async () => {
      try {
        const response = await fetch(SERVER_URL + "/api/tles?groups=stations,visual&limit=300");
        if (!response.ok) return;
        const data = (await response.json()) as { tles: Tle[] };
        if (!cancelled && data.tles.length) scene.setSatellites(data.tles);
      } catch { /* the next refresh will retry */ }
    };
    if (!demo) void loadTles();
    const satelliteTimer = demo ? undefined : setInterval(loadTles, 120_000);

    return () => {
      clearInterval(satelliteTimer);
      window.removeEventListener("hashchange", restoreView);
      cancelled = true;
      listenerRef.current?.stop();
      scene.destroy();
      sceneRef.current = null;
    };
  }, [applyView, demo, onSnapshot, updateEntities]);

  useEffect(() => {
    const shortcuts = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || e.target instanceof HTMLElement &&
          (e.target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(e.target.tagName))) return;
      if (e.key === "/" && !routeMapOpen) { e.preventDefault(); commandRef.current?.focus(); }
      if (e.key === "Escape") {
        sceneRef.current?.stopIntro(true);
        sceneRef.current?.clearSelection();
        setEvent(null);
        setRouteMapOpen(false);
      }
    };
    window.addEventListener("keydown", shortcuts);
    return () => window.removeEventListener("keydown", shortcuts);
  }, [routeMapOpen]);

  function captureView(): GlobeView | undefined {
    const scene = sceneRef.current;
    if (!scene) return;
    scene.stopIntro();
    const camera = scene.camera();
    const layers = { ...visible, ...eventVisible };
    return { ...camera, layers: GLOBE_LAYERS.filter(layer => layers[layer]), density };
  }

  function changeSavedViews(next: SavedView[], confirmation: string) {
    try {
      writeSavedViews(next);
      setSavedViews(next);
      setViewStatus(confirmation);
    } catch { setViewStatus("This browser could not save the view."); }
  }

  function saveView() {
    const view = captureView();
    if (!view || savedViews.length >= SAVED_VIEWS_LIMIT) return;
    const name = viewName.trim() || activeView || `${view.lat.toFixed(1)}°, ${view.lon.toFixed(1)}°`;
    changeSavedViews([{ ...view, id: crypto.randomUUID?.() ?? String(Date.now()), name }, ...savedViews], "View saved on this device.");
    setViewName("");
  }

  async function shareView() {
    const view = captureView();
    if (!view) return;
    const url = window.location.origin + window.location.pathname + (demo ? "?demo=1" : "") + viewHash(view);
    try {
      await navigator.clipboard.writeText(url);
      setShareUrl("");
      setViewStatus("View link copied.");
    } catch {
      setShareUrl(url);
      setViewStatus("Select and copy the view link.");
    }
  }

  const selectHit = useCallback((hit: SearchHit) => {
    const scene = sceneRef.current;
    if (!scene) return;
    setLayer(hit.layer, true);
    if (hit.layer !== "aircraft" && hit.layer !== "ships" && hit.layer !== "satellites") {
      scene.clearSelection();
      const e = events.find(event => event.id === hit.id);
      setEvent(e ?? { ...hit, layer: hit.layer, freshness: hit.freshness ?? (hit.layer === "weather" ? "forecast" : hit.source === "USGS" ? "observation" : "delayed") });
      focus(hit);
    } else if (!scene.select(hit.id)) {
      pendingSelection.current = { id: hit.id, until: Date.now() + 15_000 };
      focus(hit);
    }
  }, [events, focus, setLayer]);

  const applyActions = useCallback(
    (actions: Action[]) => {
      const scene = sceneRef.current;
      if (!scene) return;
      for (const a of actions) {
        if (a.type === "fly_to") scene.flyTo(a.lat, a.lon, a.altitude);
        else if (a.type === "set_layer") setLayer(a.layer, a.visible);
        else if (a.type === "clear_selection") scene.clearSelection();
        else if (a.type === "select") {
          if (!scene.select(a.id)) {
            const hit = scene.search(a.label);
            if (hit) { setLayer(hit.layer, true); scene.select(hit.id); }
            else {
              void fetch(SERVER_URL + "/api/search?limit=5&q=" + encodeURIComponent(a.id))
                .then(response => response.ok ? response.json() : null)
                .then(data => { const result = data?.results?.find((row: SearchHit) => row.id === a.id); if (result) selectHit(result); })
                .catch(() => {});
            }
          }
        }
      }
    },
    [setLayer, selectHit],
  );

  const runCommand = useCallback(
    async (raw: string, spoken: boolean) => {
      const text = raw.trim();
      if (!text) return;
      const say = (msg: string) => {
        setReply(msg);
        if (spoken) speak(msg);
      };
      const scene = sceneRef.current;
      if (!scene) return;

      // Fast path: a bare callsign / satellite name ("AIC101", "where is the ISS") resolves locally.
      const bare = text
        .replace(/^(?:where is|where's|find|track|locate|show me)\s+/i, "")
        .replace(/^the\s+/i, "")
        .replace(/[?.!]+$/, "")
        .trim();
      if (demo && bare && bare.split(/\s+/).length <= 3) {
        const hit = scene.search(bare);
        if (hit) {
          setLayer(hit.layer, true);
          scene.select(hit.id);
          say(`Found ${hit.name}.`);
          setInput("");
          return;
        }
      }

      if (demo) {
        say("Search by a sample ID such as DX101, or open the live globe for the full assistant.");
        return;
      }
      setBusy(true);
      try {
        const res = await fetch(`${SERVER_URL}/api/command`, {
          method: "POST",
          headers: { "Content-Type": "application/json", ...(token ? { Authorization: "Bearer " + token } : {}) },
          body: JSON.stringify({
            text,
            selectedId: selected?.id,
            selectedEventId: event?.id,
            viewportVessels: openWatersRows.current.filter(row => {
              if (Number(row.meta?.expiresAt) <= Date.now()) return false;
              const name = row.name.trim().toLowerCase();
              const query = text.toLowerCase();
              return row.id === selected?.id || query.includes(row.id.slice(3)) ||
                name.length >= 3 && query.includes(name);
            }).slice(0, 5).map(({ id, name, lat, lon, speed, heading, ts }) => ({ id, name, lat, lon, speed, heading, ts })),
          }),
        });
        if (!res.ok) throw new Error(res.status === 429 ? "Slow down a little." : "The command service failed.");
        const data = (await res.json()) as CommandResult;
        applyActions(data.actions);
        say(data.reply);
        setInput("");
      } catch (err) {
        say(err instanceof Error ? err.message : "Couldn't reach the server.");
      } finally {
        setBusy(false);
      }
    },
    [applyActions, demo, event?.id, selected?.id, setLayer, token],
  );

  const calculateRoute = async (event: FormEvent) => {
    event.preventDefault();
    if (routeBusy) return;
    setRoadRoute(null);
    setRouteMapOpen(false);
    sceneRef.current?.clearRoadRoute();
    setRouteBusy(true);
    setRouteError(null);
    try {
      const response = await fetch(`${SERVER_URL}/api/route`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ origin: originPlace ?? origin, destination: destinationPlace ?? destination, mode: roadMode }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Route calculation failed.");
      const route = data as RoadRoute;
      if (!Array.isArray(route.geometry) || route.geometry.length < 2 || route.geometry.some((point) =>
        !Array.isArray(point) || point.length !== 2 || !Number.isFinite(point[0]) || !Number.isFinite(point[1]) ||
        Math.abs(point[0]) > 90 || Math.abs(point[1]) > 180
      )) {
        throw new Error("The routing service returned invalid route geometry. No route was displayed.");
      }
      if (!Number.isFinite(route.distanceKm) || route.distanceKm <= 0 || !Number.isFinite(route.durationSeconds) || route.durationSeconds <= 0) {
        throw new Error("The routing service returned invalid distance or duration.");
      }
      setRouteIndex(0);
      setRoadRoute(route);
      sceneRef.current?.setRoadRoute(route.geometry);
      sceneRef.current?.focusRoute(route.geometry);
      setRouteMapOpen(true);
    } catch (error) {
      setRouteError(error instanceof Error ? error.message : "Could not calculate route.");
    } finally {
      setRouteBusy(false);
    }
  };

  const useCurrentLocation = () => {
    if (!navigator.geolocation) {
      setRouteError("Geolocation is not supported by this browser.");
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (position) => {
        setOriginPlace(null);
        setOrigin(`${position.coords.latitude.toFixed(5)}, ${position.coords.longitude.toFixed(5)}`);
        setRouteError(null);
      },
      () => setRouteError("Location permission was denied or the position is unavailable."),
      { enableHighAccuracy: true, timeout: 10_000, maximumAge: 30_000 },
    );
  };

  const clearRoute = () => {
    setRoadRoute(null);
    setRouteMapOpen(false);
    sceneRef.current?.clearRoadRoute();
  };

  const toggleMic = () => {
    if (listening) {
      listenerRef.current?.stop();
      return;
    }
    setReply(null);
    setListening(true);
    const l = listenOnce({
      onInterim: setInput,
      onFinal: (t) => {
        setInput(t);
        void runCommand(t, true);
      },
      onError: (msg) => setReply(msg),
      onEnd: () => setListening(false),
    });
    if (!l) {
      setListening(false);
      setReply("Voice input isn't supported in this browser. Type a command instead.");
    }
    listenerRef.current = l;
  };

  const down = !demo && connection !== "live";
  const aircraftNote = !sources.aircraft?.ok ? sources.aircraft?.note :
    sources.aircraft.note?.startsWith("AirLabs") ? "AirLabs worldwide snapshot. Last fetched " +
      new Date(sources.aircraft.lastUpdate ?? 0).toLocaleString() + "." :
    sources.OpenSky?.ok === false && sources["ADSB.lol"]?.ok ? "Regional aircraft coverage via ADSB.lol." : undefined;
  const visibleSources = showOpenWaters && openWatersStatus ? { ...sources, [OPEN_WATERS_NAME]: openWatersStatus } : sources;

  return (
    <main className={`ge-root${routeMapOpen ? " ge-route-map-active" : ""}`} data-workspace={workspace}
      data-intro={introPlaying ? "playing" : "idle"} data-selection={selected || event ? "open" : "closed"}>
      <div ref={containerRef} className="ge-globe" />

      <header className="ge-panel ge-title">
        <div className="ge-brand">
          <span className="ge-brand-mark" aria-hidden="true" />
          <h1>WorldVector</h1>
        </div>
        <nav className="ge-nav" aria-label="Workspace">
          {WORKSPACES.filter(({ id }) => !demo || id !== "routes" && id !== "intelligence").map(({ id, label }) => <button type="button" key={id} aria-pressed={workspace === id}
            className={id === "layers" ? "ge-mobile-layers" : undefined}
            onClick={() => { setWorkspace(id); if (id !== "routes") setRouteMapOpen(false); }}>{label}</button>)}
        </nav>
        <div className="ge-connection">
          <div className={`ge-pill ${demo ? "warn" : down ? "warn" : "ok"}`} role="status">
            <span className="dot" aria-hidden="true" />
            {demo ? "DEMO" : connection === "live" ? "LIVE" : connection === "locked" ? "LOCKED" : connection.toUpperCase()}
          </div>
          <a className="ge-demo-link" href={demo ? "/" : "/?demo=1"}>{demo ? "Live globe" : "Try demo"}</a>
          {connection === "locked" && <form className="ge-token" onSubmit={e => { e.preventDefault(); setToken(tokenDraft); }}>
            <input type="password" aria-label="Stream access token" placeholder="Access token" value={tokenDraft} onChange={e => setTokenDraft(e.target.value)} />
            <button>Unlock</button>
          </form>}
        </div>
      </header>
      {globeUnavailable && <p className="ge-webgl-status ge-panel" role="status">3D rendering is unavailable in this browser. You can still plan routes in 2D.</p>}

      {workspace === "explore" && <section className="ge-explore" aria-label="Explore the globe">
        <h2>Earth, in motion.</h2>
        <p>{demo ? "Explore simulated traffic and earthquake reports. Try DX101 to replay a sample trail." : "Explore live aircraft and vessels, satellite orbits, and environmental reports."}</p>
        <div className="ge-panel ge-explore-tools">
          <PlaceInput label="Find a place" placeholder="Search cities or areas" value={placeQuery} selected={exploredPlace}
            localSearch={demo ? demoPlaces : undefined}
            onEdit={text => { setPlaceQuery(text); setExploredPlace(null); }}
            onSelect={place => {
              setPlaceQuery(place.label); setExploredPlace(place); setActiveView(place.label);
              focus(place);
            }} />
          <h3>Explore by topic</h3>
          <div className="ge-presets">
            {EXPLORATION_VIEWS.filter(item => !demo || !item.view.layers.includes("satellites")).map(({ name, description, view }) => <button type="button" key={name}
              aria-pressed={activeView === name}
              onClick={() => applyView(view, name)}><strong>{name}</strong><small>{description}</small></button>)}
          </div>
        </div>
      </section>}

      {workspace === "saved" && <section className="ge-panel ge-saved ge-workspace-panel" aria-label="Saved views">
        <h2>Saved views</h2>
        <p>Keep a camera position and its visible layers on this device.</p>
        <form onSubmit={e => { e.preventDefault(); saveView(); }}>
          <label htmlFor="ge-view-name">View name</label>
          <input id="ge-view-name" placeholder={activeView || "Optional name"} value={viewName} maxLength={48}
            onChange={e => setViewName(e.target.value)} />
          <button type="submit" disabled={globeUnavailable || savedViews.length >= SAVED_VIEWS_LIMIT}>Save current view</button>
        </form>
        {savedViews.length >= SAVED_VIEWS_LIMIT && <p>Remove a view to save another.</p>}
        {savedViews.length > 0 && <ul>{savedViews.map(saved => <li key={saved.id}>
          <button type="button" onClick={() => applyView(saved, saved.name)}>{saved.name}</button>
          <button type="button" className="ge-remove-view" aria-label={`Remove ${saved.name}`}
            onClick={() => changeSavedViews(savedViews.filter(view => view.id !== saved.id), "View removed.")}>×</button>
        </li>)}</ul>}
      </section>}

      <aside className="ge-panel ge-layers" aria-label="Layers">
        <h2>Tracking layers</h2>
        {LAYERS.filter(l => !demo || l.id !== "satellites").map((l) => (
          <label key={l.id} className="ge-layer">
            <input type="checkbox" checked={visible[l.id]} onChange={(e) => setLayer(l.id, e.target.checked)} />
            <span className="swatch" style={{ background: l.color }} />
            <span className="name">{l.label}</span>
            <span className="count" title={demo ? "Simulated records" : l.id === "satellites" ? "Propagated satellite catalog" : "Reports in the viewport"}>
              {(demo || connection === "live" || l.id === "ships" && showOpenWaters && openWatersStatus?.ok) &&
                visible[l.id] ? counts[l.id].toLocaleString() : "—"}
            </span>
          </label>
        ))}
        <button type="button" className="ge-density-toggle" aria-pressed={density} onClick={() => {
          if (!density) setLayer("aircraft", true);
          setDensity(!density);
          sceneRef.current?.setAircraftDensity(!density);
        }}>Aircraft density</button>
        {density && visible.aircraft && <div className="ge-density-key" aria-label="Aircraft per hexagon">
          <span><i />1–4</span><span><i />5–14</span><span><i />15+</span>
          <small>Reported aircraft per hexagon</small>
        </div>}
        {aircraftNote && <p className="ge-note">{aircraftNote}</p>}
        {showOpenWaters && <div className="ge-ais-credit">
          <a href="https://openwaters.io/ais/#license" target="_blank" rel="noreferrer">Open Waters AIS · sources and licenses</a>
          <p>{openWatersStatus?.note ?? "Loading vessel reports…"}</p>
          <small>Credits: Open Waters AIS volunteer database (ODbL 1.0), Kystverket and BarentsWatch (NLOD 2.0),
            Fintraffic Digitraffic (CC BY 4.0), and AISHub contributors.</small>
        </div>}
        {!demo && <button type="button" className="ge-source-link" onClick={() => setWorkspace("intelligence")}>Environmental layers &amp; sources <span aria-hidden="true">↗</span></button>}
      </aside>

      {workspace === "intelligence" && <IntelligencePanel events={events} visible={eventVisible} sources={visibleSources} token={token}
        view={view} setLayer={setLayer} select={selectHit} focus={focus} />}
      {event && <EventDetail event={event} close={() => setEvent(null)} />}

      {workspace === "routes" && <aside className="ge-panel ge-route" aria-label="Route planner">
        <div className="ge-route-head"><h2>Route planner</h2>{roadRoute && <button onClick={clearRoute}>Clear</button>}</div>
        <form onSubmit={calculateRoute}>
          <PlaceInput label="Route origin" value={origin} selected={originPlace}
            onEdit={value => { setOrigin(value); setOriginPlace(null); }}
            onSelect={place => { setOrigin([place.label, place.detail].filter(Boolean).join(", ")); setOriginPlace(place); }} />
          <PlaceInput label="Route destination" value={destination} selected={destinationPlace}
            onEdit={value => { setDestination(value); setDestinationPlace(null); }}
            onSelect={place => { setDestination([place.label, place.detail].filter(Boolean).join(", ")); setDestinationPlace(place); }} />
          <button className="ge-location-button" type="button" onClick={useCurrentLocation}>USE MY LOCATION</button>
          <select value={roadMode} onChange={(e) => setRoadMode(e.target.value as RoadMode)} aria-label="Travel mode">
            {Object.entries(TRAVEL_MODES).map(([mode, title]) => <option key={mode} value={mode}>{title}</option>)}
          </select>
          <button type="submit" disabled={routeBusy}>{routeBusy ? "ROUTING…" : "FIND ROUTE"}</button>
        </form>
        {routeError && <p className="ge-note" role="alert">{routeError}</p>}
        {roadRoute && currentRoute && <div className="ge-route-result">
          <strong>{currentRoute.distanceKm.toFixed(1)} km</strong> · {roadRoute.estimated ? "Approx. " : ""}{travelDuration(currentRoute.durationSeconds)}
          <div className="ge-route-steps">{currentRoute.maneuvers.slice(0, 5).map((m, i) => <div key={i}>{i + 1}. {m.instruction}</div>)}</div>
          <small>{roadRoute.note && <>{roadRoute.note} · </>}{roadRoute.provider} · © OpenStreetMap contributors
            {roadRoute.provider === "OSRM / FOSSGIS" && <> · <a href="https://www.openstreetmap.org/fixthemap" target="_blank" rel="noreferrer">Fix the map</a></>}
          </small><button type="button" className="ge-open-route-map" onClick={() => setRouteMapOpen(true)}>OPEN FULL ROUTE MAP</button>
        </div>}
      </aside>}

      {routeMapOpen && roadRoute && currentRoute && (
        <RouteMap
          geometry={currentRoute.geometry}
          choices={routeChoices}
          activeRoute={routeIndex}
          onRoute={index => {
            const option = routeChoices[index];
            if (!option) return;
            setRouteIndex(index);
            sceneRef.current?.setRoadRoute(option.geometry);
            sceneRef.current?.focusRoute(option.geometry);
          }}
          originLabel={currentRoute.origin?.label ?? roadRoute.origin.label}
          destinationLabel={currentRoute.destination?.label ?? roadRoute.destination.label}
          estimated={roadRoute.estimated}
          routeNote={roadRoute.note ?? (roadRoute.estimated ? roadRoute.provider + " · Travel estimate" : roadRoute.provider)}
          onClose={() => setRouteMapOpen(false)}
        />
      )}

      {selected && (
        <section className="ge-panel ge-card" aria-label="Tracked object details">
          <button className="close" onClick={() => sceneRef.current?.clearSelection()} aria-label="Clear selection">
            ×
          </button>
          <div className="kind" style={{ color: LAYERS.find((l) => l.id === selected.layer)?.color }}>
            {selected.layer.toUpperCase()}
          </div>
          <h3>{selected.name}</h3>
          <dl>
            <dt>Altitude</dt>
            <dd>{selected.altKm >= 100 ? Math.round(selected.altKm).toLocaleString() : selected.altKm.toFixed(1)} km</dd>
            <dt>Speed</dt>
            <dd>{Math.round(selected.speedKmh).toLocaleString()} km/h</dd>
            {selected.heading !== null && (
              <>
                <dt>Heading</dt>
                <dd>{Math.round(selected.heading)}°</dd>
              </>
            )}
            {Object.entries(selected.extra).map(([k, v]) => (
              <div className="row" key={k}>
                <dt>{k}</dt>
                <dd>{v}</dd>
              </div>
            ))}
          </dl>
          {selected.extra.Source === OPEN_WATERS_NAME
            ? <p className="ge-note">Recent position from Open Waters AIS.</p>
            : <TrackTools key={selected.id} selected={selected} center={viewCenter} trail={trail} replay={replay} sampleTrail={demo ? demoTrail : undefined} />}
        </section>
      )}

      {!routeMapOpen && !globeUnavailable && <section className="ge-camera-controls" aria-label="Globe controls">
        <button type="button" aria-label="Zoom in" onClick={() => sceneRef.current?.zoom(0.75)}>+</button>
        <button type="button" aria-label="Zoom out" onClick={() => sceneRef.current?.zoom(1.35)}>−</button>
        <button type="button" onClick={() => {
          sceneRef.current?.resetCamera();
          setActiveView("");
        }}>Reset view</button>
        <button type="button" className="ge-intro-trigger" onClick={() => introPlaying ? sceneRef.current?.stopIntro(true) : sceneRef.current?.playIntro()}>
          {introPlaying ? "Skip intro" : "Replay intro"}
        </button>
        <button type="button" onClick={shareView}>Share view</button>
      </section>}
      {!routeMapOpen && (viewStatus || shareUrl) && <div className="ge-panel ge-view-feedback">
        <p role="status">{viewStatus}</p>
        {shareUrl && <input aria-label="Shareable globe link" readOnly value={shareUrl} onFocus={e => e.target.select()} />}
        <button type="button" aria-label="Dismiss notification" onClick={() => { setViewStatus(""); setShareUrl(""); }}>×</button>
      </div>}
      {!routeMapOpen && <footer className="ge-dock">
        {reply && <div className="ge-reply"><p role="status">{reply}</p>
          <button type="button" onClick={() => setReply(null)} aria-label="Dismiss reply">×</button></div>}
        <form
          className="ge-panel ge-command"
          onSubmit={(e) => {
            e.preventDefault();
            void runCommand(input, false);
          }}
        >
          <input
            ref={commandRef}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder={listening ? "Listening…" : demo ? "Find a sample object, e.g. DX101" : "Ask the globe about a place or object"}
            aria-label="Command"
            disabled={busy}
          />
          <kbd title="Focus command field">/</kbd>
          {canListen && (
            <button
              type="button"
              className={`mic ${listening ? "on" : ""}`}
              onClick={toggleMic}
              aria-pressed={listening}
              aria-label={listening ? "Stop listening" : "Start voice command"}
            >
              {listening ? "■" : "●"}
            </button>
          )}
          <button type="submit" disabled={busy || !input.trim()}>
            {busy ? "Working…" : demo ? "Find" : "Ask"}
          </button>
        </form>
        <div className="ge-chips">
          {(demo ? ["DX101", "MV Demo 101"] : EXAMPLES).map((ex) => (
            <button key={ex} onClick={() => void runCommand(ex, false)} disabled={busy}>
              {ex}
            </button>
          ))}
        </div>
      </footer>}
    </main>
  );
}
