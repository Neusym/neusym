import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { buildQueueContractCases } from '@neusym/contract-queue';
import type { StoreSlot } from '@neusym/contract-store';
import { createMemoryStore } from '@neusym/driver-store-memory';
import { createSqliteStore } from '@neusym/driver-store-sqlite';
import { QUEUE_OPEN_COLLECTION, QUEUE_STORE_TENANT, createSqliteQueue, type SqliteQueue } from '../src/index.js';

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
  return { next: (p = 'id') => `${p}_${String(++n).padStart(4, '0')}` };
}

/** The store, with every document read waiting for `beforeRead()` first (to interleave two drivers). */
function withReadHook(store: StoreSlot, beforeRead: () => Promise<void>): StoreSlot {
  return new Proxy(store, {
    get(target, prop) {
      const value: unknown = Reflect.get(target, prop, target);
      if (typeof value !== 'function') return value;
      const method = value as (...args: unknown[]) => unknown;
      if (prop !== 'get' && prop !== 'query') return method.bind(target);
      return async (...args: unknown[]) => {
        await beforeRead();
        return method.apply(target, args);
      };
    },
  });
}

/** The store, with every document read and every commit waiting for `beforeCall()` first. */
function withCallHook(store: StoreSlot, beforeCall: () => Promise<void>): StoreSlot {
  return new Proxy(store, {
    get(target, prop) {
      const value: unknown = Reflect.get(target, prop, target);
      if (typeof value !== 'function') return value;
      const method = value as (...args: unknown[]) => unknown;
      if (prop !== 'get' && prop !== 'query' && prop !== 'commit') return method.bind(target);
      return async (...args: unknown[]) => {
        await beforeCall();
        return method.apply(target, args);
      };
    },
  });
}

interface SharedStorage {
  /** A queue over the shared storage (another process); `hook` runs before each of its store calls. */
  open(hook?: () => Promise<void>): SqliteQueue;
  /** The key's document in `__queue_open`, if there is one. */
  slot(tenantId: string, queue: string, key: string): Promise<{ jobId: string | null } | undefined>;
  clock: ReturnType<typeof createClock>;
  close(): Promise<void>;
}

const slotOf = async (store: StoreSlot, tenantId: string, queue: string, key: string) =>
  (await store.get<{ jobId: string | null }>(QUEUE_STORE_TENANT, QUEUE_OPEN_COLLECTION, JSON.stringify([tenantId, queue, key])))
    ?.data;

/** Queues sharing one store: separate connections to one SQLite file, or one memory store. */
const sharedStorages: { name: string; create: () => SharedStorage }[] = [
  {
    name: 'SQLite file',
    create: () => {
      const dir = mkdtempSync(join(tmpdir(), 'neusym-queue-'));
      const path = join(dir, 'state.db');
      const clock = createClock();
      const ids = createIds();
      const stores: StoreSlot[] = [];
      const connect = () => {
        const store = createSqliteStore({ path, clock, ids });
        stores.push(store);
        return store;
      };
      return {
        clock,
        open: (hook) => {
          const store = connect();
          return createSqliteQueue({ store: hook ? withCallHook(store, hook) : store, clock, ids });
        },
        slot: (tenantId, queue, key) => slotOf(stores[0] ?? connect(), tenantId, queue, key),
        close: async () => {
          for (const store of stores) await store.close?.();
          rmSync(dir, { recursive: true, force: true });
        },
      };
    },
  },
  {
    name: 'memory store',
    create: () => {
      const clock = createClock();
      const ids = createIds();
      const store = createMemoryStore({ clock, ids });
      return {
        clock,
        open: (hook) => createSqliteQueue({ store: hook ? withCallHook(store, hook) : store, clock, ids }),
        slot: (tenantId, queue, key) => slotOf(store, tenantId, queue, key),
        close: async () => undefined,
      };
    },
  },
];

/**
 * Runs `call` on a queue held at its `stallAt`-th store call and, while it is held, `meanwhile`.
 * Resolves `false` when the queue finished in fewer calls (every point has been tried).
 */
async function heldAt(
  storage: SharedStorage,
  stallAt: number,
  call: (queue: SqliteQueue) => Promise<unknown>,
  meanwhile: () => Promise<unknown>
): Promise<boolean> {
  let calls = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let reached!: () => void;
  const held = new Promise<'held'>((resolve) => (reached = () => resolve('held')));
  const pending = call(
    storage.open(async () => {
      if (++calls !== stallAt) return;
      reached();
      await gate;
    })
  );
  const first = await Promise.race([held, pending.then(() => 'finished' as const)]);
  try {
    if (first === 'held') await meanwhile();
  } finally {
    release();
  }
  await pending;
  return first === 'held';
}

describe('@neusym/driver-queue-sqlite (queues sharing one store)', () => {
  for (const { name, create } of sharedStorages) {
    it(`keeps maxPerTenant when another queue leases between a capped lease's count and its write (${name})`, async () => {
      const storage = create();
      try {
        const queue = storage.open();
        for (let stallAt = 1; ; stallAt++) {
          const q = `capped-${stallAt}`;
          for (const key of ['a', 'b', 'c']) await queue.enqueue({ tenantId: 't1', queue: q, key, payload: {} });
          await queue.enqueue({ tenantId: 't2', queue: q, key: 'other', payload: {} });
          const stalled = await heldAt(
            storage,
            stallAt,
            (twin) => twin.lease(q, { workerId: 'twin', limit: 3, maxPerTenant: 1 }),
            () => queue.lease(q, { workerId: 'main', limit: 3, maxPerTenant: 1 })
          );
          const leased = await queue.listJobs(q, { status: 'leased' });
          const byTenant = (tenantId: string) => leased.filter((j) => j.tenantId === tenantId).length;
          assert.deepEqual([byTenant('t1'), byTenant('t2')], [1, 1], `held at call ${stallAt}: one lease per tenant`);
          if (!stalled) {
            assert.ok(stallAt > 1, 'the held queue calls its store');
            break;
          }
        }
      } finally {
        await storage.close();
      }
    });

    it(`pruneCompleted deletes closed jobs past the age and their keys' tombstones, never open ones (${name})`, async () => {
      const storage = create();
      try {
        const queue = storage.open();
        await queue.enqueue({ tenantId: 't1', queue: 'work', key: 'done', payload: {} });
        await queue.enqueue({ tenantId: 't1', queue: 'work', key: 'dead', payload: {}, maxAttempts: 1 });
        await queue.enqueue({ tenantId: 't1', queue: 'work', key: 'open', payload: {} });
        await queue.enqueue({ tenantId: 't2', queue: 'other', key: 'done', payload: {} });
        const [a, b] = await queue.lease('work', { workerId: 'w', limit: 2 });
        await queue.complete(a!);
        assert.equal((await queue.fail(b!, { error: 'boom' })).status, 'dead');
        const [c] = await queue.lease('other', { workerId: 'w' });
        await queue.complete(c!);
        assert.deepEqual(await storage.slot('t1', 'work', 'done'), { jobId: null }, 'closing leaves a tombstone');

        storage.clock.advance(30_000);
        assert.equal(await queue.pruneCompleted(60_000), 0, 'too recent');
        assert.equal(await queue.pruneCompleted(10_000), 3, 'every queue');
        assert.deepEqual((await queue.listJobs('work')).map((j) => [j.key, j.status]), [['open', 'ready']]);
        assert.deepEqual(await queue.listJobs('other'), []);
        assert.equal(await storage.slot('t1', 'work', 'done'), undefined);
        assert.equal(await storage.slot('t1', 'work', 'dead'), undefined);
        assert.equal(await storage.slot('t2', 'other', 'done'), undefined);
        assert.ok((await storage.slot('t1', 'work', 'open'))?.jobId, 'an open job keeps its slot');
        assert.equal(await queue.pruneCompleted(0), 0);

        // A pruned key is enqueued afresh, and is one open job again.
        const fresh = await queue.enqueue({ tenantId: 't1', queue: 'work', key: 'done', payload: {} });
        assert.equal(fresh.deduplicated, false);
        const again = await queue.enqueue({ tenantId: 't1', queue: 'work', key: 'done', payload: {} });
        assert.deepEqual([again.deduplicated, again.job.id], [true, fresh.job.id]);
        assert.deepEqual(
          (await queue.listJobs('work', { tenantId: 't1', key: 'done', status: 'ready' })).map((j) => j.id),
          [fresh.job.id]
        );

        for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
          await assert.rejects(() => queue.pruneCompleted(bad), /non-negative number/);
        }
      } finally {
        await storage.close();
      }
    });

    it(`pruneCompleted keeps the slot of a key enqueued again, and pages past one batch (${name})`, async () => {
      const storage = create();
      try {
        const queue = storage.open();
        // More closed jobs than one batch (500), every one of one key in turn.
        const closed: string[] = [];
        for (let n = 0; n < 501; n++) {
          closed.push((await queue.enqueue({ tenantId: 't1', queue: 'work', key: 'k', payload: { n } })).job.id);
          const [held] = await queue.lease('work', { workerId: 'w' });
          await queue.complete(held!);
        }
        const open = (await queue.enqueue({ tenantId: 't1', queue: 'work', key: 'k', payload: {} })).job;
        storage.clock.advance(10_000);
        assert.equal(await queue.pruneCompleted(1_000), 501);
        assert.deepEqual((await queue.listJobs('work')).map((j) => j.id), [open.id]);
        assert.deepEqual(await storage.slot('t1', 'work', 'k'), { jobId: open.id });
        assert.equal((await queue.enqueue({ tenantId: 't1', queue: 'work', key: 'k', payload: {} })).deduplicated, true);
      } finally {
        await storage.close();
      }
    });

    it(`pruneCompleted held at any point while its key is enqueued again leaves one open job (${name})`, async () => {
      const storage = create();
      try {
        const queue = storage.open();
        for (let stallAt = 1; ; stallAt++) {
          const input = { tenantId: 't1', queue: `prune-${stallAt}`, key: 'k', payload: {} };
          const old = (await queue.enqueue(input)).job;
          const [held] = await queue.lease(input.queue, { workerId: 'w' });
          await queue.complete(held!);
          storage.clock.advance(10_000);
          let reopened: string | undefined;
          const stalled = await heldAt(
            storage,
            stallAt,
            (twin) => twin.pruneCompleted(1_000),
            async () => {
              reopened = (await queue.enqueue(input)).job.id;
            }
          );
          const label = `held at call ${stallAt}`;
          if (stalled) {
            assert.equal(await queue.getJob('t1', old.id), undefined, `${label}: the old job is pruned`);
            const openJobs = (await queue.listJobs(input.queue)).filter((j) => j.status === 'ready' || j.status === 'leased');
            assert.deepEqual(openJobs.map((j) => j.id), [reopened], `${label}: one open job`);
            assert.deepEqual(await storage.slot('t1', input.queue, 'k'), { jobId: reopened }, label);
            const again = await queue.enqueue(input);
            assert.deepEqual([again.deduplicated, again.job.id], [true, reopened], label);
          } else {
            assert.ok(stallAt > 1, 'the held prune calls its store');
            break;
          }
        }
      } finally {
        await storage.close();
      }
    });
  }
});

describe('@neusym/driver-queue-sqlite (queue@1 contract suite on a SQLite store)', () => {
  const cases = buildQueueContractCases(() => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-queue-'));
    const path = join(dir, 'state.db');
    const clock = createClock();
    const ids = createIds();
    const stores = [createSqliteStore({ path, clock, ids })];
    return {
      queue: createSqliteQueue({ store: stores[0]!, clock, ids }),
      clock,
      reopen: () => {
        const store = createSqliteStore({ path, clock, ids });
        stores.push(store);
        return createSqliteQueue({ store, clock, ids });
      },
      // Another connection to the same file: a second process
      twin: (beforeRead) => {
        const store = createSqliteStore({ path, clock, ids });
        stores.push(store);
        return createSqliteQueue({ store: withReadHook(store, beforeRead), clock, ids });
      },
      cleanup: async () => {
        for (const s of stores) await s.close();
        rmSync(dir, { recursive: true, force: true });
      },
    };
  });
  for (const c of cases) {
    it(c.name, () => c.run());
  }
});

describe('@neusym/driver-queue-sqlite (same contract on the memory store: it needs only store@1)', () => {
  const cases = buildQueueContractCases(() => {
    const clock = createClock();
    const ids = createIds();
    const store = createMemoryStore({ clock, ids });
    return {
      queue: createSqliteQueue({ store, clock, ids }),
      clock,
      twin: (beforeRead) => createSqliteQueue({ store: withReadHook(store, beforeRead), clock, ids }),
    };
  });
  for (const c of cases) {
    it(c.name, () => c.run());
  }
});
