import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { RunSummary } from '@neusym/contract-diagnostics';
import { buildRunReceipt, formatRunReceiptLine } from '../src/index.js';

const sampleSummary: RunSummary = {
  runId: 'run_1',
  taskId: 'task_1',
  traceId: 'tr_1',
  mode: 'live',
  status: 'completed',
  category: 'ok',
  steps: 2,
  modelCalls: 2,
  modelErrors: 0,
  inputTokens: 400,
  outputTokens: 100,
  costUsd: 0.0025,
  modelMs: 120,
  toolCalls: 1,
  toolFailures: 0,
  tools: {},
  refusals: 0,
  refusedBy: {},
  modelIds: ['gpt-4o-mini'],
  manifestId: 'rm_abc',
  feedback: { up: 0, down: 0 },
  firstEventAt: '2026-01-01T00:00:00.000Z',
  lastEventAt: '2026-01-01T00:00:01.000Z',
};

describe('@neusym/kit-diagnostics per-run receipt module', () => {
  it('computes estimated vs. charged cost and evaluates the under_budget check', () => {
    const est = buildRunReceipt(sampleSummary);
    assert.equal(est.costSource, 'estimated');
    assert.equal(est.totalCostUsd, 0.0025);
    assert.equal(est.totalTokens, 500);
    assert.equal(est.underBudget, true);
    assert.match(formatRunReceiptLine(est), /\$0\.0025 \(estimated\).*500 tok.*under_budget: pass/);

    const chargedOver = buildRunReceipt(sampleSummary, { chargedCostUsd: 1.5, budgetUsd: 1.0 });
    assert.equal(chargedOver.costSource, 'charged');
    assert.equal(chargedOver.totalCostUsd, 1.5);
    assert.equal(chargedOver.underBudget, false);
    assert.match(formatRunReceiptLine(chargedOver), /\$1\.5000 \(charged\).*under_budget: fail \(>\$1\.00\)/);
  });
});
