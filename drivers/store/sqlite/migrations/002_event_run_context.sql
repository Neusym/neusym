-- @neusym/driver-store-sqlite schema version 2: run context on every event.
-- The kernel stamps run, task, span and mode from the context that committed the event, so the
-- event log can be read back per run. Applied once, in order, by the driver (meta.schema_version).

ALTER TABLE events ADD COLUMN run_id  TEXT;
ALTER TABLE events ADD COLUMN task_id TEXT;
ALTER TABLE events ADD COLUMN span_id TEXT;
ALTER TABLE events ADD COLUMN mode    TEXT;

CREATE INDEX IF NOT EXISTS events_by_run ON events (tenant_id, run_id, seq);

UPDATE meta SET value = '2' WHERE key = 'schema_version';
