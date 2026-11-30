import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { RecordedToolCall } from '@neusym/contract-evals';
import {
  checkErrorsHandled,
  checkGroundedNumbers,
  runDeterministicTurnChecks,
  scoreOutcome,
} from '../src/index.js';

describe('@neusym/kit-evals deterministic turn-checks module', () => {
  it('grounded_numbers matches exact values, scaled shorthand, commas, percentages, and nested JSON strings', () => {
    const sources = [
      {
        revenue: 1575000,
        activeUsers: '274,812',
        nestedJson: JSON.stringify({ conversionRate: 14.5, unitCost: 0.04 }),
      },
    ];
    const answer = 'Revenue reached $1.58M across 275K active users at 14.5% conversion ($0.04 per call).';
    const result = checkGroundedNumbers(answer, sources);
    assert.equal(result.status, 'pass');
    assert.equal(result.groundedRatio, 1);
    assert.equal(result.ungrounded, undefined);
  });

  it('grounded_numbers flags hallucinated numeric claims and returns na when no numbers exist', () => {
    const bad = checkGroundedNumbers(
      'Latency dropped to 42ms with 99.9% uptime and $500,000 savings.',
      [{ latencyMs: 42 }]
    );
    assert.equal(bad.status, 'fail');
    assert.ok((bad.ungrounded ?? []).includes('99.9%'));
    assert.ok((bad.ungrounded ?? []).includes('$500,000'));

    const na = checkGroundedNumbers('Everything looks healthy.', [{ latencyMs: 42 }]);
    assert.equal(na.status, 'na');
  });

  it('grounded_numbers supports non-USD currency symbols (€, £, ¥, ₺)', () => {
    const pass = checkGroundedNumbers(
      'Regional settlements: €1.25M in Frankfurt, £840K in London, ¥50M in Tokyo, and ₺250K in Istanbul.',
      [{ eur: 1250000, gbp: 840000, jpy: 50000000, try: 250000 }]
    );
    assert.equal(pass.status, 'pass', pass.note);

    const fail = checkGroundedNumbers('Settlement cap is €9.9M.', [{ eur: 1250000 }]);
    assert.equal(fail.status, 'fail');
    assert.ok((fail.ungrounded ?? []).includes('€9.9M'));
  });

  it('errors_handled passes when failed tool was retried successfully or disclosed, and fails when swallowed', () => {
    const retriedTools: RecordedToolCall[] = [
      { toolName: 'inventory.read', args: { id: '1' }, status: 'error', reason: 'timeout' },
      { toolName: 'inventory.read', args: { id: '1' }, status: 'ok', data: { count: 12 } },
    ];
    assert.equal(checkErrorsHandled('Inventory count is 12.', retriedTools).status, 'na');

    const unrecovered: RecordedToolCall[] = [
      { toolName: 'metrics.query', args: {}, status: 'error', reason: '503' },
    ];
    assert.equal(checkErrorsHandled('All services are fine.', unrecovered).status, 'fail');
    assert.deepEqual(checkErrorsHandled('All services are fine.', unrecovered).unmentionedTools, ['metrics.query']);
    assert.equal(
      checkErrorsHandled('The metrics query failed with a transient error.', unrecovered).status,
      'pass'
    );
  });

  it('scoreOutcome integrates requireGroundedNumbers and requireErrorsHandled cleanly', () => {
    const recordedTools: RecordedToolCall[] = [
      { toolName: 'billing.read', args: {}, status: 'ok', data: { total: 1200 } },
      { toolName: 'ledger.check', args: {}, status: 'error', reason: 'unreachable' },
    ];

    const failing = scoreOutcome(
      { status: 'completed', requireGroundedNumbers: true, requireErrorsHandled: true },
      { status: 'completed', output: 'Total is $9,999 and everything succeeded.', steps: 2 },
      { recordedTools }
    );
    assert.equal(failing.length, 2);
    assert.ok(failing[0]!.startsWith('grounded_numbers:'));
    assert.ok(failing[1]!.startsWith('errors_handled:'));

    const passing = scoreOutcome(
      { status: 'completed', requireGroundedNumbers: true, requireErrorsHandled: true },
      { status: 'completed', output: 'Total is $1,200; note that ledger.check failed.', steps: 2 },
      { recordedTools }
    );
    assert.deepEqual(passing, []);

    const summary = runDeterministicTurnChecks({
      answer: 'Total is $1,200; note that ledger.check failed.',
      recordedTools,
    });
    assert.deepEqual(
      summary.map((c) => [c.check, c.status]),
      [
        ['grounded_numbers', 'pass'],
        ['errors_handled', 'pass'],
      ]
    );
  });
});
