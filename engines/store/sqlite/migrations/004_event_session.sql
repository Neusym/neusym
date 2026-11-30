-- @neusym/engine-store-sqlite schema version 4: sessions and capture on every event.
-- The kernel stamps the session the committing work belongs to (when sessions are on) and its
-- capture level when below 'content', so a session's activity can be read back from start to end
-- and listeners keep no more than the work that caused an event allowed. Applied once, in order,
-- by the engine (meta.schema_version).

ALTER TABLE events ADD COLUMN session_id TEXT;
ALTER TABLE events ADD COLUMN capture    TEXT;

CREATE INDEX IF NOT EXISTS events_by_session ON events (tenant_id, session_id, seq);

UPDATE meta SET value = '4' WHERE key = 'schema_version';
