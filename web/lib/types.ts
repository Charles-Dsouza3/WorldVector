import type { EventLayer, GeoEvent } from "./intelligence";

export type LayerId = "aircraft" | "ships" | "satellites";

/** Mirrors the server's normalized Entity schema. */
export interface Entity {
  id: string;
  type: "aircraft" | "ship";
  name: string;
  lat: number;
  lon: number;
  alt: number; // meters
  heading: number; // degrees clockwise from north
  speed: number; // m/s
  ts: number; // unix ms of last report
  meta?: Record<string, string | number | null>;
}

export interface SourceStatus {
  ok: boolean;
  count: number;
  lastUpdate: number | null;
  note?: string;
}

export type ServerMessage =
  | { kind: "snapshot"; entities: Entity[]; events?: GeoEvent[]; at: number }
  | { kind: "status"; sources: Record<string, SourceStatus> };

export interface Tle {
  name: string;
  line1: string;
  line2: string;
  group: string;
  source?: "CelesTrak" | "AMSAT";
}

/** What the scene knows about anything it can draw / select. */
export interface Selected {
  id: string;
  layer: LayerId;
  name: string;
  lat: number;
  lon: number;
  altKm: number;
  speedKmh: number;
  heading: number | null;
  extra: Record<string, string>;
}

export type Action =
  | { type: "fly_to"; lat: number; lon: number; altitude: number; label: string }
  | { type: "set_layer"; layer: LayerId | EventLayer; visible: boolean }
  | { type: "select"; id: string; label: string }
  | { type: "clear_selection" };

export interface CommandResult {
  reply: string;
  actions: Action[];
  engine: "llm" | "rules";
}
