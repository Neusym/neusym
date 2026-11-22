import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { buildQueueContractCases } from '@nsym/contract-queue';
import { createMemoryStore } from '@nsym/engine-store-memory';
import { createSqliteStore } from '@nsym/engine-store-sqlite';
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

describe('@nsym/engine-queue-sqlite (queue@1 contract suite on a SQLite store)', () => {
  const cases = buildQueueContractCases(() => {
    const dir = mkdtempSync(join(tmpdir(), 'nsym-queue-'));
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

describe('@nsym/engine-queue-sqlite (same contract on the memory store: it needs only store@1)', () => {
  const cases = buildQueueContractCases(() => {
    const clock = createClock();
    const ids = createIds();
    return { queue: createSqliteQueue({ store: createMemoryStore({ clock, ids }), clock, ids }), clock };
  });
  for (const c of cases) {
    it(c.name, () => c.run());
  }
});
