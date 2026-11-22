import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import { renderWaiting, runCli, type CliWaitingSnapshot } from '../src/index.js';

const repoRoot = resolve(import.meta.dirname, '../../../..');
const demoDir = resolve(repoRoot, 'examples/demo-product');

describe('@nsym/cli waiting module', () => {
  it('runs `nsym waiting <dir> [--json]` cleanly against a review-level workspace', async () => {
    const plain = await runCli(['waiting', demoDir], repoRoot);
    assert.equal(plain.exitCode, 0);
    assert.match(plain.stdout, /waiting \(default\): nothing pending\./);

    const asJson = await runCli(['waiting', demoDir, '--json'], repoRoot);
    assert.equal(asJson.exitCode, 0);
    const parsed = JSON.parse(asJson.stdout) as CliWaitingSnapshot;
    assert.deepEqual(parsed.counts, { approvals: 0, operations: 0, deliveryFailures: 0, total: 0 });
  });

  it('renderWaiting formats pending approvals, unresolved operations, and delivery failures', () => {
    const out = renderWaiting({
      tenantId: 'tenant-1',
      counts: { approvals: 1, operations: 1, deliveryFailures: 1, total: 3 },
      approvals: [
        {
          id: 'apr_1',
          tenantId: 'tenant-1',
          status: 'pending',
          toolName: 'payout.send',
          args: { amount: 50 },
          paramsHash: 'p',
          bindingHash: 'b',
          policyVersion: 'v1',
          taskId: 'task_9',
          goalId: 'goal_2',
          goalRevision: 3,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
      operations: [
        {
          id: 'op_rec_7',
          opKey: 'op_7',
          tenantId: 'tenant-1',
          toolName: 'invoice.post',
          effect: 'execute',
          paramsHash: 'h',
          status: 'UNKNOWN',
          taskId: 'task_9',
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
      deliveryFailures: [
        {
          tenantId: 'tenant-1',
          consumerId: 'evals',
          seq: 11,
          eventId: 'ev_11',
          eventType: 'feedback.recorded',
          attempts: 3,
          status: 'dead_lettered',
          message: 'downstream rejected',
          firstFailedAt: '2026-01-01T00:00:00.000Z',
          lastFailedAt: '2026-01-01T00:00:02.000Z',
        },
      ],
    });
    assert.match(out, /3 item\(s\)/);
    assert.match(out, /\[approval\]\s+apr_1\s+tool=payout\.send\s+task=task_9\s+goal=goal_2@3/);
    assert.match(out, /\[operation\]\s+op_7\s+status=UNKNOWN\s+tool=invoice\.post/);
    assert.match(out, /\[delivery\]\s+evals#11\s+dead_lettered/);
  });
});
