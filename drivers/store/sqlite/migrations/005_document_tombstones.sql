-- @neusym/driver-store-sqlite schema version 5: document tombstones (review #32).
-- A deleted document's last version is kept here, so the document created again under the same id
-- continues after it instead of starting at 1 again, and a write that read the document before it
-- was deleted fails its compare-and-swap. Applied once, in order, by the driver (meta.schema_version).

CREATE TABLE IF NOT EXISTS document_tombstones (
  tenant_id  TEXT    NOT NULL,
  collection TEXT    NOT NULL,
  id         TEXT    NOT NULL,
  version    INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, collection, id)
);

UPDATE meta SET value = '5' WHERE key = 'schema_version';
