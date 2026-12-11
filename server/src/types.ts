export type EntityType = "aircraft" | "ship";

/** Normalized schema shared by every live data source. */
export interface Entity {
  id: string;
  type: EntityType;
  name: string;
  lat: number;
  lon: number;
  /** meters above sea level (0 for ships) */
  alt: number;
  /** degrees clockwise from north */
  heading: number;
  /** meters per second */
  speed: number;
  /** unix ms of the last position report */
  ts: number;
  meta?: Record<string, string | number | null>;
}

export type ServerMessage =
  | { kind: "snapshot"; entities: Entity[]; at: number }
  | { kind: "status"; sources: Record<string, SourceStatus> };

export interface SourceStatus {
  ok: boolean;
  count: number;
  lastUpdate: number | null;
  note?: string;
}
