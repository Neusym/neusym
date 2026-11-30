-- @neusym/driver-store-sqlite schema version 3: the event log as the platform's backbone.
-- Every event names the actor it was committed for, the event that caused it and its depth in the
-- chain (stamped by the kernel). Bus consumers are registered once with their start position, and
-- failed deliveries are counted (retrying) or set aside (dead-lettered). Applied once, in order, by
-- the driver (meta.schema_version).

ALTER TABLE events ADD COLUMN actor_id     TEXT;
ALTER TABLE events ADD COLUMN causation_id TEXT;
ALTER TABLE events ADD COLUMN depth        INTEGER;

-- Cursor polling (tenant, seq > cursor) and the timeline reads by trace, task and cause
CREATE INDEX IF NOT EXISTS events_by_tenant    ON events (tenant_id, seq);
CREATE INDEX IF NOT EXISTS events_by_trace     ON events (tenant_id, trace_id, seq);
CREATE INDEX IF NOT EXISTS events_by_task      ON events (tenant_id, task_id, seq);
CREATE INDEX IF NOT EXISTS events_by_causation ON events (tenant_id, causation_id, seq);

-- One row per bus consumer, store-wide: the seq it starts after (0, or the head when it was installed)
CREATE TABLE IF NOT EXISTS event_consumers (
  consumer_id   TEXT    PRIMARY KEY,
  start_seq     INTEGER NOT NULL,
  registered_at TEXT    NOT NULL
);

-- Failed deliveries: 'retrying' rows are cleared when the consumer's cursor passes them;
-- 'dead_lettered' rows stay as the record of events a consumer gave up on
CREATE TABLE IF NOT EXISTS event_delivery_failures (
  tenant_id       TEXT    NOT NULL,
  consumer_id     TEXT    NOT NULL,
  seq             INTEGER NOT NULL,
  event_id        TEXT    NOT NULL,
  event_type      TEXT    NOT NULL,
  attempts        INTEGER NOT NULL,
  last_error      TEXT    NOT NULL,
  status          TEXT    NOT NULL,
  first_failed_at TEXT    NOT NULL,
  last_failed_at  TEXT    NOT NULL,
  PRIMARY KEY (tenant_id, consumer_id, seq)
);

UPDATE meta SET value = '3' WHERE key = 'schema_version';
