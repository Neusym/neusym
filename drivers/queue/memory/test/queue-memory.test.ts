import assert from 'node:assert/strict';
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

describe('@neusym/driver-queue-memory (pruneCompleted)', () => {
  it('deletes closed jobs past the age, never open ones, and keeps enqueue order', async () => {
    const clock = createClock();
    const queue = createMemoryQueue({ clock, ids: createIds() });
    const done = (await queue.enqueue({ tenantId: 't1', queue: 'work', key: 'done', payload: {} })).job;
    const dead = (await queue.enqueue({ tenantId: 't1', queue: 'work', key: 'dead', payload: {}, maxAttempts: 1 })).job;
    const open = (await queue.enqueue({ tenantId: 't1', queue: 'work', key: 'open', payload: {} })).job;
    const other = (await queue.enqueue({ tenantId: 't2', queue: 'other', key: 'done', payload: {} })).job;
    const [a, b] = await queue.lease('work', { workerId: 'w', limit: 2 });
    await queue.complete(a!);
    assert.equal((await queue.fail(b!, { error: 'boom' })).status, 'dead');
    clock.advance(20_000);
    const [c] = await queue.lease('other', { workerId: 'w' });
    await queue.complete(c!);

    clock.advance(10_000);
    assert.equal(await queue.pruneCompleted(60_000), 0, 'too recent');
    assert.equal(await queue.pruneCompleted(20_000), 2, 'only the jobs closed 30 s ago');
    assert.equal(await queue.getJob('t1', done.id), undefined);
    assert.equal(await queue.getJob('t1', dead.id), undefined);
    assert.equal((await queue.getJob('t2', other.id))?.status, 'done');
    assert.equal(await queue.pruneCompleted(0), 1);
    assert.deepEqual((await queue.listJobs('work')).map((j) => j.id), [open.id]);

    // A pruned key is enqueued afresh; an open one still deduplicates.
    const fresh = await queue.enqueue({ tenantId: 't1', queue: 'work', key: 'done', payload: {} });
    assert.equal(fresh.deduplicated, false);
    assert.deepEqual((await queue.listJobs('work')).map((j) => j.id), [open.id, fresh.job.id]);
    const same = await queue.enqueue({ tenantId: 't1', queue: 'work', key: 'open', payload: {} });
    assert.deepEqual([same.deduplicated, same.job.id], [true, open.id]);
    // A job enqueued after the prune is leased and answered as usual.
    const leased = await queue.lease('work', { workerId: 'w', limit: 2 });
    assert.deepEqual(leased.map((l) => l.job.id), [open.id, fresh.job.id]);
    assert.equal((await queue.complete(leased[1]!)).status, 'done');

    for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      await assert.rejects(() => queue.pruneCompleted(bad), /non-negative number/);
    }
  });
});
