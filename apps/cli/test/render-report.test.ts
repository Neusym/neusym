import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { renderReport, renderRun } from '../src/render.js';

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

describe('@neusym/cli renderRun', () => {
  it("shows the answer of a run that failed its completion check, marked as not the task's result", () => {
    const task = {
      id: 'task_1',
      tenantId: 't1',
      status: 'failed' as const,
      prompt: 'fix it',
      contextItems: [],
      haltCode: 'MISSING_COMPUTED_EVIDENCE',
      haltReason: 'No test run.',
      refusedAnswer: { output: 'I could not run\nthe tests.', code: 'MISSING_COMPUTED_EVIDENCE', reason: 'No test run.', at: '2026-01-01T00:00:00.000Z' },
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    const text = renderRun(task, undefined, undefined, []);
    assert.match(text, /reason: No test run\.\n\nanswer \(not accepted as the task's result\):\n  I could not run\n  the tests\./);
    assert.doesNotMatch(renderRun({ ...task, status: 'completed', output: 'done' }, undefined, undefined, []), /not accepted/);
  });
});
