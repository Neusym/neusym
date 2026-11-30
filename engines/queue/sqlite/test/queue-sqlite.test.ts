import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { buildQueueContractCases } from '@neusym/contract-queue';
import type { StoreSlot } from '@neusym/contract-store';
import { createMemoryStore } from '@neusym/engine-store-memory';
import { createSqliteStore } from '@neusym/engine-store-sqlite';
import { createSqliteQueue } from '../src/index.js';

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

/** The store, with every document read waiting for `beforeRead()` first (to interleave two engines). */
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

describe('@neusym/engine-queue-sqlite (queue@1 contract suite on a SQLite store)', () => {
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

describe('@neusym/engine-queue-sqlite (same contract on the memory store: it needs only store@1)', () => {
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
