import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { QueueJob } from '@neusym/contract-queue';
import type { TaskRecord } from '@neusym/contract-tasks';
import { requeueDelay } from '../src/job-runner.js';
import { jobRetryDelay } from '../src/kit-jobs.js';
import type { WorkerPoolRuntime } from '../src/types.js';

const rt = {
  retryAfterMs: 1000,
  maxRetryAfterMs: 60_000,
  jobRetryAfterMs: 1000,
  jobMaxRetryAfterMs: 60_000,
} as unknown as WorkerPoolRuntime;

/** Checks every delay is within [base/2, base] and that the jitter reaches both ends of it. */
function assertSpread(delays: readonly number[], base: number): void {
  for (const d of delays) assert.ok(d >= base / 2 && d <= base, `${d} ms is outside [${base / 2}, ${base}]`);
  // A sliced 53-bit hash kept every delay within the first sixteenth above base/2.
  assert.ok(Math.max(...delays) >= base * 0.95, `longest ${Math.max(...delays)} ms of ${base}`);
  assert.ok(Math.min(...delays) <= base * 0.55, `shortest ${Math.min(...delays)} ms of ${base}`);
}

describe('@neusym/kit-worker-pool retry backoff jitter', () => {
  it('spreads a halted task requeue over [base/2, base]', () => {
    for (const [requeues, base] of [[1, 1000], [4, 8000]] as const) {
      const delays = Array.from({ length: 2000 }, (_, i) =>
        requeueDelay(rt, { id: `task-${i}`, haltCode: 'RATE_LIMITED', requeues } as unknown as TaskRecord, 0)
      );
      assertSpread(delays, base);
    }
    assert.equal(requeueDelay(rt, { id: 'task-1' } as unknown as TaskRecord, 0), 0);
  });

  it("waits at least until a requeued task's notBefore, past the backoff ceiling", () => {
    const now = Date.parse('2026-12-12T10:00:00.000Z');
    const inThreeHours = new Date(now + 3 * 3_600_000).toISOString();
    const limited = { id: 'task-l', haltCode: 'CLI_PROVIDER_LIMIT', requeues: 1, notBefore: inThreeHours } as unknown as TaskRecord;
    assert.equal(requeueDelay(rt, limited, now), 3 * 3_600_000, 'not capped at maxRetryAfterMs');
    // Past it, the usual backoff applies again.
    const later = requeueDelay(rt, limited, now + 4 * 3_600_000);
    assert.ok(later >= 500 && later <= 1000, String(later));
    assert.equal(requeueDelay(rt, { id: 'task-q', notBefore: inThreeHours } as unknown as TaskRecord, now), 3 * 3_600_000);
  });

  it('spreads a failed job retry over [base/2, base]', () => {
    for (const [attempts, base] of [[1, 1000], [4, 8000]] as const) {
      const delays = Array.from({ length: 2000 }, (_, i) => jobRetryDelay(rt, { id: `job-${i}`, attempts } as unknown as QueueJob));
      assertSpread(delays, base);
    }
  });
});
