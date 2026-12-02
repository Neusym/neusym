import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { buildStoreContractCases } from '@neusym/contract-store';
import { createSqliteStore } from '../src/index.js';

/** The package root, from `dist/test`. */
const PKG_ROOT = fileURLToPath(new URL('../..', import.meta.url));

function createClock() {
  let ms = 1_767_225_600_000;
  return {
    nowMs: () => ms,
    nowIso: () => new Date(ms).toISOString(),
    advance: (d: number) => {
      ms += d;
    },
  };
}

function createIds() {
  let n = 0;
  return { next: (p = 'id') => `${p}_${++n}` };
}

describe('@neusym/driver-store-sqlite (contract suite + durability PRAGMAs)', () => {
  const cases = buildStoreContractCases(() => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-sqlite-'));
    const clock = createClock();
    const ids = createIds();
    const store = createSqliteStore({ path: join(dir, 'state.db'), clock, ids });
    return {
      store,
      clock,
      ids,
      cleanup: () => rmSync(dir, { recursive: true, force: true }),
    };
  });

  for (const c of cases) {
    it(c.name, () => c.run());
  }

  it('enforces WAL + synchronous=FULL + foreign_keys=ON and persists state across reopen', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-sqlite-dur-'));
    const dbPath = join(dir, 'durable.db');
    try {
      const clock = createClock();
      const ids = createIds();
      const s1 = createSqliteStore({ path: dbPath, clock, ids });
      const jm = s1.inspectPragma('journal_mode') as { journal_mode: string };
      const sync = s1.inspectPragma('synchronous') as { synchronous: number };
      const fk = s1.inspectPragma('foreign_keys') as { foreign_keys: number };
      assert.equal(jm.journal_mode.toLowerCase(), 'wal');
      assert.equal(sync.synchronous, 2); // FULL
      assert.equal(fk.foreign_keys, 1);

      s1.registerCollections([{ name: 'runs', indexes: [{ name: 'by_task', fields: ['taskId'] }] }]);
      const before = await s1.commit({
        tenantId: 't1',
        writes: [{ kind: 'put', collection: 'runs', id: 'run-1', data: { taskId: 't-1', step: 2 } }],
      });
      await s1.close();

      // Reopen in fresh instance simulating process restart
      const s2 = createSqliteStore({ path: dbPath, clock, ids });
      s2.registerCollections([{ name: 'runs', indexes: [{ name: 'by_task', fields: ['taskId'] }] }]);
      const loaded = await s2.get('t1', 'runs', 'run-1');
      assert.equal(loaded?.version, 1);
      assert.deepEqual(loaded?.data, { taskId: 't-1', step: 2 });

      // commitSeq is persisted: it keeps increasing after a restart instead of starting over
      const after = await s2.commit({
        tenantId: 't1',
        writes: [{ kind: 'put', collection: 'runs', id: 'run-2', data: { taskId: 't-1', step: 3 } }],
      });
      assert.ok(after.commitSeq > before.commitSeq, `commitSeq ${after.commitSeq} must exceed ${before.commitSeq}`);
      await s2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('review #29: reopening with changed or added indexes re-indexes existing documents (no misses, no stale keys)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-sqlite-reindex-'));
    const dbPath = join(dir, 'reindex.db');
    try {
      const clock = createClock();
      const ids = createIds();
      const s1 = createSqliteStore({ path: dbPath, clock, ids });
      s1.registerCollections([{ name: 'claims', indexes: [{ name: 'by_owner', fields: ['owner'] }] }]);
      await s1.commit({
        tenantId: 't1',
        writes: [{ kind: 'put', collection: 'claims', id: 'c-1', data: { owner: 'alice', status: 'open', team: 'eng' } }],
      });
      await s1.close();

      // A new kit version redefines by_owner (now keyed by team) and adds by_status.
      const changed = [
        {
          name: 'claims',
          indexes: [
            { name: 'by_owner', fields: ['team'] },
            { name: 'by_status', fields: ['status'] },
          ],
        },
      ];
      const s2 = createSqliteStore({ path: dbPath, clock, ids });
      s2.registerCollections(changed);
      const ids2 = async (index: string, value: string) =>
        (await s2.query('t1', 'claims', { index, values: [value] })).map((d) => d.id);
      assert.deepEqual(await ids2('by_status', 'open'), ['c-1'], 'new index misses the old row');
      assert.deepEqual(await ids2('by_owner', 'eng'), ['c-1'], 'redefined index misses the old row');
      assert.deepEqual(await ids2('by_owner', 'alice'), [], 'obsolete key still returns the row');
      await s2.close();

      // An unchanged definition does not rebuild again, and the entries stay right.
      const s3 = createSqliteStore({ path: dbPath, clock, ids });
      s3.registerCollections(changed);
      assert.deepEqual(
        (await s3.query('t1', 'claims', { index: 'by_status', values: ['open'] })).map((d) => d.id),
        ['c-1']
      );
      await s3.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('sets busy_timeout before the WAL switch, so opening a new database waits out another connection switching it', async () => {
    const { pragmas } = JSON.parse(readFileSync(join(PKG_ROOT, 'connection-pragmas.json'), 'utf8')) as { pragmas: string[] };
    assert.match(pragmas[0] ?? '', /^PRAGMA busy_timeout\s*=\s*\d+$/i, 'busy_timeout must be the first connection PRAGMA');

    const dir = mkdtempSync(join(tmpdir(), 'neusym-sqlite-busy-'));
    const dbPath = join(dir, 'fresh.db');
    // Another connection, on another thread, holds an exclusive lock on a database not yet in WAL mode
    // for a moment, as a second process opening the same new database does while it switches it to WAL
    const holder = new Worker(
      `const { DatabaseSync } = require('node:sqlite');
       const { parentPort, workerData } = require('node:worker_threads');
       const db = new DatabaseSync(workerData);
       db.exec('CREATE TABLE held (x); BEGIN EXCLUSIVE; INSERT INTO held VALUES (1);');
       parentPort.postMessage('locked');
       Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
       db.exec('COMMIT');
       db.close();`,
      { eval: true, workerData: dbPath }
    );
    const exited = once(holder, 'exit');
    try {
      await once(holder, 'message');
      const store = createSqliteStore({ path: dbPath, clock: createClock(), ids: createIds() });
      assert.equal((store.inspectPragma('journal_mode') as { journal_mode: string }).journal_mode.toLowerCase(), 'wal');
      await store.close();
    } finally {
      await exited;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('upgrades a schema v2 database in place: old events and cursors keep working, new events carry actor, cause and depth', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-sqlite-v2-'));
    const dbPath = join(dir, 'old.db');
    try {
      // A database as schema v2 left it, with one event and one consumer's cursor
      const old = new DatabaseSync(dbPath);
      old.exec(readFileSync(join(PKG_ROOT, 'migrations', '001_init.sql'), 'utf8'));
      old.exec(readFileSync(join(PKG_ROOT, 'migrations', '002_event_run_context.sql'), 'utf8'));
      old.exec(
        `INSERT INTO events (id, type, source, tenant_id, trace_id, run_id, payload_json, occurred_at)
         VALUES ('evt-old', 'a.happened', 'p1', 't1', 'tr-1', 'run-1', '{}', '2026-01-01T00:00:00.000Z')`
      );
      old.exec(`INSERT INTO event_cursors (tenant_id, consumer_id, last_seq, updated_at) VALUES ('t1', 'kit:x', 1, 'now')`);
      old.close();

      const store = createSqliteStore({ path: dbPath, clock: createClock(), ids: createIds() });
      store.registerCollections([{ name: 'items', indexes: [] }]);
      const [kept] = await store.readEvents({ tenantId: 't1', runId: 'run-1' });
      assert.equal(kept?.id, 'evt-old');
      assert.deepStrictEqual([kept?.actorId, kept?.causationId, kept?.depth], [undefined, undefined, undefined]);
      // The existing consumer keeps its place even if it now asks to start at the head
      assert.equal(await store.registerConsumer('kit:x', 'latest'), 0);
      assert.equal(await store.getCursor('t1', 'kit:x'), 1);

      const res = await store.commit({
        tenantId: 't1',
        events: [{ type: 'b.happened', source: 'p2', traceId: 'tr-1', actorId: 'u1', causationId: 'evt-old', depth: 1, payload: {} }],
      });
      assert.deepStrictEqual([res.events[0]!.actorId, res.events[0]!.causationId, res.events[0]!.depth], ['u1', 'evt-old', 1]);
      assert.equal((await store.readEvents({ tenantId: 't1', causationId: 'evt-old' })).length, 1);
      // Schema v4: events carry a session and a capture level, and read back by session
      await store.commit({
        tenantId: 't1',
        events: [{ type: 'c.happened', source: 'p2', traceId: 'tr-2', sessionId: 'ses-1', capture: 'metadata', payload: {} }],
      });
      const bySession = await store.readEvents({ tenantId: 't1', sessionId: 'ses-1' });
      assert.deepStrictEqual(bySession.map((e) => [e.type, e.sessionId, e.capture]), [['c.happened', 'ses-1', 'metadata']]);
      assert.equal(kept?.sessionId, undefined);
      // Schema v5: a document deleted in an upgraded database keeps its version for its successor.
      await store.commit({ tenantId: 't1', writes: [{ kind: 'put', collection: 'items', id: 'z', data: { status: 'open' }, expectedVersion: 0 }] });
      await store.commit({ tenantId: 't1', writes: [{ kind: 'delete', collection: 'items', id: 'z', expectedVersion: 1 }] });
      await store.commit({ tenantId: 't1', writes: [{ kind: 'put', collection: 'items', id: 'z', data: { status: 'open' }, expectedVersion: 0 }] });
      assert.equal((await store.get('t1', 'items', 'z'))?.version, 2);
      await store.close();

      const check = new DatabaseSync(dbPath);
      const version = check.prepare(`SELECT value FROM meta WHERE key = 'schema_version'`).get() as { value: string };
      check.close();
      assert.equal(version.value, '6');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('registerConsumer reads the head and registers in one write transaction: no event lands in between', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-sqlite-reg-'));
    const dbPath = join(dir, 'state.db');
    try {
      const store = createSqliteStore({ path: dbPath, clock: createClock(), ids: createIds() });
      await store.commit({ tenantId: 't1', events: [{ type: 'a', source: 'p', traceId: 'tr', payload: {} }] });
      // Another process tries to append an event right after the store read the head.
      const other = new DatabaseSync(dbPath);
      let appended: boolean | undefined;
      const internals = store as unknown as { currentEventHead(): number };
      const readHead = internals.currentEventHead.bind(store);
      internals.currentEventHead = () => {
        const head = readHead();
        try {
          other.exec(
            `INSERT INTO events (id, type, source, tenant_id, trace_id, payload_json, occurred_at)
             VALUES ('evt-between', 'a', 'p', 't1', 'tr', '{}', '2026-01-01T00:00:00.000Z')`
          );
          appended = true;
        } catch (err) {
          assert.match(String(err), /locked|busy/i);
          appended = false;
        }
        return head;
      };
      try {
        const start = await store.registerConsumer('kit:late', 'latest');
        assert.equal(appended, false, 'the append waited for the registration');
        assert.equal(start, 1);
      } finally {
        other.close();
        await store.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('schema v6: a type read, a prune and the expired dedupe keys are found by index, not by reading the tenant', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-sqlite-v6-'));
    const dbPath = join(dir, 'state.db');
    try {
      const clock = createClock();
      const store = createSqliteStore({ path: dbPath, clock, ids: createIds() });
      await store.commit({ tenantId: 't1', dedupeKey: { key: 'k1', ttlMs: 1_000 }, events: [{ type: 'a', source: 'p', traceId: 'tr', payload: {} }] });
      clock.advance(2_000);
      // The expired key is cleared by the next commit with a dedupe key, and the key applies again.
      const again = await store.commit({ tenantId: 't1', dedupeKey: { key: 'k1', ttlMs: 1_000 }, events: [{ type: 'b', source: 'p', traceId: 'tr', payload: {} }] });
      assert.equal(again.deduplicated, false);
      assert.deepEqual((await store.readEvents({ tenantId: 't1', types: ['b'] })).map((e) => e.type), ['b']);
      await store.close();

      const db = new DatabaseSync(dbPath);
      try {
        const plan = (sql: string): string =>
          (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map((r) => r.detail).join(' | ');
        assert.match(plan(`DELETE FROM dedupe_keys WHERE tenant_id = 't1' AND CAST(expires_at AS INTEGER) <= 5`), /USING INDEX dedupe_keys_by_expiry/);
        assert.match(plan(`SELECT seq FROM events WHERE seq > 0 AND tenant_id = 't1' AND type IN ('b') ORDER BY seq LIMIT 1`), /USING (COVERING )?INDEX events_by_type/);
        assert.match(plan(`DELETE FROM events WHERE tenant_id = 't1' AND occurred_at < 'x'`), /USING (COVERING )?INDEX events_by_time/);
      } finally {
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
