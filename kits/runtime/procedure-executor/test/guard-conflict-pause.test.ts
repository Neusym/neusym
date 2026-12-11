import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { guardConflictPauseMs } from '../src/helpers.js';

describe('@neusym/kit-procedure-executor guard-conflict pause', () => {
  it('spreads retry n over [0.5, 1.5] times 10 * 2^n ms, the same for a replay', () => {
    for (const n of [1, 3]) {
      const base = 10 * 2 ** n;
      const pauses = Array.from({ length: 2000 }, (_, i) => guardConflictPauseMs(`task-${i}`, n));
      for (const p of pauses) assert.ok(p >= base * 0.5 && p <= base * 1.5, `retry ${n}: ${p} ms`);
      // A sliced 53-bit hash kept every pause below 0.625 * base.
      assert.ok(Math.max(...pauses) >= base * 1.4, `retry ${n}: longest ${Math.max(...pauses)} ms`);
      assert.ok(Math.min(...pauses) <= base * 0.6, `retry ${n}: shortest ${Math.min(...pauses)} ms`);
    }
    assert.equal(guardConflictPauseMs('task-1', 2), guardConflictPauseMs('task-1', 2));
  });
});
