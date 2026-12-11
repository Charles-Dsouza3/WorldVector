BEGIN;
CREATE TABLE IF NOT EXISTS intelligence_events (
  id text NOT NULL,
  ts bigint NOT NULL,
  layer text NOT NULL CHECK (layer IN ('weather', 'wildfires', 'earthquakes', 'storms', 'disasters')),
  payload jsonb NOT NULL,
  PRIMARY KEY (id, ts)
);
CREATE INDEX IF NOT EXISTS intelligence_events_ts ON intelligence_events (ts DESC);
CREATE INDEX IF NOT EXISTS intelligence_events_layer_ts ON intelligence_events (layer, ts DESC);
COMMIT;
