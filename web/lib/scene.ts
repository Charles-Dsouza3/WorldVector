import { EVENT_LAYERS, type Bounds, type GeoEvent, type TrackPoint } from "./intelligence";
import Globe from "globe.gl";
import * as THREE from "three";
import { advance, aircraftAltFrac, fmtCoord, satelliteAltFrac } from "./geo";
import { buildOrbiters, propagateOrbiter, type Orbiter } from "./orbit";
import type { Entity, LayerId, Selected, Tle } from "./types";
import { HOME_CAMERA, type CameraView } from "./globe-view";

const DEG = Math.PI / 180;
const CAP: Record<LayerId, number> = { aircraft: 20_000, ships: 20_000, satellites: 3_000 };
const COLORS: Record<LayerId, number> = { aircraft: 0xffd166, ships: 0x4cc9f0, satellites: 0xff6b9d };
const MAX_DEAD_RECKON_S = 60;
const LOST_AFTER_MS = 3 * 60_000;

interface EntityRec {
  e: Entity;
  q: THREE.Quaternion;
}

interface SatRec {
  o: Orbiter;
  lat: number;
  lon: number;
  heightKm: number;
  speedKmh: number;
  ok: boolean;
}

export interface SceneCallbacks {
  onSelect: (sel: Selected | null) => void;
  onEvent: (event: GeoEvent) => void;
  onStats: (counts: Record<LayerId, number>) => void;
  onIntro: (playing: boolean) => void;
}

export interface SearchHit {
  id: string;
  layer: LayerId;
  name: string;
}

/**
 * Imperative 3D scene. React only talks to this class through a handful of methods so
 * that thousands of moving objects never go through React state.
 *
 * Every object is one instance of an InstancedMesh (3 draw calls total), moved by
 * dead-reckoning between server snapshots so motion looks continuous.
 */
export class Scene {
  private globe: InstanceType<typeof Globe>;
  private ro: ResizeObserver;
  private raf = 0;
  private lastTick = 0;
  private lastSat = 0;
  private lastEmit = 0;
  private lastTrack = 0;
  private destroyed = false;
  private introFrame = 0;
  private aircraftDensity = false;
  private reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");

  private mesh = {} as Record<LayerId, THREE.InstancedMesh>;
  private pos = {} as Record<LayerId, Float32Array>;
  private count: Record<LayerId, number> = { aircraft: 0, ships: 0, satellites: 0 };
  private visible: Record<LayerId, boolean> = { aircraft: true, ships: true, satellites: true };

  private aircraft: EntityRec[] = [];
  private ships: EntityRec[] = [];
  private sats: SatRec[] = [];
  private satLive: SatRec[] = [];
  private index = new Map<string, { layer: "aircraft" | "ships"; rec: EntityRec }>();
  private satIndex = new Map<string, SatRec>();

  private selectedId: string | null = null;
  private selectedLayer: LayerId | null = null;
  private lastKnown: EntityRec | null = null;
  private tracking = false;
  private halo: THREE.Mesh;
  private orbitPath: [number, number, number][] = [];
  private groundPath: [number, number, number][] = [];
  private trailPath: [number, number, number][] = [];
  private roadPath: [number, number, number][] = [];

  // scratch objects (avoid per-frame allocation)
  private m4 = new THREE.Matrix4();
  private v3 = new THREE.Vector3();
  private sc = new THREE.Vector3();
  private qId = new THREE.Quaternion();
  private yAxis = new THREE.Vector3(0, 1, 0);
  private emergencyColor = new THREE.Color(0xff3155);
  private normalInstanceColor = new THREE.Color(0xffffff);
  private pulseInstanceColor = new THREE.Color();
  private emergencyIndices = new Set<number>();

  constructor(
    private el: HTMLElement,
    private cb: SceneCallbacks,
    private sampleTime?: number,
  ) {
    const globe = new Globe(el, { animateIn: false, waitForGlobeReady: false });
    this.globe = globe;
    const densityColor = ({ sumWeight }: { sumWeight: number }) => sumWeight >= 15 ? "#ffd789" : sumWeight >= 5 ? "#7ad9c6" : "#3f91a5";
    globe
      .globeImageUrl("/earth/night.jpg")
      .bumpImageUrl("/earth/relief.png")
      .backgroundColor("rgba(0,0,0,0)")
      .atmosphereColor("#72b5d9")
      .atmosphereAltitude(0.15)
      .width(el.clientWidth)
      .height(el.clientHeight)
      .hexBinPointLat(point => (point as Entity).lat)
      .hexBinPointLng(point => (point as Entity).lon)
      .hexBinPointWeight(() => 1)
      .hexBinResolution(3)
      .hexMargin(0.19)
      .hexAltitude(({ sumWeight }) => Math.min(0.045, 0.004 + Math.log2(sumWeight + 1) * 0.0045))
      .hexTopColor(densityColor)
      .hexSideColor(densityColor)
      .hexTransitionDuration(0)
      .hexLabel(({ sumWeight }) => `${sumWeight} reported aircraft`)
      .onHexClick(({ center }) => this.flyTo(center.lat, center.lng, 0.26));

    const controls = globe.controls();
    controls.minDistance = 115;
    controls.maxDistance = 900;
    controls.enableDamping = true;
    globe.renderer().setPixelRatio(Math.min(window.devicePixelRatio, 1.7));
    controls.addEventListener("start", () => {
      this.stopIntro();
      this.tracking = false; // user took over the camera
    });
    this.moveCamera(this.homeCamera(), 0);
    this.reducedMotion.addEventListener("change", this.onMotionChange);

    // one InstancedMesh per layer
    const geoms: Record<LayerId, THREE.BufferGeometry> = {
      aircraft: new THREE.ConeGeometry(0.62, 1.9, 5),
      ships: new THREE.ConeGeometry(0.52, 1.45, 4),
      satellites: new THREE.SphereGeometry(0.9, 10, 10),
    };
    for (const layer of ["aircraft", "ships", "satellites"] as LayerId[]) {
      const mesh = new THREE.InstancedMesh(
        geoms[layer],
        new THREE.MeshBasicMaterial({ color: COLORS[layer] }),
        CAP[layer],
      );
      mesh.count = 0;
      mesh.frustumCulled = false;
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      globe.scene().add(mesh);
      this.mesh[layer] = mesh;
      this.pos[layer] = new Float32Array(CAP[layer] * 3);
    }

    this.halo = new THREE.Mesh(
      new THREE.SphereGeometry(1, 16, 12),
      new THREE.MeshBasicMaterial({ color: 0xffffff, wireframe: true, transparent: true, opacity: 0.9 }),
    );
    this.halo.visible = false;
    globe.scene().add(this.halo);

    // click (not drag) to select
    let down: { x: number; y: number } | null = null;
    const canvas = globe.renderer().domElement;
    canvas.addEventListener("pointerdown", (ev) => {
      down = { x: ev.clientX, y: ev.clientY };
    });
    canvas.addEventListener("pointerup", (ev) => {
      if (!down) return;
      const moved = Math.hypot(ev.clientX - down.x, ev.clientY - down.y);
      down = null;
      if (moved > 5) return;
      const hit = this.pick(ev.clientX, ev.clientY);
      if (hit) this.select(hit.id);
      else this.clearSelection();
    });

    this.ro = new ResizeObserver(() => {
      globe.width(el.clientWidth).height(el.clientHeight);
    });
    this.ro.observe(el);

    this.raf = requestAnimationFrame(this.tick);
  }

  // ---------- data in ----------

  setEntities(entities: Entity[]) {
    const ac: EntityRec[] = [];
    const sh: EntityRec[] = [];
    const idx = new Map<string, { layer: "aircraft" | "ships"; rec: EntityRec }>();
    for (const e of entities) {
      if (!Number.isFinite(e.lat) || !Number.isFinite(e.lon) || Math.abs(e.lat) > 90) continue;
      const rec: EntityRec = { e, q: this.dirQuat(e.lat, e.lon, e.heading) };
      if (e.type === "aircraft") {
        if (ac.length >= CAP.aircraft) continue;
        ac.push(rec);
        idx.set(e.id, { layer: "aircraft", rec });
      } else {
        if (sh.length >= CAP.ships) continue;
        sh.push(rec);
        idx.set(e.id, { layer: "ships", rec });
      }
    }
    if (this.mesh.aircraft.instanceColor) {
      for (const i of this.emergencyIndices) this.mesh.aircraft.setColorAt(i, this.normalInstanceColor);
      this.mesh.aircraft.instanceColor.needsUpdate = true;
    }
    this.emergencyIndices.clear();
    this.aircraft = ac;
    this.ships = sh;
    this.index = idx;
    if (this.aircraftDensity && this.visible.aircraft) this.updateDensity();

    if (this.selectedId && this.selectedLayer !== "satellites") {
      const hit = idx.get(this.selectedId);
      if (hit) this.lastKnown = hit.rec;
    }
    this.cb.onStats({
      aircraft: ac.length,
      ships: sh.length,
      satellites: this.satLive.length,
    });
  }

  setSatellites(tles: Tle[]) {
    const orbiters = buildOrbiters(tles).slice(0, CAP.satellites);
    this.sats = orbiters.map((o) => ({ o, lat: 0, lon: 0, heightKm: 0, speedKmh: 0, ok: false }));
    this.satIndex = new Map(this.sats.map((s) => [s.o.id, s]));
    this.lastSat = 0; // force propagation on next tick
  }

  // ---------- commands ----------

  camera(): CameraView {
    const { lat, lng, altitude } = this.globe.pointOfView();
    return { lat, lon: THREE.MathUtils.euclideanModulo(lng + 180, 360) - 180, altitude };
  }

  private moveCamera({ lat, lon, altitude }: CameraView, duration: number) {
    this.globe.pointOfView({ lat, lng: lon, altitude }, this.reducedMotion.matches ? 0 : duration);
  }

  private homeCamera(): CameraView {
    return this.el.clientWidth <= 550 ? { ...HOME_CAMERA, altitude: 3.45 } : HOME_CAMERA;
  }

  resetCamera() {
    const { lat, lon, altitude } = this.homeCamera();
    this.flyTo(lat, lon, altitude, 850);
  }

  playIntro() {
    this.stopIntro();
    this.tracking = false;
    if (this.reducedMotion.matches) {
      this.moveCamera(this.homeCamera(), 0);
      return;
    }
    const start = { lat: -21, lon: -19, altitude: 5.5 };
    const home = this.homeCamera();
    const startedAt = performance.now();
    this.moveCamera(start, 0);
    this.cb.onIntro(true);
    const frame = (now: number) => {
      const fraction = Math.min(1, (now - startedAt) / 2650);
      const eased = 0.5 - 0.5 * Math.cos(Math.PI * fraction);
      this.moveCamera({
        lat: THREE.MathUtils.lerp(start.lat, home.lat, eased),
        lon: THREE.MathUtils.lerp(start.lon, home.lon, eased),
        altitude: THREE.MathUtils.lerp(start.altitude, home.altitude, eased),
      }, 0);
      if (fraction < 1) this.introFrame = requestAnimationFrame(frame);
      else this.stopIntro();
    };
    this.introFrame = requestAnimationFrame(frame);
  }

  stopIntro(settle = false) {
    if (!this.introFrame) return;
    cancelAnimationFrame(this.introFrame);
    this.introFrame = 0;
    if (settle) this.moveCamera(this.homeCamera(), 0);
    this.cb.onIntro(false);
  }

  private onMotionChange = () => {
    if (this.reducedMotion.matches) this.stopIntro(true);
  };

  zoom(multiplier: number) {
    const camera = this.camera();
    this.flyTo(camera.lat, camera.lon, THREE.MathUtils.clamp(camera.altitude * multiplier, 0.15, 7.8), 380);
  }

  setLayerVisible(layer: LayerId, visible: boolean) {
    this.visible[layer] = visible;
    if (layer === "aircraft") this.updateDensity();
    else this.mesh[layer].visible = visible;
    if (!visible && this.selectedLayer === layer) this.clearSelection();
  }

  setAircraftDensity(show: boolean) {
    if (this.aircraftDensity === show) return;
    this.aircraftDensity = show;
    this.updateDensity();
  }

  private updateDensity() {
    const show = this.visible.aircraft && this.aircraftDensity;
    this.mesh.aircraft.visible = this.visible.aircraft && !show;
    this.globe.hexBinPointsData(show ? this.aircraft.map(({ e }) => e) : []);
  }

  flyTo(lat: number, lon: number, altitude = 0.6, ms = 1600) {
    this.stopIntro();
    this.tracking = false;
    this.moveCamera({ lat, lon, altitude }, ms);
  }

  /** Select by id; returns false if nothing live has that id. */
  select(id: string): boolean {
    let layer: LayerId;
    if (id.startsWith("sat:")) {
      if (!this.satIndex.get(id)?.ok) return false;
      layer = "satellites";
    } else {
      const hit = this.index.get(id);
      if (!hit) return false;
      layer = hit.layer;
      this.lastKnown = hit.rec;
    }
    this.selectedId = id;
    this.stopIntro();
    this.selectedLayer = layer;
    this.tracking = true;
    this.halo.visible = true;
    this.updateOrbitPath();
    const info = this.describeSelected();
    if (info) {
      const pov = this.globe.pointOfView();
      this.moveCamera(
        { lat: info.lat, lon: info.lon, altitude: Math.min(pov.altitude, layer === "satellites" ? 0.85 : 0.42) },
        1200,
      );
      this.lastTrack = Date.now() + (this.reducedMotion.matches ? 0 : 1200);
      this.cb.onSelect(info);
    }
    return true;
  }

  view() {
    const { lat, lng, altitude } = this.globe.pointOfView();
    const span = Math.max(12, Math.min(90, Math.ceil(Math.acos(1 / (1 + Math.max(0, altitude))) / DEG + 6)));
    const center = { lat: Math.round(lat), lon: Math.round(lng) };
    const north = Math.min(90, center.lat + span), south = Math.max(-90, center.lat - span);
    const width = north === 90 || south === -90
      ? 180 : Math.asin(Math.min(1, Math.sin(span * DEG) / Math.cos(center.lat * DEG))) / DEG;
    const wrap = (x: number) => ((x + 540) % 360) - 180;
    const bounds: Bounds = [width === 180 ? -180 : wrap(center.lon - Math.ceil(width)), south,
      width === 180 ? 180 : wrap(center.lon + Math.ceil(width)), north];
    return { center, bounds };
  }

  setEvents(events: GeoEvent[]) {
    const degrees = this.globe.pointOfView().altitude > 1 ? 8 : this.globe.pointOfView().altitude > 0.4 ? 3 : 0.35;
    const cells = new Map<string, { event: GeoEvent; count: number }>();
    for (const event of events) {
      if (!Number.isFinite(event.lat) || !Number.isFinite(event.lon)) continue;
      const key = [event.layer, Math.floor(event.lat / degrees), Math.floor(event.lon / degrees)].join(":");
      const cell = cells.get(key);
      if (cell) cell.count++;
      else cells.set(key, { event, count: 1 });
    }
    type Marker = { event: GeoEvent; count: number };
    this.globe.pointsData([...cells.values()])
      .pointLat((d: object) => (d as Marker).event.lat)
      .pointLng((d: object) => (d as Marker).event.lon)
      .pointAltitude(0.005)
      .pointRadius((d: object) => Math.min(0.8, 0.21 + Math.log2((d as Marker).count) * 0.13))
      .pointColor((d: object) => EVENT_LAYERS.find(l => l.id === (d as Marker).event.layer)?.color ?? "#fff")
      .pointLabel((d: object) => {
        const marker = d as Marker;
        const label = marker.count > 1 ? marker.count + " nearby " + marker.event.layer : marker.event.name;
        return label.replace(/[&<>"']/g, "");
      })
      .onPointClick((d: object) => {
        const marker = d as Marker;
        if (marker.count > 1) this.flyTo(marker.event.lat, marker.event.lon, 0.24);
        this.cb.onEvent(marker.event);
      });
    this.globe.ringsData(events.filter(event => event.layer === "earthquakes" && Number(event.details?.magnitude) >= 5).slice(0, 75))
      .ringLat((d: object) => (d as GeoEvent).lat).ringLng((d: object) => (d as GeoEvent).lon)
      .ringMaxRadius(1.8).ringPropagationSpeed(1.4).ringRepeatPeriod(1200)
      .ringColor(() => (t: number) => "rgba(255,105,65," + (1 - t) + ")");
  }

  setTrail(points: TrackPoint[]) {
    this.trailPath = points.map(p => [p.lat, p.lon, 0.007]);
    this.renderPaths();
  }

  replayAt(point?: TrackPoint) {
    this.globe.labelsData(point ? [point] : [])
      .labelLat((d: object) => (d as TrackPoint).lat)
      .labelLng((d: object) => (d as TrackPoint).lon)
      .labelAltitude(0.014).labelColor(() => "#f4df9d").labelText(() => "Replay")
      .labelSize(0.45).labelDotRadius(0.25);
  }

  setRoadRoute(points: [number, number][]) {
    this.roadPath = points.map(([lat, lon]) => [lat, lon, 0.003]);
    this.renderPaths();
  }

  /** Zoom the 3D globe toward a requested road route instead of leaving it at world scale. */
  focusRoute(points: [number, number][]) {
    if (!points.length) return;
    const lats = points.map((p) => p[0]);
    const lons = points.map((p) => p[1]);
    const lat = (Math.min(...lats) + Math.max(...lats)) / 2;
    // Circular mean avoids a bad center for routes crossing the antimeridian.
    const sin = lons.reduce((a, v) => a + Math.sin(v * DEG), 0);
    const cos = lons.reduce((a, v) => a + Math.cos(v * DEG), 0);
    const lon = Math.atan2(sin, cos) / DEG;
    const latSpan = Math.max(...lats) - Math.min(...lats);
    const lonSpan = Math.max(...lons) - Math.min(...lons);
    const spanKm = Math.max(latSpan * 111, lonSpan * 111 * Math.cos(lat * DEG), 8);
    const altitude = THREE.MathUtils.clamp(spanKm / 350, 0.08, 0.65);
    this.flyTo(lat, lon, altitude, 1400);
  }

  clearRoadRoute() {
    this.roadPath = [];
    this.renderPaths();
  }

  clearSelection() {
    this.selectedId = null;
    this.selectedLayer = null;
    this.lastKnown = null;
    this.tracking = false;
    this.halo.visible = false;
    this.orbitPath = [];
    this.groundPath = [];
    this.renderPaths();
    this.cb.onSelect(null);
  }

  /** Find the first live object whose name/id matches. */
  search(query: string): SearchHit | null {
    const q = query.trim().toLowerCase().replace(/\s+/g, "");
    if (q.length < 2) return null;
    const norm = (s: string) => s.toLowerCase().replace(/\s+/g, "");
    // exact match first, then substring; satellites first so "ISS" finds the station
    for (const exact of [true, false]) {
      const ok = (name: string) => (exact ? norm(name) === q : norm(name).includes(q));
      for (const s of this.satLive) if (ok(s.o.name) || ok(s.o.id) || ok(s.o.id.slice(4))) return { id: s.o.id, layer: "satellites", name: s.o.name };
      for (const r of this.aircraft) if (ok(r.e.name) || ok(r.e.id) || ok(r.e.id.slice(3))) return { id: r.e.id, layer: "aircraft", name: r.e.name };
      for (const r of this.ships) if (ok(r.e.name) || ok(r.e.id) || ok(r.e.id.slice(3))) return { id: r.e.id, layer: "ships", name: r.e.name };
    }
    return null;
  }

  destroy() {
    this.destroyed = true;
    cancelAnimationFrame(this.introFrame);
    this.reducedMotion.removeEventListener("change", this.onMotionChange);
    cancelAnimationFrame(this.raf);
    this.ro.disconnect();
    for (const m of Object.values(this.mesh)) {
      m.geometry.dispose();
      (m.material as THREE.Material).dispose();
    }
    this.halo.geometry.dispose();
    (this.halo.material as THREE.Material).dispose();
    this.globe._destructor();
  }

  // ---------- frame loop ----------

  private tick = (t: number) => {
    if (this.destroyed) return;
    this.raf = requestAnimationFrame(this.tick);
    if (t - this.lastTick < 50) return; // ~20 Hz updates; globe.gl renders at display rate
    this.lastTick = t;

    const now = Date.now();
    if (now - this.lastSat > 1000) {
      this.propagateSats(now);
      this.lastSat = now;
    }

    const dist = this.globe.camera().position.length();
    const k = THREE.MathUtils.clamp(dist / 300, 0.35, 2.2);

    this.writeEntities("aircraft", this.aircraft, k, this.sampleTime ?? now);
    this.writeEntities("ships", this.ships, k, this.sampleTime ?? now);
    this.writeSats(k);

    // selection halo + camera tracking + panel refresh
    if (this.selectedId) {
      const info = this.describeSelected();
      if (!info) {
        this.clearSelection();
      } else {
        const alt = this.selectedLayer === "satellites" ? satelliteAltFrac(info.altKm) : this.selAltFrac(info);
        const c = this.globe.getCoords(info.lat, info.lon, alt);
        this.halo.position.set(c.x, c.y, c.z);
        this.halo.scale.setScalar(k * 2.2);
        if (this.tracking && now - this.lastTrack > 100) {
          const pov = this.globe.pointOfView();
          this.globe.pointOfView({ lat: info.lat, lng: info.lon, altitude: pov.altitude }, 0);
          this.lastTrack = now;
        }
        if (now - this.lastEmit > 500) {
          this.cb.onSelect(info);
          this.lastEmit = now;
        }
      }
    }
  };

  private writeEntities(layer: "aircraft" | "ships", recs: EntityRec[], k: number, now: number) {
    const mesh = this.mesh[layer];
    const pos = this.pos[layer];
    const n = Math.min(recs.length, CAP[layer]);
    this.sc.set(k, k, k);
    for (let i = 0; i < n; i++) {
      const { e, q } = recs[i];
      const dt = e.type === "ship" || e.meta?.snapshotFetchedAt !== undefined ? 0 : Math.max(0, Math.min(MAX_DEAD_RECKON_S, (now - e.ts) / 1000));
      const p = advance(e.lat, e.lon, e.heading, e.speed, dt);
      const c = this.globe.getCoords(p.lat, p.lon, layer === "aircraft" ? aircraftAltFrac(e.alt) : 0.002);
      this.v3.set(c.x, c.y, c.z);
      this.m4.compose(this.v3, q, this.sc);
      mesh.setMatrixAt(i, this.m4);
      if (layer === "aircraft") {
        const squawk = String(e.meta?.squawk ?? "");
        if (["7500", "7600", "7700"].includes(squawk)) {
          const pulse = 0.72 + 0.28 * (0.5 + 0.5 * Math.sin(now / 170));
          this.pulseInstanceColor.copy(this.emergencyColor).multiplyScalar(pulse);
          mesh.setColorAt(i, this.pulseInstanceColor);
          this.emergencyIndices.add(i);
        } else if (this.emergencyIndices.delete(i)) {
          mesh.setColorAt(i, this.normalInstanceColor);
        }
      }
      pos[i * 3] = c.x;
      pos[i * 3 + 1] = c.y;
      pos[i * 3 + 2] = c.z;
    }
    mesh.count = n;
    this.count[layer] = n;
    mesh.instanceMatrix.needsUpdate = true;
    if (layer === "aircraft" && mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  }

  private writeSats(k: number) {
    const mesh = this.mesh.satellites;
    const pos = this.pos.satellites;
    const n = Math.min(this.satLive.length, CAP.satellites);
    this.sc.set(k, k, k);
    for (let i = 0; i < n; i++) {
      const s = this.satLive[i];
      const c = this.globe.getCoords(s.lat, s.lon, satelliteAltFrac(s.heightKm));
      this.v3.set(c.x, c.y, c.z);
      this.m4.compose(this.v3, this.qId, this.sc);
      mesh.setMatrixAt(i, this.m4);
      pos[i * 3] = c.x;
      pos[i * 3 + 1] = c.y;
      pos[i * 3 + 2] = c.z;
    }
    mesh.count = n;
    this.count.satellites = n;
    mesh.instanceMatrix.needsUpdate = true;
  }

  private propagateSats(now: number) {
    const date = new Date(now);
    const live: SatRec[] = [];
    for (const s of this.sats) {
      const p = propagateOrbiter(s.o, date);
      if (!p) {
        s.ok = false;
        continue;
      }
      s.lat = p.lat;
      s.lon = p.lon;
      s.heightKm = p.heightKm;
      s.speedKmh = p.speedKmh;
      s.ok = true;
      live.push(s);
    }
    const changed = live.length !== this.satLive.length;
    this.satLive = live;
    if (changed) {
      this.cb.onStats({
        aircraft: this.aircraft.length,
        ships: this.ships.length,
        satellites: live.length,
      });
    }
  }

  // ---------- helpers ----------

  private dirQuat(lat: number, lon: number, heading: number): THREE.Quaternion {
    const q = new THREE.Quaternion();
    const p0 = this.globe.getCoords(lat, lon, 0);
    const h = heading * DEG;
    const p1 = this.globe.getCoords(
      lat + 0.05 * Math.cos(h),
      lon + (0.05 * Math.sin(h)) / Math.max(0.05, Math.cos(lat * DEG)),
      0,
    );
    const d = new THREE.Vector3(p1.x - p0.x, p1.y - p0.y, p1.z - p0.z);
    if (d.lengthSq() > 1e-12) q.setFromUnitVectors(this.yAxis, d.normalize());
    return q;
  }

  private selAltFrac(info: Selected): number {
    return this.selectedLayer === "aircraft" ? aircraftAltFrac(info.altKm * 1000) : 0.002;
  }

  private describeSelected(): Selected | null {
    if (!this.selectedId || !this.selectedLayer) return null;
    const now = this.sampleTime ?? Date.now();

    if (this.selectedLayer === "satellites") {
      const s = this.satIndex.get(this.selectedId);
      if (!s || !s.ok) return null;
      return {
        id: s.o.id,
        layer: "satellites",
        name: s.o.name,
        lat: s.lat,
        lon: s.lon,
        altKm: s.heightKm,
        speedKmh: s.speedKmh,
        heading: null,
        extra: { Group: s.o.group, "NORAD ID": s.o.id.slice(4), Source: s.o.source + " · propagated",
          "Period": (2 * Math.PI / s.o.satrec.no).toFixed(1) + " min",
          "Element epoch": new Date((s.o.satrec.jdsatepoch - 2440587.5) * 86400000).toISOString() },
      };
    }

    const rec = this.index.get(this.selectedId)?.rec ?? this.lastKnown;
    if (!rec) return null;
    const e = rec.e;
    const expiresAt = typeof e.meta?.snapshotExpiresAt === "number" ? e.meta.snapshotExpiresAt :
      e.type === "ship" && typeof e.meta?.expiresAt === "number" ? e.meta.expiresAt : e.ts + LOST_AFTER_MS;
    if (expiresAt < now) return null;
    const dt = e.type === "ship" || e.meta?.snapshotFetchedAt !== undefined ? 0 : Math.max(0, Math.min(MAX_DEAD_RECKON_S, (now - e.ts) / 1000));
    const p = advance(e.lat, e.lon, e.heading, e.speed, dt);
    const extra: Record<string, string> = {};
    if (e.type === "aircraft") {
      if (e.meta?.country) extra.Origin = String(e.meta.country);
      if (e.meta?.icao24) extra.ICAO24 = String(e.meta.icao24).toUpperCase();
      if (typeof e.meta?.verticalRate === "number") {
        extra["Vertical rate"] = `${Math.round(e.meta.verticalRate * 196.85)} ft/min`;
      }
      if (e.meta?.squawk) extra.Squawk = String(e.meta.squawk);
    } else if (e.meta?.mmsi) {
      extra.MMSI = String(e.meta.mmsi);
    }
    if (e.meta?.source) extra.Source = String(e.meta.source);
    if (e.meta?.aisSource) extra["AIS reception"] = String(e.meta.aisSource);
    extra.Position = fmtCoord(p.lat, p.lon);
    if (this.sampleTime !== undefined) extra["Sample time"] = new Date(e.ts).toISOString();
    else if (typeof e.meta?.snapshotFetchedAt === "number") {
      extra["Snapshot fetched"] = new Date(e.meta.snapshotFetchedAt).toISOString();
      if (e.meta.timestampBasis === "provider report") extra["Last reported"] = new Date(e.ts).toISOString();
    }
    else if (e.type === "ship") extra["Last reported"] = new Date(e.ts).toISOString();
    else extra["Last report"] = `${Math.max(0, Math.round((now - e.ts) / 1000))}s ago`;
    return {
      id: e.id,
      layer: this.selectedLayer,
      name: e.name,
      lat: p.lat,
      lon: p.lon,
      altKm: e.alt / 1000,
      speedKmh: e.speed * 3.6,
      heading: e.heading,
      extra,
    };
  }

  private updateOrbitPath() {
    if (this.selectedLayer !== "satellites" || !this.selectedId) {
      this.orbitPath = [];
      this.groundPath = [];
      this.renderPaths();
      return;
    }
    const s = this.satIndex.get(this.selectedId);
    if (!s) {
      this.orbitPath = [];
      this.groundPath = [];
      this.renderPaths();
      return;
    }
    const noRadPerMin = s.o.satrec.no; // mean motion, rad/min
    const periodMin = noRadPerMin > 0 ? (2 * Math.PI) / noRadPerMin : 95;
    const steps = 90;
    const start = Date.now();
    const pts: [number, number, number][] = [];
    for (let i = 0; i <= steps; i++) {
      const p = propagateOrbiter(s.o, new Date(start + (i / steps) * periodMin * 60_000));
      if (p) pts.push([p.lat, p.lon, satelliteAltFrac(p.heightKm)]);
    }
    this.orbitPath = pts;
    this.groundPath = pts.map(([lat, lon]) => [lat, lon, 0.002]);
    this.renderPaths();
  }

  private renderPaths() {
    const paths = [this.orbitPath, this.roadPath, this.groundPath, this.trailPath].filter((p) => p.length > 1);
    // globe.gl expects each path to expose its coordinate array through pathPoints.
    // The route/orbit arrays are [latitude, longitude, altitudeFraction].
    this.globe
      .pathsData(paths)
      .pathPoints((path: object) => path as [number, number, number][])
      .pathPointLat((pt: object) => (pt as [number, number, number])[0])
      .pathPointLng((pt: object) => (pt as [number, number, number])[1])
      .pathPointAlt((pt: object) => (pt as [number, number, number])[2])
      .pathColor((path: object) => path === this.trailPath ? "#f4df9d" : path === this.groundPath ? "#ff6b9d" : "rgba(79,209,197,0.95)")
      .pathStroke(0.7);
  }

  private pick(clientX: number, clientY: number): SearchHit | null {
    const canvas = this.globe.renderer().domElement;
    const rect = canvas.getBoundingClientRect();
    const cx = clientX - rect.left;
    const cy = clientY - rect.top;
    const camera = this.globe.camera();
    const cam = camera.position;
    const R = this.globe.getGlobeRadius();
    const horizon = R * R;
    let best: SearchHit | null = null;
    let bestD = 24; // px; enlarged hit target for small moving markers

    const scan = (layer: LayerId, nameOf: (i: number) => { id: string; name: string }) => {
      if (!this.mesh[layer].visible) return;
      const pos = this.pos[layer];
      const n = this.count[layer];
      for (let i = 0; i < n; i++) {
        const x = pos[i * 3];
        const y = pos[i * 3 + 1];
        const z = pos[i * 3 + 2];
        if (x * cam.x + y * cam.y + z * cam.z < horizon) continue; // far side of the globe
        this.v3.set(x, y, z).project(camera);
        const d = Math.hypot((this.v3.x * 0.5 + 0.5) * rect.width - cx, (-this.v3.y * 0.5 + 0.5) * rect.height - cy);
        if (d < bestD) {
          bestD = d;
          const meta = nameOf(i);
          best = { id: meta.id, layer, name: meta.name };
        }
      }
    };

    scan("aircraft", (i) => ({ id: this.aircraft[i].e.id, name: this.aircraft[i].e.name }));
    scan("ships", (i) => ({ id: this.ships[i].e.id, name: this.ships[i].e.name }));
    scan("satellites", (i) => ({ id: this.satLive[i].o.id, name: this.satLive[i].o.name }));
    return best;
  }
}
