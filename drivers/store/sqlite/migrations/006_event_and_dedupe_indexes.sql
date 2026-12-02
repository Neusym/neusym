-- @neusym/driver-store-sqlite schema version 6: indexes for reads by event type, prunes by time and
-- dedupe-key expiry. Applied once, in order, by the driver (meta.schema_version).

-- readEvents of a tenant narrowed to an event type in seq order (a bus consumer's check for its next
-- event, timelines by type)
CREATE INDEX IF NOT EXISTS events_by_type ON events (tenant_id, type, seq);

-- pruneEvents: a tenant's events older than a time
CREATE INDEX IF NOT EXISTS events_by_time ON events (tenant_id, occurred_at);

-- A commit with a dedupe key clears the tenant's expired keys. expires_at holds integer milliseconds
-- as text, and the commit compares CAST(expires_at AS INTEGER): indexing that same expression finds
-- the expired keys without reading every live one.
CREATE INDEX IF NOT EXISTS dedupe_keys_by_expiry ON dedupe_keys (tenant_id, CAST(expires_at AS INTEGER));

UPDATE meta SET value = '6' WHERE key = 'schema_version';
