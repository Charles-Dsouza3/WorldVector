"use client";

import { useEffect, useRef, useState } from "react";
import type { Map as LeafletMap, LatLngTuple } from "leaflet";

type Props = {
  geometry: [number, number][];
  originLabel: string;
  destinationLabel: string;
  onClose: () => void;
  choices?: { distanceKm: number; durationSeconds: number; label?: string }[];
  activeRoute?: number;
  onRoute?: (index: number) => void;
  estimated?: boolean;
  routeNote?: string;
};

type Basemap = "hybrid" | "road" | "satellite";
const ARCGIS = "https://server.arcgisonline.com/ArcGIS/rest/services/";
const ROAD_TILES = process.env.NEXT_PUBLIC_ROAD_TILE_URL ?? "https://tile.openstreetmap.org/{z}/{x}/{y}.png";
const IMAGERY = ARCGIS + "World_Imagery/MapServer/tile/{z}/{y}/{x}";
const LABELS = [
  ARCGIS + "Reference/World_Transportation/MapServer/tile/{z}/{y}/{x}",
  ARCGIS + "Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}",
];

function unwrap(geometry: LatLngTuple[]): LatLngTuple[] {
  let previous = geometry[0][1];
  return geometry.map(([lat, lon]) => {
    const nearest = lon + 360 * Math.round((previous - lon) / 360);
    previous = nearest;
    return [lat, nearest];
  });
}

export default function RouteMap({
  geometry, originLabel, destinationLabel, onClose, choices, activeRoute, onRoute, estimated, routeNote,
}: Props) {
  const hostRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<LeafletMap | null>(null);
  const [lib, setLib] = useState<typeof import("leaflet")>();
  const [basemap, setBasemap] = useState<Basemap>("hybrid");
  const [tileMessage, setTileMessage] = useState("");
  const [mapError, setMapError] = useState("");

  useEffect(() => {
    let stopped = false;
    void import("leaflet").then(module => {
      if (!stopped) setLib(module.default);
    }).catch(() => { if (!stopped) setMapError("The route map could not start. Reopen it to try again."); });
    return () => { stopped = true; };
  }, []);

  useEffect(() => {
    const host = hostRef.current;
    if (!lib || !host) return;
    const map = lib.map(host, { preferCanvas: true, zoomControl: false, minZoom: 2, maxZoom: 19, zoomSnap: 0.5 });
    mapRef.current = map;
    lib.control.zoom({ position: "bottomright" }).addTo(map);
    const resize = new ResizeObserver(() => map.invalidateSize({ pan: false }));
    resize.observe(host);
    return () => {
      resize.disconnect();
      map.remove();
      mapRef.current = null;
    };
  }, [lib]);

  useEffect(() => {
    const map = mapRef.current;
    if (!lib || !map || geometry.length < 2) return;
    const points = unwrap(geometry);
    const layer = lib.layerGroup().addTo(map);
    lib.polyline(points, { color: "#063548", opacity: 0.95, weight: 11, interactive: false }).addTo(layer);
    lib.polyline(points, {
      color: estimated ? "#ffd166" : "#43dbff",
      weight: 6, opacity: 1, dashArray: estimated ? "10 7" : undefined, interactive: false,
    }).addTo(layer);
    const mark = (point: LatLngTuple, text: string, label: string, cls: string) => {
      const icon = lib.divIcon({ className: "ge-route-marker " + cls, html: text, iconSize: [29, 29], iconAnchor: [15, 15] });
      const tooltip = document.createElement("span");
      tooltip.textContent = label;
      lib.marker(point, { icon, title: label }).bindTooltip(tooltip, { direction: "top" }).addTo(layer);
    };
    mark(points[0], "A", originLabel, "start");
    mark(points.at(-1)!, "B", destinationLabel, "end");
    map.invalidateSize({ pan: false });
    const narrow = map.getSize().x < 820;
    const panel = hostRef.current?.closest(".ge-root")?.querySelector(".ge-route")?.getBoundingClientRect();
    const below = narrow ? Math.max(85, Math.min(map.getSize().y * 0.44, (panel?.height ?? 40) + 44)) : 98;
    map.fitBounds(lib.latLngBounds(points), {
      paddingTopLeft: narrow ? [32, 116] : [Math.min(405, map.getSize().x * 0.38), 120],
      paddingBottomRight: [narrow ? 32 : 85, below],
      maxZoom: 16, animate: false,
    });
    if (hostRef.current) hostRef.current.dataset.routeReady = "true";
    return () => { layer.remove(); };
  }, [lib, geometry, originLabel, destinationLabel, estimated]);

  useEffect(() => {
    const map = mapRef.current;
    if (!lib || !map) return;
    const layers = lib.layerGroup().addTo(map);
    let loaded = false;
    let fallback = false;
    let disposed = false;
    setTileMessage("");
    const timer = setTimeout(() => {
      if (!loaded) setTileMessage("Basemap tiles are slow to load. The route is ready.");
    }, 8000);
    const attribution = {
      road: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a>',
      satellite: "Tiles © Esri and its imagery providers",
    };
    const addPrimary = (imagery: boolean) => {
      const layer = lib.tileLayer(imagery ? IMAGERY : ROAD_TILES, {
        attribution: imagery ? attribution.satellite : attribution.road, maxNativeZoom: 19, maxZoom: 19,
      });
      layer.on("tileload", () => {
        loaded = true;
        clearTimeout(timer);
        if (!fallback) setTileMessage("");
      });
      layer.on("load", () => {
        if (!loaded && !fallback && imagery) {
          fallback = true;
          // Leaflet still accesses the current layer after dispatching its load event.
          queueMicrotask(() => {
            if (disposed) return;
            layers.clearLayers();
            setTileMessage("Satellite imagery is unavailable. Showing the road basemap.");
            addPrimary(false);
          });
        } else if (!loaded) {
          setTileMessage("Basemap tiles are unavailable. The route is still displayed.");
        }
      });
      layers.addLayer(layer);
    };
    addPrimary(basemap !== "road");
    if (basemap === "hybrid" && !fallback) {
      for (const url of LABELS) layers.addLayer(lib.tileLayer(url, { attribution: "Reference labels © Esri", maxNativeZoom: 19, maxZoom: 19 }));
    }
    return () => { disposed = true; clearTimeout(timer); layers.remove(); };
  }, [lib, basemap]);

  return (
    <section className="ge-route-map" aria-label="Route map">
      <div className="ge-route-map-host" ref={hostRef} data-basemap={basemap} />
      <div className="ge-map-toolbar">
        <div className="ge-map-title">
          <strong>{originLabel} → {destinationLabel}</strong>
          <span>{routeNote || "Route map"}</span>
        </div>
        <div className="ge-map-actions">
          {choices && choices.length > 1 && <label>Route <select value={activeRoute} aria-label="Route alternative" onChange={e => onRoute?.(Number(e.target.value))}>
            {choices.map((choice, i) => <option key={i} value={i}>{choice.label ?? (i === 0 ? "Primary" : "Alternative " + i)} · {choice.distanceKm.toFixed(1)} km</option>)}
          </select></label>}
          <div className="ge-map-styles">
            {(["hybrid", "road", "satellite"] as Basemap[]).map(style => (
              <button key={style} className={basemap === style ? "active" : ""} aria-pressed={basemap === style} onClick={() => setBasemap(style)}>
                {style.toUpperCase()}
              </button>
            ))}
          </div>
          <button className="ge-map-close" onClick={onClose}>BACK TO GLOBE</button>
        </div>
      </div>
      {(mapError || tileMessage) && <div className="ge-map-error" role="status">{mapError || tileMessage}</div>}
    </section>
  );
}


