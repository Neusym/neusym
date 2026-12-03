import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import {
  STORE_CONTRACT,
  StoreError,
  type AdvanceCursorOptions,
  type CollectionSpec,
  type CommitRequest,
  type CommitResult,
  type ConsumerStartAt,
  type DeliveryFailureInput,
  type DeliveryFailureRecord,
  type EventTenantScan,
  type FenceCheck,
  type ListDeliveryFailuresOptions,
  type PruneEventsOptions,
  type PruneEventsResult,
  type QueryByIndex,
  type ReadEventsOptions,
  type RecordDeliveryFailureOptions,
  type RecoveryMode,
  type StoreCapability,
  type StoredDoc,
  type StoredEvent,
  type StoreDriver,
} from '@neusym/contract-store';
import { isCaptureLevel } from '@neusym/sdk';
import type {
  Clock,
  DriverDefinition,
  DriverManifest,
  EventRunContext,
  ExecutionMode,
  IdGenerator,
} from '@neusym/sdk';
import driverJson from '../driver.json' with { type: 'json' };

export const SQLITE_STORE_MANIFEST: DriverManifest = driverJson as DriverManifest;

export interface SqliteStoreOptions {
  /** File path for durable SQLite database, or `:memory:` for ephemeral testing. */
  path: string;
  clock: Clock;
  ids: IdGenerator;
}

interface ConnectionPragmasFile {
  pragmas: string[];
}

const PKG_ROOT = fileURLToPath(new URL('../..', import.meta.url));

/** Migrations after `001_init.sql`, each applied once when `meta.schema_version` is below its version. */
const VERSIONED_MIGRATIONS: readonly { version: number; file: string }[] = [
  { version: 2, file: '002_event_run_context.sql' },
  { version: 3, file: '003_event_backbone.sql' },
  { version: 4, file: '004_event_session.sql' },
  { version: 5, file: '005_document_tombstones.sql' },
  { version: 6, file: '006_event_and_dedupe_indexes.sql' },
];

const EVENT_COLUMNS =
  'seq, id, type, source, tenant_id, trace_id, run_id, task_id, span_id, mode, actor_id, causation_id, depth, session_id, capture, payload_json, occurred_at';

interface EventRow {
  seq: number;
  id: string;
  type: string;
  source: string;
  tenant_id: string;
  trace_id: string;
  run_id: string | null;
  task_id: string | null;
  span_id: string | null;
  mode: string | null;
  actor_id: string | null;
  causation_id: string | null;
  depth: number | null;
  session_id: string | null;
  capture: string | null;
  payload_json: string;
  occurred_at: string;
}

interface FailureRow {
  tenant_id: string;
  consumer_id: string;
  seq: number;
  event_id: string;
  event_type: string;
  attempts: number;
  last_error: string;
  status: string;
  first_failed_at: string;
  last_failed_at: string;
}

function failureOf(row: FailureRow): DeliveryFailureRecord {
  return {
    tenantId: row.tenant_id,
    consumerId: row.consumer_id,
    seq: row.seq,
    eventId: row.event_id,
    eventType: row.event_type,
    message: row.last_error,
    attempts: row.attempts,
    status: row.status === 'dead_lettered' ? 'dead_lettered' : 'retrying',
    firstFailedAt: row.first_failed_at,
    lastFailedAt: row.last_failed_at,
  };
}

function readFieldPath(data: Record<string, unknown>, fieldPath: string): unknown {
  const segments = fieldPath.split('.');
  let cur: unknown = data;
  for (const seg of segments) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur;
}

const EXECUTION_MODES: ReadonlySet<string> = new Set<ExecutionMode>(['live', 'shadow', 'simulation']);

/** An event's run context with only the fields that are set (rows written before v2/v3/v4 have none). */
function runContextOf(row: {
  run_id?: string | null;
  task_id?: string | null;
  span_id?: string | null;
  mode?: string | null;
  actor_id?: string | null;
  causation_id?: string | null;
  depth?: number | null;
  session_id?: string | null;
  capture?: string | null;
}): EventRunContext {
  return {
    ...(row.run_id ? { runId: row.run_id } : {}),
    ...(row.task_id ? { taskId: row.task_id } : {}),
    ...(row.span_id ? { spanId: row.span_id } : {}),
    ...(row.mode && EXECUTION_MODES.has(row.mode) ? { mode: row.mode as ExecutionMode } : {}),
    ...(row.actor_id ? { actorId: row.actor_id } : {}),
    ...(row.causation_id ? { causationId: row.causation_id } : {}),
    ...(row.depth !== null && row.depth !== undefined ? { depth: Number(row.depth) } : {}),
    ...(row.session_id ? { sessionId: row.session_id } : {}),
    ...(isCaptureLevel(row.capture) ? { capture: row.capture } : {}),
  };
}

function eventOf(row: EventRow): StoredEvent {
  return {
    seq: Number(row.seq),
    id: row.id,
    type: row.type,
    source: row.source,
    tenantId: row.tenant_id,
    traceId: row.trace_id,
    ...runContextOf(row),
    payload: JSON.parse(row.payload_json),
    occurredAt: row.occurred_at,
  };
}

function encodeIndexKey(values: readonly unknown[]): string {
  return JSON.stringify(values.map((v) => (v === undefined ? null : v)));
}

/**
 * Durable SQLite store built on Node's built-in `node:sqlite`.
 * Enforces every connection PRAGMA in `connection-pragmas.json` (`busy_timeout = 5000` first, so the
 * rest wait for another connection's lock, then `WAL`, `synchronous = FULL`, `foreign_keys = ON`) on
 * every opened connection.
 */
export class SqliteStore implements StoreDriver {
  readonly capabilities: readonly StoreCapability[] = [
    ...(SQLITE_STORE_MANIFEST.capabilities as readonly StoreCapability[]),
  ];

  private readonly db: DatabaseSync;
  private readonly collections = new Map<string, CollectionSpec>();

  constructor(private readonly options: SqliteStoreOptions) {
    if (options.path !== ':memory:') {
      mkdirSync(dirname(options.path), { recursive: true });
    }
    this.db = new DatabaseSync(options.path);

    // Execute mandatory connection PRAGMAs in code on every open connection
    const pragmasFile = JSON.parse(
      readFileSync(join(PKG_ROOT, 'connection-pragmas.json'), 'utf8')
    ) as ConnectionPragmasFile;
    for (const pragma of pragmasFile.pragmas) {
      this.db.exec(`${pragma};`);
    }

    // Apply idempotent DDL migration (contains zero PRAGMAs) inside IMMEDIATE transaction so
    // concurrent first-open processes serialize cleanly.
    const migrationSql = readFileSync(join(PKG_ROOT, 'migrations', '001_init.sql'), 'utf8');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.exec(migrationSql);
      this.db.exec('COMMIT');
    } catch (err) {
      this.safeRollback();
      throw err;
    }
    this.applyVersionedMigrations();
  }

  /** Rolls back only when a transaction is still active so an auto-rollback never masks the real error. */
  private safeRollback(): void {
    try {
      this.db.exec('ROLLBACK');
    } catch {
      // Already rolled back by SQLite; preserve the original error.
    }
  }

  /**
   * Applies each later migration once, in order, inside an IMMEDIATE transaction that re-reads
   * `meta.schema_version`, so two processes opening one database never apply a migration twice.
   */
  private applyVersionedMigrations(): void {
    for (const migration of VERSIONED_MIGRATIONS) {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const row = this.db.prepare(`SELECT value FROM meta WHERE key = 'schema_version'`).get() as
          | { value: string }
          | undefined;
        if (Number(row?.value ?? '1') < migration.version) {
          this.db.exec(readFileSync(join(PKG_ROOT, 'migrations', migration.file), 'utf8'));
        }
        this.db.exec('COMMIT');
      } catch (err) {
        this.safeRollback();
        throw err;
      }
    }
  }

  /** Exposed for durability/PRAGMA verification tests. */
  inspectPragma(name: string): unknown {
    return this.db.prepare(`PRAGMA ${name}`).get();
  }

  registerCollections(specs: readonly CollectionSpec[]): void {
    for (const spec of specs) {
      this.collections.set(spec.name, spec);
      this.reindexIfChanged(spec);
    }
  }

  /**
   * Index entries are written when a document is put, so a collection whose index definitions
   * changed since its documents were written (an index added, or its fields changed) would miss old
   * documents and still return them under obsolete keys (review #29). Each collection's definitions
   * are fingerprinted in `meta`; on a mismatch (or none yet) its entries are rebuilt from the
   * documents in one IMMEDIATE transaction that re-reads the fingerprint, so concurrent openers
   * rebuild once.
   */
  private reindexIfChanged(spec: CollectionSpec): void {
    const metaKey = `collection_indexes:${spec.name}`;
    const fingerprint = JSON.stringify(
      [...spec.indexes]
        .map((i) => [i.name, [...i.fields]] as const)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    );
    const readFingerprint = (): string | undefined =>
      (this.db.prepare(`SELECT value FROM meta WHERE key = ?`).get(metaKey) as { value: string } | undefined)?.value;
    if (readFingerprint() === fingerprint) return;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (readFingerprint() !== fingerprint) {
        this.db.prepare(`DELETE FROM doc_indexes WHERE collection = ?`).run(spec.name);
        const insertIdx = this.db.prepare(
          `INSERT OR REPLACE INTO doc_indexes (tenant_id, collection, index_name, index_key, doc_id)
           VALUES (?, ?, ?, ?, ?)`
        );
        const docs = this.db
          .prepare(`SELECT tenant_id, id, data_json FROM documents WHERE collection = ?`)
          .all(spec.name) as Array<{ tenant_id: string; id: string; data_json: string }>;
        for (const doc of docs) {
          const data = JSON.parse(doc.data_json) as Record<string, unknown>;
          for (const idx of spec.indexes) {
            const key = encodeIndexKey(idx.fields.map((f) => readFieldPath(data, f)));
            insertIdx.run(doc.tenant_id, spec.name, idx.name, key, doc.id);
          }
        }
        this.db
          .prepare(
            `INSERT INTO meta (key, value) VALUES (?, ?)
             ON CONFLICT (key) DO UPDATE SET value = excluded.value`
          )
          .run(metaKey, fingerprint);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.safeRollback();
      throw err;
    }
  }

  async get<T = Record<string, unknown>>(
    tenantId: string,
    collection: string,
    id: string
  ): Promise<StoredDoc<T> | undefined> {
    this.assertTenant(tenantId);
    this.assertCollection(collection);

    const row = this.db
      .prepare(
        `SELECT tenant_id, collection, id, version, data_json, updated_at
         FROM documents
         WHERE tenant_id = ? AND collection = ? AND id = ?`
      )
      .get(tenantId, collection, id) as
      | {
          tenant_id: string;
          collection: string;
          id: string;
          version: number;
          data_json: string;
          updated_at: string;
        }
      | undefined;

    if (!row) return undefined;
    return {
      tenantId: row.tenant_id,
      collection: row.collection,
      id: row.id,
      version: row.version,
      data: JSON.parse(row.data_json) as T,
      updatedAt: row.updated_at,
    };
  }

  async query<T = Record<string, unknown>>(
    tenantId: string,
    collection: string,
    filter: QueryByIndex
  ): Promise<readonly StoredDoc<T>[]> {
    this.assertTenant(tenantId);
    const colSpec = this.assertCollection(collection);
    const idxSpec = colSpec.indexes.find((i) => i.name === filter.index);
    if (!idxSpec) {
      throw new StoreError(
        'INDEX_NOT_DECLARED',
        `Index "${filter.index}" is not declared on collection "${collection}".`
      );
    }
    if (filter.values.length !== idxSpec.fields.length) {
      throw new Error(
        `Index "${filter.index}" on "${collection}" expects ${idxSpec.fields.length} value(s), got ${filter.values.length}.`
      );
    }
    if (filter.limit !== undefined && (!Number.isInteger(filter.limit) || filter.limit < 0)) {
      throw new Error(`Query limit must be a non-negative integer, got ${filter.limit}.`);
    }
    const order = filter.order ?? 'asc';
    if (order !== 'asc' && order !== 'desc') {
      throw new Error(`Query order must be "asc" or "desc", got ${String(order)}.`);
    }
    if (filter.afterId !== undefined && typeof filter.afterId !== 'string') {
      throw new Error('Query afterId must be a string.');
    }

    const indexKey = encodeIndexKey(filter.values);
    const hasAfter = filter.afterId !== undefined;
    const hasLimit = filter.limit !== undefined;
    let sql: string;
    const params: Array<string | number> = [tenantId, collection, filter.index, indexKey];
    if (order === 'desc') {
      if (hasAfter) {
        params.push(filter.afterId!);
        sql = hasLimit
          ? `SELECT d.tenant_id, d.collection, d.id, d.version, d.data_json, d.updated_at
             FROM doc_indexes idx
             JOIN documents d
               ON d.tenant_id = idx.tenant_id AND d.collection = idx.collection AND d.id = idx.doc_id
             WHERE idx.tenant_id = ? AND idx.collection = ? AND idx.index_name = ? AND idx.index_key = ?
               AND idx.doc_id < ?
             ORDER BY idx.doc_id DESC
             LIMIT ?`
          : `SELECT d.tenant_id, d.collection, d.id, d.version, d.data_json, d.updated_at
             FROM doc_indexes idx
             JOIN documents d
               ON d.tenant_id = idx.tenant_id AND d.collection = idx.collection AND d.id = idx.doc_id
             WHERE idx.tenant_id = ? AND idx.collection = ? AND idx.index_name = ? AND idx.index_key = ?
               AND idx.doc_id < ?
             ORDER BY idx.doc_id DESC`;
      } else {
        sql = hasLimit
          ? `SELECT d.tenant_id, d.collection, d.id, d.version, d.data_json, d.updated_at
             FROM doc_indexes idx
             JOIN documents d
               ON d.tenant_id = idx.tenant_id AND d.collection = idx.collection AND d.id = idx.doc_id
             WHERE idx.tenant_id = ? AND idx.collection = ? AND idx.index_name = ? AND idx.index_key = ?
             ORDER BY idx.doc_id DESC
             LIMIT ?`
          : `SELECT d.tenant_id, d.collection, d.id, d.version, d.data_json, d.updated_at
             FROM doc_indexes idx
             JOIN documents d
               ON d.tenant_id = idx.tenant_id AND d.collection = idx.collection AND d.id = idx.doc_id
             WHERE idx.tenant_id = ? AND idx.collection = ? AND idx.index_name = ? AND idx.index_key = ?
             ORDER BY idx.doc_id DESC`;
      }
    } else if (hasAfter) {
      params.push(filter.afterId!);
      sql = hasLimit
        ? `SELECT d.tenant_id, d.collection, d.id, d.version, d.data_json, d.updated_at
           FROM doc_indexes idx
           JOIN documents d
             ON d.tenant_id = idx.tenant_id AND d.collection = idx.collection AND d.id = idx.doc_id
           WHERE idx.tenant_id = ? AND idx.collection = ? AND idx.index_name = ? AND idx.index_key = ?
             AND idx.doc_id > ?
           ORDER BY idx.doc_id ASC
           LIMIT ?`
        : `SELECT d.tenant_id, d.collection, d.id, d.version, d.data_json, d.updated_at
           FROM doc_indexes idx
           JOIN documents d
             ON d.tenant_id = idx.tenant_id AND d.collection = idx.collection AND d.id = idx.doc_id
           WHERE idx.tenant_id = ? AND idx.collection = ? AND idx.index_name = ? AND idx.index_key = ?
             AND idx.doc_id > ?
           ORDER BY idx.doc_id ASC`;
    } else {
      sql = hasLimit
        ? `SELECT d.tenant_id, d.collection, d.id, d.version, d.data_json, d.updated_at
           FROM doc_indexes idx
           JOIN documents d
             ON d.tenant_id = idx.tenant_id AND d.collection = idx.collection AND d.id = idx.doc_id
           WHERE idx.tenant_id = ? AND idx.collection = ? AND idx.index_name = ? AND idx.index_key = ?
           ORDER BY idx.doc_id ASC
           LIMIT ?`
        : `SELECT d.tenant_id, d.collection, d.id, d.version, d.data_json, d.updated_at
           FROM doc_indexes idx
           JOIN documents d
             ON d.tenant_id = idx.tenant_id AND d.collection = idx.collection AND d.id = idx.doc_id
           WHERE idx.tenant_id = ? AND idx.collection = ? AND idx.index_name = ? AND idx.index_key = ?
           ORDER BY idx.doc_id ASC`;
    }
    if (hasLimit) params.push(filter.limit!);

    const stmt = this.db.prepare(sql);
    const rows = stmt.all(...params) as Array<{
      tenant_id: string;
      collection: string;
      id: string;
      version: number;
      data_json: string;
      updated_at: string;
    }>;

    return rows.map((row) => ({
      tenantId: row.tenant_id,
      collection: row.collection,
      id: row.id,
      version: row.version,
      data: JSON.parse(row.data_json) as T,
      updatedAt: row.updated_at,
    }));
  }

  async commit(request: CommitRequest): Promise<CommitResult> {
    this.assertTenant(request.tenantId);

    const nowMs = this.options.clock.nowMs();
    const nowIso = this.options.clock.nowIso();

    this.db.exec('BEGIN IMMEDIATE');
    try {
      // 1. Check recovery mode
      const modeRow = this.db
        .prepare(`SELECT value FROM meta WHERE key = 'recovery_mode'`)
        .get() as { value: string } | undefined;
      if (modeRow?.value === 'restore' && !request.allowDuringRestore) {
        throw new StoreError(
          'RESTORE_MODE_BLOCKED',
          'Store is in recovery mode ("restore"); normal writes are blocked until reconciled.'
        );
      }

      // 2. Check tenant-scoped fencing epoch before dedupeKey
      this.assertFence(request.tenantId, request.fence);

      // 3. Check dedupeKey (and prune expired dedupe keys for this tenant)
      if (request.dedupeKey) {
        // The expression matches dedupe_keys_by_expiry (migration 6), so only expired keys are read.
        this.db
          .prepare(`DELETE FROM dedupe_keys WHERE tenant_id = ? AND CAST(expires_at AS INTEGER) <= ?`)
          .run(request.tenantId, nowMs);
        const existing = this.db
          .prepare(`SELECT commit_seq, expires_at FROM dedupe_keys WHERE tenant_id = ? AND dedupe_key = ?`)
          .get(request.tenantId, request.dedupeKey.key) as
          | { commit_seq: number; expires_at: string }
          | undefined;
        if (existing && Number(existing.expires_at) > nowMs) {
          this.db.exec('COMMIT');
          return {
            ok: true,
            commitSeq: existing.commit_seq,
            deduplicated: true,
            events: [],
          };
        }
      }

      // 4. Apply all writes with CAS & index updates inside the transaction
      const selectVer = this.db.prepare(
        `SELECT version FROM documents WHERE tenant_id = ? AND collection = ? AND id = ?`
      );
      const upsertDoc = this.db.prepare(
        `INSERT INTO documents (tenant_id, collection, id, version, data_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (tenant_id, collection, id) DO UPDATE SET
           version = excluded.version,
           data_json = excluded.data_json,
           updated_at = excluded.updated_at`
      );
      const deleteDoc = this.db.prepare(
        `DELETE FROM documents WHERE tenant_id = ? AND collection = ? AND id = ?`
      );
      // review #32: a deleted document's version is kept, so recreating it never reuses one.
      const selectTombstone = this.db.prepare(
        `SELECT version FROM document_tombstones WHERE tenant_id = ? AND collection = ? AND id = ?`
      );
      const upsertTombstone = this.db.prepare(
        `INSERT INTO document_tombstones (tenant_id, collection, id, version) VALUES (?, ?, ?, ?)
         ON CONFLICT (tenant_id, collection, id) DO UPDATE SET version = excluded.version`
      );
      const deleteIdx = this.db.prepare(
        `DELETE FROM doc_indexes WHERE tenant_id = ? AND collection = ? AND doc_id = ?`
      );
      const insertIdx = this.db.prepare(
        `INSERT OR REPLACE INTO doc_indexes (tenant_id, collection, index_name, index_key, doc_id)
         VALUES (?, ?, ?, ?, ?)`
      );

      for (const op of request.writes ?? []) {
        const colSpec = this.assertCollection(op.collection);
        const cur = selectVer.get(request.tenantId, op.collection, op.id) as { version: number } | undefined;
        const currentVersion = cur?.version ?? 0;

        if (op.expectedVersion !== undefined && op.expectedVersion !== currentVersion) {
          throw new StoreError(
            'CAS_CONFLICT',
            `CAS conflict on ${op.collection}/${op.id}: expected version ${op.expectedVersion}, actual ${currentVersion}.`,
            { collection: op.collection, id: op.id, expectedVersion: op.expectedVersion, actualVersion: currentVersion }
          );
        }

        deleteIdx.run(request.tenantId, op.collection, op.id);

        if (op.kind === 'put') {
          const tombstone =
            cur === undefined
              ? (selectTombstone.get(request.tenantId, op.collection, op.id) as { version: number } | undefined)
              : undefined;
          const nextVersion = (cur?.version ?? tombstone?.version ?? 0) + 1;
          upsertDoc.run(
            request.tenantId,
            op.collection,
            op.id,
            nextVersion,
            JSON.stringify(op.data),
            nowIso
          );
          for (const idx of colSpec.indexes) {
            const key = encodeIndexKey(idx.fields.map((f) => readFieldPath(op.data, f)));
            insertIdx.run(request.tenantId, op.collection, idx.name, key, op.id);
          }
        } else if (cur !== undefined) {
          deleteDoc.run(request.tenantId, op.collection, op.id);
          upsertTombstone.run(request.tenantId, op.collection, op.id, cur.version);
        }
      }

      // 5. Append events strictly append-only in the same transaction
      const insertEvent = this.db.prepare(
        `INSERT INTO events (id, type, source, tenant_id, trace_id, run_id, task_id, span_id, mode, actor_id, causation_id, depth, session_id, capture, payload_json, occurred_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      const appendedEvents: StoredEvent[] = [];
      for (const ev of request.events ?? []) {
        const evId = ev.id ?? this.options.ids.next('evt');
        const payloadJson = JSON.stringify(ev.payload ?? null);
        let info: { lastInsertRowid: number | bigint };
        try {
          info = insertEvent.run(
            evId,
            ev.type,
            ev.source,
            request.tenantId,
            ev.traceId,
            ev.runId ?? null,
            ev.taskId ?? null,
            ev.spanId ?? null,
            ev.mode ?? null,
            ev.actorId ?? null,
            ev.causationId ?? null,
            ev.depth ?? null,
            ev.sessionId ?? null,
            ev.capture ?? null,
            payloadJson,
            nowIso
          );
        } catch (err) {
          if (err instanceof Error && /UNIQUE constraint failed: events\.id/.test(err.message)) {
            throw new StoreError('DUPLICATE_EVENT_ID', `Event id "${evId}" already exists in the event log.`, {
              eventId: evId,
            });
          }
          throw err;
        }
        appendedEvents.push({
          seq: Number(info.lastInsertRowid),
          id: evId,
          type: ev.type,
          source: ev.source,
          tenantId: request.tenantId,
          traceId: ev.traceId,
          ...runContextOf({
            run_id: ev.runId,
            task_id: ev.taskId,
            span_id: ev.spanId,
            mode: ev.mode,
            actor_id: ev.actorId,
            causation_id: ev.causationId,
            depth: ev.depth,
            session_id: ev.sessionId,
            capture: ev.capture,
          }),
          payload: JSON.parse(payloadJson),
          occurredAt: nowIso,
        });
      }

      // Store-wide commit counter, persisted in the same transaction so it survives restarts
      const seqRow = this.db
        .prepare(
          `UPDATE meta SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT)
           WHERE key = 'commit_seq' RETURNING value`
        )
        .get() as { value: string } | undefined;
      if (!seqRow) {
        throw new Error('store-sqlite: meta.commit_seq row is missing (schema not initialised).');
      }
      const commitSeq = Number(seqRow.value);

      if (request.dedupeKey) {
        this.db
          .prepare(
            `INSERT INTO dedupe_keys (tenant_id, dedupe_key, commit_seq, expires_at)
             VALUES (?, ?, ?, ?)
             ON CONFLICT (tenant_id, dedupe_key) DO UPDATE SET
               commit_seq = excluded.commit_seq,
               expires_at = excluded.expires_at`
          )
          .run(request.tenantId, request.dedupeKey.key, commitSeq, String(nowMs + request.dedupeKey.ttlMs));
      }

      this.db.exec('COMMIT');
      return {
        ok: true,
        commitSeq,
        deduplicated: false,
        events: appendedEvents,
      };
    } catch (err) {
      this.safeRollback();
      throw err;
    }
  }

  async acquireFence(tenantId: string, scope: string): Promise<number> {
    this.assertTenant(tenantId);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db
        .prepare(`SELECT epoch FROM fences WHERE tenant_id = ? AND scope = ?`)
        .get(tenantId, scope) as { epoch: number } | undefined;
      const next = (row?.epoch ?? 0) + 1;
      this.db
        .prepare(
          `INSERT INTO fences (tenant_id, scope, epoch)
           VALUES (?, ?, ?)
           ON CONFLICT (tenant_id, scope) DO UPDATE SET epoch = excluded.epoch`
        )
        .run(tenantId, scope, next);
      this.db.exec('COMMIT');
      return next;
    } catch (err) {
      this.safeRollback();
      throw err;
    }
  }

  async getFenceEpoch(tenantId: string, scope: string): Promise<number> {
    this.assertTenant(tenantId);
    const row = this.db
      .prepare(`SELECT epoch FROM fences WHERE tenant_id = ? AND scope = ?`)
      .get(tenantId, scope) as { epoch: number } | undefined;
    return row?.epoch ?? 0;
  }

  async readEvents(options?: ReadEventsOptions): Promise<readonly StoredEvent[]> {
    const order = options?.order ?? 'asc';
    if (order !== 'asc' && order !== 'desc') {
      throw new Error(`readEvents order must be "asc" or "desc", got ${String(order)}.`);
    }
    const params: Array<string | number> = [options?.afterSeq ?? 0];
    const where = ['seq > ?'];
    const equals = (column: string, value: string | undefined): void => {
      if (value === undefined) return;
      where.push(`${column} = ?`);
      params.push(value);
    };
    equals('tenant_id', options?.tenantId);
    equals('run_id', options?.runId);
    equals('task_id', options?.taskId);
    equals('trace_id', options?.traceId);
    equals('causation_id', options?.causationId);
    equals('session_id', options?.sessionId);
    if (options?.types) {
      if (options.types.length === 0) return [];
      where.push(`type IN (${options.types.map(() => '?').join(', ')})`);
      params.push(...options.types);
    }
    const dir = order === 'desc' ? 'DESC' : 'ASC';
    let sql = `SELECT ${EVENT_COLUMNS} FROM events WHERE ${where.join(' AND ')} ORDER BY seq ${dir}`;
    if (options?.limit !== undefined) {
      if (!Number.isInteger(options.limit) || options.limit < 0) {
        throw new Error(`readEvents limit must be a non-negative integer, got ${options.limit}.`);
      }
      sql += ` LIMIT ?`;
      params.push(options.limit);
    }
    const rows = this.db.prepare(sql).all(...params) as unknown as EventRow[];
    return rows.map(eventOf);
  }

  private currentEventHead(): number {
    const row = this.db
      .prepare(
        `SELECT MAX(
           COALESCE((SELECT MAX(seq) FROM events), 0),
           COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'events'), 0)
         ) AS head`
      )
      .get() as { head: number };
    return Number(row.head ?? 0);
  }

  async scanEventTenants(afterSeq: number): Promise<EventTenantScan> {
    // Head first, then the tenants up to it: a commit landing in between is left for the next scan.
    // Includes sqlite_sequence so pruning all events never rewinds the log's head (§7 #16).
    const headSeq = this.currentEventHead();
    const rows = this.db
      .prepare(`SELECT DISTINCT tenant_id FROM events WHERE seq > ? AND seq <= ? ORDER BY tenant_id`)
      .all(afterSeq, headSeq) as Array<{ tenant_id: string }>;
    return { tenantIds: rows.map((r) => r.tenant_id), headSeq };
  }

  async registerConsumer(consumerId: string, startAt: ConsumerStartAt): Promise<number> {
    // One IMMEDIATE transaction: another process cannot append events between the head read and the
    // registration, so a `latest` consumer starts exactly after what was committed before it.
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const headSeq = this.currentEventHead();
      this.db
        .prepare(
          `INSERT INTO event_consumers (consumer_id, start_seq, registered_at)
           VALUES (
             ?,
             CASE WHEN ? = 'latest' AND NOT EXISTS (SELECT 1 FROM event_cursors WHERE consumer_id = ?)
                  THEN ?
                  ELSE 0 END,
             ?
           )
           ON CONFLICT (consumer_id) DO NOTHING`
        )
        .run(consumerId, startAt, consumerId, headSeq, this.options.clock.nowIso());
      const row = this.db
        .prepare(`SELECT start_seq FROM event_consumers WHERE consumer_id = ?`)
        .get(consumerId) as { start_seq: number };
      this.db.exec('COMMIT');
      return Number(row.start_seq);
    } catch (err) {
      this.safeRollback();
      throw err;
    }
  }

  async getCursor(tenantId: string, consumerId: string): Promise<number> {
    this.assertTenant(tenantId);
    const row = this.db
      .prepare(`SELECT last_seq FROM event_cursors WHERE tenant_id = ? AND consumer_id = ?`)
      .get(tenantId, consumerId) as { last_seq: number } | undefined;
    return row?.last_seq ?? 0;
  }

  async advanceCursor(
    tenantId: string,
    consumerId: string,
    lastSeq: number,
    options: AdvanceCursorOptions = {}
  ): Promise<void> {
    this.assertTenant(tenantId);
    // One transaction, so a cursor move costs one sync whether or not failures are cleared with it.
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.assertFence(tenantId, options.fence);
      this.upsertCursor(tenantId, consumerId, lastSeq);
      this.db
        .prepare(
          `DELETE FROM event_delivery_failures
           WHERE tenant_id = ? AND consumer_id = ? AND seq <= ? AND status = 'retrying'`
        )
        .run(tenantId, consumerId, lastSeq);
      this.db.exec('COMMIT');
    } catch (err) {
      this.safeRollback();
      throw err;
    }
  }

  async recordDeliveryFailure(
    failure: DeliveryFailureInput,
    options: RecordDeliveryFailureOptions = {}
  ): Promise<DeliveryFailureRecord> {
    this.assertTenant(failure.tenantId);
    const nowIso = this.options.clock.nowIso();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.assertFence(failure.tenantId, options.fence);
      const counted = this.db
        .prepare(
          `INSERT INTO event_delivery_failures
             (tenant_id, consumer_id, seq, event_id, event_type, attempts, last_error, status, first_failed_at, last_failed_at)
           VALUES (?, ?, ?, ?, ?, 1, ?, 'retrying', ?, ?)
           ON CONFLICT (tenant_id, consumer_id, seq) DO UPDATE SET
             attempts = event_delivery_failures.attempts + 1,
             last_error = excluded.last_error,
             last_failed_at = excluded.last_failed_at
           RETURNING attempts, status`
        )
        .get(
          failure.tenantId,
          failure.consumerId,
          failure.seq,
          failure.eventId,
          failure.eventType,
          failure.message,
          nowIso,
          nowIso
        ) as { attempts: number; status: string };
      const deadLetter =
        counted.status === 'dead_lettered' ||
        (options.deadLetterAfter !== undefined && Number(counted.attempts) >= options.deadLetterAfter);
      if (deadLetter) {
        this.db
          .prepare(
            `UPDATE event_delivery_failures SET status = 'dead_lettered'
             WHERE tenant_id = ? AND consumer_id = ? AND seq = ?`
          )
          .run(failure.tenantId, failure.consumerId, failure.seq);
        this.upsertCursor(failure.tenantId, failure.consumerId, failure.seq);
      }
      const row = this.db
        .prepare(
          `SELECT * FROM event_delivery_failures WHERE tenant_id = ? AND consumer_id = ? AND seq = ?`
        )
        .get(failure.tenantId, failure.consumerId, failure.seq) as unknown as FailureRow;
      this.db.exec('COMMIT');
      return failureOf(row);
    } catch (err) {
      this.safeRollback();
      throw err;
    }
  }

  async listDeliveryFailures(options: ListDeliveryFailuresOptions = {}): Promise<readonly DeliveryFailureRecord[]> {
    const where: string[] = [];
    const params: string[] = [];
    if (options.tenantId !== undefined) {
      where.push('tenant_id = ?');
      params.push(options.tenantId);
    }
    if (options.consumerId !== undefined) {
      where.push('consumer_id = ?');
      params.push(options.consumerId);
    }
    if (options.status !== undefined) {
      where.push('status = ?');
      params.push(options.status);
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM event_delivery_failures${where.length ? ` WHERE ${where.join(' AND ')}` : ''}
         ORDER BY tenant_id, consumer_id, seq`
      )
      .all(...params) as unknown as FailureRow[];
    return rows.map(failureOf);
  }

  async resolveDeliveryFailure(tenantId: string, consumerId: string, seq: number): Promise<void> {
    this.assertTenant(tenantId);
    this.db
      .prepare(`DELETE FROM event_delivery_failures WHERE tenant_id = ? AND consumer_id = ? AND seq = ?`)
      .run(tenantId, consumerId, seq);
  }

  async pruneEvents(tenantId: string, options: PruneEventsOptions): Promise<PruneEventsResult> {
    this.assertTenant(tenantId);
    if (!options.beforeIso || typeof options.beforeIso !== 'string') {
      throw new Error('pruneEvents requires a non-empty beforeIso timestamp.');
    }
    if (options.beforeSeq !== undefined && (!Number.isInteger(options.beforeSeq) || options.beforeSeq < 0)) {
      throw new Error(`pruneEvents beforeSeq must be a non-negative integer, got ${options.beforeSeq}.`);
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const consumerRow = this.db
        .prepare(
          `SELECT MIN(MAX(COALESCE(ec.last_seq, 0), c.start_seq)) AS min_pos, COUNT(*) AS cnt
           FROM event_consumers c
           LEFT JOIN event_cursors ec ON ec.tenant_id = ? AND ec.consumer_id = c.consumer_id`
        )
        .get(tenantId) as { min_pos: number | null; cnt: number };
      let upToSeq: number | undefined = options.beforeSeq;
      if (Number(consumerRow.cnt) > 0 && consumerRow.min_pos !== null) {
        const minPos = Number(consumerRow.min_pos);
        upToSeq = upToSeq === undefined ? minPos : Math.min(upToSeq, minPos);
      }

      const params: Array<string | number> = [tenantId, options.beforeIso];
      let seqClause = '';
      if (upToSeq !== undefined) {
        seqClause = ' AND seq <= ?';
        params.push(upToSeq);
      }
      params.push(tenantId);

      const del = this.db
        .prepare(
          `DELETE FROM events
           WHERE tenant_id = ?
             AND occurred_at < ?${seqClause}
             AND seq NOT IN (SELECT seq FROM event_delivery_failures WHERE tenant_id = ?)`
        )
        .run(...params);
      const keptRow = this.db
        .prepare(`SELECT COUNT(*) AS cnt FROM events WHERE tenant_id = ?`)
        .get(tenantId) as { cnt: number };
      this.db.exec('COMMIT');
      return {
        tenantId,
        removed: Number(del.changes),
        kept: Number(keptRow.cnt),
        ...(upToSeq !== undefined ? { upToSeq } : {}),
      };
    } catch (err) {
      this.safeRollback();
      throw err;
    }
  }

  private upsertCursor(tenantId: string, consumerId: string, lastSeq: number): void {
    this.db
      .prepare(
        `INSERT INTO event_cursors (tenant_id, consumer_id, last_seq, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (tenant_id, consumer_id) DO UPDATE SET
           last_seq = MAX(event_cursors.last_seq, excluded.last_seq),
           updated_at = excluded.updated_at`
      )
      .run(tenantId, consumerId, lastSeq, this.options.clock.nowIso());
  }

  async getRecoveryMode(): Promise<RecoveryMode> {
    const row = this.db
      .prepare(`SELECT value FROM meta WHERE key = 'recovery_mode'`)
      .get() as { value: string } | undefined;
    return row?.value === 'restore' ? 'restore' : 'normal';
  }

  async setRecoveryMode(mode: RecoveryMode): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO meta (key, value) VALUES ('recovery_mode', ?)
         ON CONFLICT (key) DO UPDATE SET value = excluded.value`
      )
      .run(mode);
  }

  async close(): Promise<void> {
    this.db.close();
  }

  private assertTenant(tenantId: string): void {
    if (!tenantId || tenantId.trim().length === 0) {
      throw new StoreError('TENANT_REQUIRED', 'A non-empty tenantId is required.');
    }
  }

  /** Inside a transaction: `FENCE_STALE` unless the tenant's fence is still at the given epoch. */
  private assertFence(tenantId: string, fence: FenceCheck | undefined): void {
    if (!fence) return;
    const row = this.db
      .prepare(`SELECT epoch FROM fences WHERE tenant_id = ? AND scope = ?`)
      .get(tenantId, fence.scope) as { epoch: number } | undefined;
    const currentEpoch = row?.epoch ?? 0;
    if (fence.epoch !== currentEpoch) {
      throw new StoreError(
        'FENCE_STALE',
        `Stale fence epoch for scope "${fence.scope}": expected ${currentEpoch}, got ${fence.epoch}.`,
        { scope: fence.scope, expectedEpoch: currentEpoch, providedEpoch: fence.epoch }
      );
    }
  }

  private assertCollection(collection: string): CollectionSpec {
    const spec = this.collections.get(collection);
    if (!spec) {
      throw new StoreError(
        'COLLECTION_NOT_DECLARED',
        `Collection "${collection}" has not been registered with the store.`
      );
    }
    return spec;
  }
}

export function createSqliteStore(options: SqliteStoreOptions): SqliteStore {
  return new SqliteStore(options);
}

export const sqliteStoreDriver: DriverDefinition<SqliteStore> = {
  manifest: SQLITE_STORE_MANIFEST,
  contract: STORE_CONTRACT,
  create(env, config) {
    return new SqliteStore({
      path: config.path as string,
      clock: env.clock,
      ids: env.ids,
    });
  },
};

export default sqliteStoreDriver;
