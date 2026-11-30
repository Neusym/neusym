import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { renderReport } from '../src/render.js';

describe('@neusym/cli renderReport', () => {
  it('says when a report counted only the newest records', () => {
    const base = {
      groupBy: 'defect' as const,
      runs: 3,
      failedRuns: 1,
      rows: [{ key: 'wrong-total', total: 2, failed: 1, failureRate: 0.5, costUsd: 0, codes: { verifier: 2 }, exampleRunIds: ['r1'] }],
    };
    assert.doesNotMatch(renderReport(base), /newest records/);
    assert.match(renderReport({ ...base, truncated: true }), /Counted only the newest records/);
    assert.match(renderReport({ ...base, rows: [], truncated: true }), /Counted only the newest records[\s\S]*No defects recorded\./);
  });
});
