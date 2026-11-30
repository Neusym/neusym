import { describe, it } from 'node:test';
import { buildQueueContractCases } from '@neusym/contract-queue';
import { createMemoryQueue } from '../src/index.js';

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

describe('@neusym/driver-queue-memory (queue@1 contract suite)', () => {
  const cases = buildQueueContractCases(() => {
    const clock = createClock();
    return { queue: createMemoryQueue({ clock, ids: createIds() }), clock };
  });
  for (const c of cases) {
    it(c.name, () => c.run());
  }
});
