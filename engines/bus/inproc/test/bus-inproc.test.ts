import { describe, it } from 'node:test';
import { buildBusContractCases } from '@nsym/contract-bus';
import { createMemoryStore } from '@nsym/engine-store-memory';
import { createInprocBus } from '../src/index.js';

function createClock() {
  let ms = 1_767_225_600_000;
  return {
    nowMs: () => ms,
    nowIso: () => new Date(ms).toISOString(),
  };
}

function createIds() {
  let n = 0;
  return { next: (p = 'id') => `${p}_${++n}` };
}

describe('@nsym/engine-bus-inproc (contract suite)', () => {
  const cases = buildBusContractCases(() => {
    const clock = createClock();
    const ids = createIds();
    const store = createMemoryStore({ clock, ids });
    const bus = createInprocBus({ store, clock, ids });
    return {
      store,
      bus,
      recreateBus: () => createInprocBus({ store, clock, ids }),
    };
  });

  for (const c of cases) {
    it(c.name, () => c.run());
  }
});
