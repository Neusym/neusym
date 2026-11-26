-- Invoices ledger DDL (mutating db/migrations/* is classified as no_undo)
CREATE TABLE IF NOT EXISTS invoices (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id),
  issued_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open'
);
