import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { StoreError } from '@neusym/sdk';
import { casRetryDelay, casRetryDelayMs, isCasConflict, withCasRetry } from '../src/index.js';

const conflict = () => new StoreError('CAS_CONFLICT', 'version moved');

describe('@neusym/lib-kit-helpers CAS retries', () => {
  it('reads a CAS conflict by its code, from a StoreError or from an error that crossed a worker isolate', () => {
    assert.equal(isCasConflict(conflict()), true);
    assert.equal(isCasConflict(Object.assign(new Error('Host RPC error'), { code: 'CAS_CONFLICT' })), true);
    assert.equal(isCasConflict(new StoreError('FENCE_STALE', 'fenced out')), false);
    assert.equal(isCasConflict(new Error('CAS_CONFLICT')), false);
    for (const other of [undefined, null, 'CAS_CONFLICT', 42]) assert.equal(isCasConflict(other), false);
  });

  it('retries a conflicting attempt and returns what the first clean attempt returns', async () => {
    const seen: number[] = [];
    const result = await withCasRetry({ attempts: 4, seed: 'run-1:doc-1' }, async (n) => {
      seen.push(n);
      if (n < 2) throw conflict();
      return `written on attempt ${n}`;
    });
    assert.equal(result, 'written on attempt 2');
    assert.deepEqual(seen, [0, 1, 2]);
  });

  it('rethrows any other error at once, and the conflict of the last allowed attempt', async () => {
    let calls = 0;
    await assert.rejects(
      withCasRetry({ attempts: 5, seed: 's' }, async () => {
        calls++;
        throw new StoreError('FENCE_STALE', 'fenced out');
      }),
      (err: unknown) => err instanceof StoreError && err.code === 'FENCE_STALE'
    );
    assert.equal(calls, 1);

    calls = 0;
    await assert.rejects(
      withCasRetry({ attempts: 3, seed: 's' }, async () => {
        calls++;
        throw conflict();
      }),
      (err: unknown) => isCasConflict(err)
    );
    assert.equal(calls, 3);
  });

  it('refuses an attempt count that is not a positive integer, before running anything', async () => {
    for (const attempts of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      let ran = false;
      await assert.rejects(
        withCasRetry({ attempts, seed: 's' }, async () => {
          ran = true;
        }),
        RangeError
      );
      assert.equal(ran, false);
    }
  });

  it('spreads the backoff over its whole range, from 2 ms up to a cap that grows to 150 ms', () => {
    const seeds = Array.from({ length: 2000 }, (_, i) => `run-${i}:doc-1`);
    for (const [attempt, capMs] of [[0, 25], [6, 150], [9, 150]] as const) {
      const delays = seeds.map((seed) => casRetryDelayMs(attempt, seed));
      for (const d of delays) assert.ok(Number.isInteger(d) && d >= 2 && d <= capMs, `attempt ${attempt}: ${d} ms`);
      // A sliced 53-bit hash kept every delay under an eighth of the cap (at most 20 ms of 150).
      assert.ok(Math.max(...delays) >= capMs * 0.9, `attempt ${attempt}: longest ${Math.max(...delays)} ms`);
      assert.ok(Math.min(...delays) <= 2 + capMs * 0.1, `attempt ${attempt}: shortest ${Math.min(...delays)} ms`);
    }
    assert.equal(casRetryDelayMs(3, 'run-1:doc-1'), casRetryDelayMs(3, 'run-1:doc-1'));
  });

  it('waits between attempts and then resolves', async () => {
    await casRetryDelay(0, 'seed');
    await casRetryDelay(9, 'seed');
  });
});
