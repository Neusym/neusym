import { describe, it } from 'node:test';
import { buildStoreContractCases } from '@neusym/contract-store';
import { createMemoryStore } from '../src/index.js';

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

describe('@neusym/driver-store-memory (contract suite)', () => {
  const cases = buildStoreContractCases(() => {
    const clock = createClock();
    const ids = createIds();
    return {
      store: createMemoryStore({ clock, ids }),
      clock,
      ids,
    };
  });

  for (const c of cases) {
    it(c.name, () => c.run());
  }
});
