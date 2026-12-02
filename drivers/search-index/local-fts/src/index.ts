import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import {
  SEARCH_INDEX_CONTRACT,
  buildWeightedTermFrequencies,
  computeBm25Score,
  isDocumentVisibleToScope,
  normalizeSearchIndexDocument,
  tokenizeSearchIndexText,
  type SearchIndexCountFilter,
  type SearchIndexDocument,
  type SearchIndexDriver,
  type SearchIndexHit,
  type SearchIndexQuery,
} from '@neusym/contract-search-index';
import type { DriverDefinition, DriverManifest } from '@neusym/sdk';
import driverJson from '../driver.json' with { type: 'json' };

export const LOCAL_FTS_SEARCH_INDEX_MANIFEST: DriverManifest = driverJson as DriverManifest;

export interface LocalFtsSearchIndexOptions {
  readonly path: string;
}

const DEFAULT_SEARCH_LIMIT = 20;

const CONNECTION_PRAGMAS = [
  'PRAGMA busy_timeout = 5000',
  'PRAGMA journal_mode = WAL',
  'PRAGMA synchronous = FULL',
  'PRAGMA foreign_keys = ON',
] as const;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS index_docs (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  kind TEXT NOT NULL,
  source_id TEXT,
  title TEXT,
  text_body TEXT NOT NULL,
  doc_len INTEGER NOT NULL,
  allowed_scopes_json TEXT,
  required_scope_sets_json TEXT,
  allowed_actors_json TEXT,
  metadata_json TEXT,
  updated_at TEXT,
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS idx_index_docs_tenant_source
  ON index_docs (tenant_id, source_id);
CREATE TABLE IF NOT EXISTS index_terms (
  tenant_id TEXT NOT NULL,
  term TEXT NOT NULL,
  doc_id TEXT NOT NULL,
  tf REAL NOT NULL,
  PRIMARY KEY (tenant_id, term, doc_id),
  FOREIGN KEY (tenant_id, doc_id) REFERENCES index_docs (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_index_terms_lookup
  ON index_terms (tenant_id, term);
-- A document's terms: replaced on every upsert, and removed by the cascade when it is deleted.
CREATE INDEX IF NOT EXISTS idx_index_terms_doc
  ON index_terms (tenant_id, doc_id);
`;

interface DocRow {
  tenant_id: string;
  id: string;
  kind: string;
  source_id: string | null;
  title: string | null;
  text_body: string;
  doc_len: number;
  allowed_scopes_json: string | null;
  required_scope_sets_json: string | null;
  allowed_actors_json: string | null;
  metadata_json: string | null;
  updated_at: string | null;
}

function docOfRow(row: DocRow): SearchIndexDocument {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    kind: row.kind,
    ...(row.source_id !== null ? { sourceId: row.source_id } : {}),
    ...(row.title !== null ? { title: row.title } : {}),
    text: row.text_body,
    ...(row.allowed_scopes_json !== null
      ? { allowedScopes: JSON.parse(row.allowed_scopes_json) as string[] }
      : {}),
    ...(row.required_scope_sets_json !== null
      ? { requiredScopeSets: JSON.parse(row.required_scope_sets_json) as string[][] }
      : {}),
    ...(row.allowed_actors_json !== null
      ? { allowedActors: JSON.parse(row.allowed_actors_json) as string[] }
      : {}),
    ...(row.metadata_json !== null
      ? { metadata: JSON.parse(row.metadata_json) as Record<string, unknown> }
      : {}),
    ...(row.updated_at !== null ? { updatedAt: row.updated_at } : {}),
  };
}

function placeholders(count: number): string {
  return new Array(count).fill('?').join(', ');
}

/**
 * Durable local full-text index driver backed by `node:sqlite` (`WAL` + `synchronous = FULL`)
 * with tokenized inverted index tables (`index_docs` + `index_terms`) and BM25 scoring.
 */
export class SqliteLocalFtsSearchIndexDriver implements SearchIndexDriver {
  private readonly db: DatabaseSync;
  private closed = false;

  constructor(options: LocalFtsSearchIndexOptions) {
    if (options.path !== ':memory:') {
      mkdirSync(dirname(options.path), { recursive: true });
    }
    this.db = new DatabaseSync(options.path);
    for (const pragma of CONNECTION_PRAGMAS) {
      this.db.exec(`${pragma};`);
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.exec(SCHEMA_SQL);
      this.db.exec('COMMIT');
    } catch (err) {
      this.safeRollback();
      throw err;
    }
  }

  private safeRollback(): void {
    try {
      this.db.exec('ROLLBACK');
    } catch {
      // Preserve original error when SQLite already rolled back.
    }
  }

  async upsert(docs: readonly SearchIndexDocument[]): Promise<number> {
    if (docs.length === 0) return 0;
    const normalized = docs.map(normalizeSearchIndexDocument);

    const upsertDocStmt = this.db.prepare(
      `INSERT INTO index_docs (
         tenant_id, id, kind, source_id, title, text_body, doc_len,
         allowed_scopes_json, required_scope_sets_json, allowed_actors_json, metadata_json, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (tenant_id, id) DO UPDATE SET
         kind = excluded.kind,
         source_id = excluded.source_id,
         title = excluded.title,
         text_body = excluded.text_body,
         doc_len = excluded.doc_len,
         allowed_scopes_json = excluded.allowed_scopes_json,
         required_scope_sets_json = excluded.required_scope_sets_json,
         allowed_actors_json = excluded.allowed_actors_json,
         metadata_json = excluded.metadata_json,
         updated_at = excluded.updated_at`
    );
    const deleteTermsStmt = this.db.prepare(`DELETE FROM index_terms WHERE tenant_id = ? AND doc_id = ?`);
    const insertTermStmt = this.db.prepare(
      `INSERT INTO index_terms (tenant_id, term, doc_id, tf) VALUES (?, ?, ?, ?)`
    );

    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const doc of normalized) {
        const { termFreqs, docLength } = buildWeightedTermFrequencies(doc.title, doc.text);
        upsertDocStmt.run(
          doc.tenantId,
          doc.id,
          doc.kind,
          doc.sourceId ?? null,
          doc.title ?? null,
          doc.text,
          docLength,
          doc.allowedScopes ? JSON.stringify(doc.allowedScopes) : null,
          doc.requiredScopeSets ? JSON.stringify(doc.requiredScopeSets) : null,
          doc.allowedActors ? JSON.stringify(doc.allowedActors) : null,
          doc.metadata ? JSON.stringify(doc.metadata) : null,
          doc.updatedAt ?? null
        );
        deleteTermsStmt.run(doc.tenantId, doc.id);
        for (const [term, tf] of termFreqs.entries()) {
          insertTermStmt.run(doc.tenantId, term, doc.id, tf);
        }
      }
      this.db.exec('COMMIT');
      return normalized.length;
    } catch (err) {
      this.safeRollback();
      throw err;
    }
  }

  async delete(tenantId: string, ids: readonly string[]): Promise<number> {
    if (ids.length === 0) return 0;
    const stmt = this.db.prepare(`DELETE FROM index_docs WHERE tenant_id = ? AND id = ?`);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      let removed = 0;
      for (const id of ids) {
        const res = stmt.run(tenantId, id);
        removed += Number(res.changes);
      }
      this.db.exec('COMMIT');
      return removed;
    } catch (err) {
      this.safeRollback();
      throw err;
    }
  }

  async deleteBySource(tenantId: string, sourceId: string): Promise<number> {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const res = this.db
        .prepare(`DELETE FROM index_docs WHERE tenant_id = ? AND source_id = ?`)
        .run(tenantId, sourceId);
      this.db.exec('COMMIT');
      return Number(res.changes);
    } catch (err) {
      this.safeRollback();
      throw err;
    }
  }

  async get(tenantId: string, id: string): Promise<SearchIndexDocument | undefined> {
    const row = this.db
      .prepare(`SELECT * FROM index_docs WHERE tenant_id = ? AND id = ?`)
      .get(tenantId, id) as DocRow | undefined;
    return row ? docOfRow(row) : undefined;
  }

  async search(query: SearchIndexQuery): Promise<readonly SearchIndexHit[]> {
    if (query.scope?.revoked === true) return [];
    const limit = query.limit ?? DEFAULT_SEARCH_LIMIT;
    if (limit <= 0) return [];
    const queryTerms = [...new Set(tokenizeSearchIndexText(query.query))];
    if (queryTerms.length === 0) return [];
    if (query.kinds && query.kinds.length === 0) return [];
    if (query.sourceIds && query.sourceIds.length === 0) return [];

    // Its reads see one snapshot: another process's upsert landing between them could otherwise
    // hand back a document's new contents and access lists under the visibility decided from its
    // old ones.
    this.db.exec('BEGIN DEFERRED');
    try {
      const hits = this.searchIn(query, limit, queryTerms);
      this.db.exec('COMMIT');
      return hits;
    } catch (err) {
      this.safeRollback();
      throw err;
    }
  }

  private searchIn(query: SearchIndexQuery, limit: number, queryTerms: readonly string[]): readonly SearchIndexHit[] {
    // review #41: corpus statistics (document count, average length, document frequency) cover
    // only the documents this caller may see, so a returned score never reflects, and so leaks,
    // the terms of hidden ones. Visibility is decided per document, as for the hits.
    const visibilityRows = this.db
      .prepare(
        `SELECT id, doc_len, allowed_scopes_json, required_scope_sets_json, allowed_actors_json
         FROM index_docs WHERE tenant_id = ?`
      )
      .all(query.tenantId) as unknown as Pick<
        DocRow,
        'id' | 'doc_len' | 'allowed_scopes_json' | 'required_scope_sets_json' | 'allowed_actors_json'
      >[];
    const visibleIds = new Set<string>();
    let totalLength = 0;
    for (const row of visibilityRows) {
      const doc = {
        ...(row.allowed_scopes_json ? { allowedScopes: JSON.parse(row.allowed_scopes_json) as string[] } : {}),
        ...(row.required_scope_sets_json
          ? { requiredScopeSets: JSON.parse(row.required_scope_sets_json) as string[][] }
          : {}),
        ...(row.allowed_actors_json ? { allowedActors: JSON.parse(row.allowed_actors_json) as string[] } : {}),
      };
      if (!isDocumentVisibleToScope(doc, query.scope)) continue;
      visibleIds.add(row.id);
      totalLength += Number(row.doc_len);
    }
    const docCount = visibleIds.size;
    if (docCount === 0) return [];
    const avgDocLength = totalLength / docCount || 1;

    const termPh = placeholders(queryTerms.length);

    const whereParts: string[] = [
      'd.tenant_id = ?',
      `EXISTS (SELECT 1 FROM index_terms t WHERE t.tenant_id = d.tenant_id AND t.doc_id = d.id AND t.term IN (${termPh}))`,
    ];
    const params: SQLInputValue[] = [query.tenantId, ...queryTerms];

    if (query.kinds && query.kinds.length > 0) {
      whereParts.push(`d.kind IN (${placeholders(query.kinds.length)})`);
      params.push(...query.kinds);
    }
    if (query.sourceIds && query.sourceIds.length > 0) {
      whereParts.push(`d.source_id IN (${placeholders(query.sourceIds.length)})`);
      params.push(...query.sourceIds);
    }

    const candidateRows = this.db
      .prepare(`SELECT d.* FROM index_docs d WHERE ${whereParts.join(' AND ')}`)
      .all(...params) as unknown as DocRow[];
    if (candidateRows.length === 0) return [];

    const tfRows = this.db
      .prepare(
        `SELECT doc_id, term, tf
         FROM index_terms
         WHERE tenant_id = ? AND term IN (${termPh})`
      )
      .all(query.tenantId, ...queryTerms) as { doc_id: string; term: string; tf: number }[];
    const tfByDoc = new Map<string, Map<string, number>>();
    const termDocFreqs = new Map<string, number>();
    for (const r of tfRows) {
      if (!visibleIds.has(r.doc_id)) continue;
      termDocFreqs.set(r.term, (termDocFreqs.get(r.term) ?? 0) + 1);
      let docMap = tfByDoc.get(r.doc_id);
      if (!docMap) {
        docMap = new Map();
        tfByDoc.set(r.doc_id, docMap);
      }
      docMap.set(r.term, Number(r.tf));
    }

    const hits: SearchIndexHit[] = [];
    for (const row of candidateRows) {
      if (!visibleIds.has(row.id)) continue;
      const doc = docOfRow(row);
      const docTermFreqs = tfByDoc.get(doc.id);
      if (!docTermFreqs) continue;

      const score = computeBm25Score({
        queryTerms,
        docTermFreqs,
        docLength: Number(row.doc_len),
        docCount,
        avgDocLength,
        termDocFreqs,
      });
      if (score > 0) {
        hits.push({ ...doc, score });
      }
    }

    hits.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return hits.slice(0, limit);
  }

  async count(tenantId: string, filter?: SearchIndexCountFilter): Promise<number> {
    if (filter?.kinds && filter.kinds.length === 0) return 0;
    const where: string[] = ['tenant_id = ?'];
    const params: SQLInputValue[] = [tenantId];

    if (filter?.kinds && filter.kinds.length > 0) {
      where.push(`kind IN (${placeholders(filter.kinds.length)})`);
      params.push(...filter.kinds);
    }
    if (filter?.sourceId !== undefined) {
      where.push('source_id = ?');
      params.push(filter.sourceId);
    }

    const row = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM index_docs WHERE ${where.join(' AND ')}`)
      .get(...params) as { cnt: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  async flush(): Promise<void> {
    if (this.closed) return;
    this.db.exec('PRAGMA wal_checkpoint(PASSIVE)');
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}

export function createLocalFtsSearchIndexDriver(options: LocalFtsSearchIndexOptions): SqliteLocalFtsSearchIndexDriver {
  return new SqliteLocalFtsSearchIndexDriver(options);
}

export const localFtsSearchIndexDriver: DriverDefinition<SqliteLocalFtsSearchIndexDriver> = {
  manifest: LOCAL_FTS_SEARCH_INDEX_MANIFEST,
  contract: SEARCH_INDEX_CONTRACT,
  create(_env, config) {
    return new SqliteLocalFtsSearchIndexDriver({ path: config.path as string });
  },
};

export default localFtsSearchIndexDriver;
