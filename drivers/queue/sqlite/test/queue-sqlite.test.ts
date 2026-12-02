import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { buildQueueContractCases } from '@neusym/contract-queue';
import type { StoreSlot } from '@neusym/contract-store';
import { createMemoryStore } from '@neusym/driver-store-memory';
import { createSqliteStore } from '@neusym/driver-store-sqlite';
import { createSqliteQueue, type SqliteQueue } from '../src/index.js';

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
  clock: ReturnType<typeof createClock>;
  close(): Promise<void>;
}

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
      return {
        clock,
        open: (hook) => {
          const store = createSqliteStore({ path, clock, ids });
          stores.push(store);
          return createSqliteQueue({ store: hook ? withCallHook(store, hook) : store, clock, ids });
        },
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
