BEGIN;
CREATE TABLE IF NOT EXISTS track_positions (
  entity_id text NOT NULL,
  entity_type text NOT NULL CHECK (entity_type IN ('aircraft', 'ship')),
  ts bigint NOT NULL,
  lat double precision NOT NULL CHECK (lat BETWEEN -90 AND 90),
  lon double precision NOT NULL CHECK (lon BETWEEN -180 AND 180),
  source text NOT NULL,
  PRIMARY KEY (entity_id, ts)
);
CREATE INDEX IF NOT EXISTS track_positions_retention ON track_positions (ts);
CREATE TABLE IF NOT EXISTS intelligence_alerts (
  id text PRIMARY KEY,
  ts bigint NOT NULL,
  payload jsonb NOT NULL
);
CREATE INDEX IF NOT EXISTS intelligence_alerts_retention ON intelligence_alerts (ts);
COMMIT;
