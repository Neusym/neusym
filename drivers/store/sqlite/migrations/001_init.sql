-- @neusym/driver-store-sqlite schema (connection PRAGMAs are set in code; see connection-pragmas.json)

CREATE TABLE IF NOT EXISTS documents (
  tenant_id   TEXT    NOT NULL,
  collection  TEXT    NOT NULL,
  id          TEXT    NOT NULL,
  version     INTEGER NOT NULL,
  data_json   TEXT    NOT NULL,
  updated_at  TEXT    NOT NULL,
  PRIMARY KEY (tenant_id, collection, id)
);

CREATE TABLE IF NOT EXISTS doc_indexes (
  tenant_id   TEXT    NOT NULL,
  collection  TEXT    NOT NULL,
  index_name  TEXT    NOT NULL,
  index_key   TEXT    NOT NULL,
  doc_id      TEXT    NOT NULL,
  PRIMARY KEY (tenant_id, collection, index_name, index_key, doc_id)
);

CREATE INDEX IF NOT EXISTS idx_doc_indexes_doc ON doc_indexes (tenant_id, collection, doc_id);

-- Tenant-scoped fencing epochs (prevents cross-tenant scope collision; v5-04)
CREATE TABLE IF NOT EXISTS fences (
  tenant_id   TEXT    NOT NULL,
  scope       TEXT    NOT NULL,
  epoch       INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, scope)
);

-- Strict append-only event log (written in the same transaction as documents)
CREATE TABLE IF NOT EXISTS events (
  seq          INTEGER PRIMARY KEY AUTOINCREMENT,
  id           TEXT    NOT NULL UNIQUE,
  type         TEXT    NOT NULL,
  source       TEXT    NOT NULL,
  tenant_id    TEXT    NOT NULL,
  trace_id     TEXT    NOT NULL,
  payload_json TEXT    NOT NULL,
  occurred_at  TEXT    NOT NULL
);

-- One cursor row per subscriber (zero lost-update races across consumers)
CREATE TABLE IF NOT EXISTS event_cursors (
  tenant_id    TEXT    NOT NULL,
  consumer_id  TEXT    NOT NULL,
  last_seq     INTEGER NOT NULL DEFAULT 0,
  updated_at   TEXT    NOT NULL,
  PRIMARY KEY (tenant_id, consumer_id)
);

CREATE TABLE IF NOT EXISTS dedupe_keys (
  tenant_id   TEXT    NOT NULL,
  dedupe_key  TEXT    NOT NULL,
  commit_seq  INTEGER NOT NULL,
  expires_at  TEXT    NOT NULL,
  PRIMARY KEY (tenant_id, dedupe_key)
);

CREATE TABLE IF NOT EXISTS meta (
  key         TEXT    PRIMARY KEY,
  value       TEXT    NOT NULL
);

INSERT OR IGNORE INTO meta (key, value) VALUES ('recovery_mode', 'normal');
INSERT OR IGNORE INTO meta (key, value) VALUES ('schema_version', '1');
-- Store-wide commit counter (CommitResult.commitSeq), incremented inside every commit transaction
INSERT OR IGNORE INTO meta (key, value) VALUES ('commit_seq', '0');
