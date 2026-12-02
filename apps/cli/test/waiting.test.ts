import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { APPROVALS_PORT, type ApprovalRecord, type ApprovalsPort } from '@neusym/contract-approvals';
import { OPERATIONS_PORT, type OperationsPort } from '@neusym/contract-operations';
import { POINT_ACTION_EXECUTE, TOOLS_PORT, type ActionExecuteInput, type ActionExecuteOutput, type ToolsPort } from '@neusym/contract-tools';
import { executeCommand, openWorkspace, renderWaiting, runCli, type CliWaitingSnapshot } from '../src/index.js';

const repoRoot = resolve(import.meta.dirname, '../../../..');
const demoDir = resolve(repoRoot, 'examples/demo-product');

/** A commit-level workspace (approvals, grants, the operation journal) in a temporary directory. */
function createCommitWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), 'neusym-cli-commit-'));
  const kits = [
    'intake', 'tasks', 'harness', 'tool-gateway', 'secrets', 'budget', 'tenancy', 'injection-guard',
    'observability', 'diagnostics', 'goals', 'artifacts', 'validators', 'completion-gate', 'action-gate',
    'operation-journal', 'audit-ledger', 'approvals',
  ].map((id) => `@neusym/kit-${id}@0.1.0`);
  writeFileSync(
    join(dir, 'workspace.json'),
    JSON.stringify({ level: 'commit', profile: 'test', kits, grants: { systemStore: ['tenancy'] } })
  );
  return dir;
}

describe('@neusym/cli waiting module', () => {
  it('runs `neusym waiting <dir> [--json]` cleanly against a review-level workspace', async () => {
    const plain = await runCli(['waiting', demoDir], repoRoot);
    assert.equal(plain.exitCode, 0);
    assert.match(plain.stdout, /waiting \(default\): nothing pending\./);

    const asJson = await runCli(['waiting', demoDir, '--json'], repoRoot);
    assert.equal(asJson.exitCode, 0);
    const parsed = JSON.parse(asJson.stdout) as CliWaitingSnapshot;
    assert.deepEqual(parsed.counts, { approvals: 0, operations: 0, deliveryFailures: 0, total: 0 });
  });

  it('decides approvals and settles operations for a named person: neusym approve, reject and reconcile', async () => {
    const dir = createCommitWorkspace();
    const session = await openWorkspace(dir, { fallbackRoot: repoRoot, env: {}, runtimeOverrides: { model: { turns: [] } } });
    try {
      const approvals = session.port<ApprovalsPort>(APPROVALS_PORT)!;
      const agent = session.kernel.createContext({ tenantId: session.tenantId, actorId: 'agent-1' });
      const pay = await approvals.requestApproval(agent, { toolName: 'bank.send_payment', args: { to: 'acme', amount: 640 } });
      const refund = await approvals.requestApproval(agent, { toolName: 'bank.refund', args: { to: 'acme', amount: 5 } });
      assert.match((await executeCommand(session, 'waiting', [])).stdout, /decide:\s+neusym approve\|reject <dir> <approvalId> --as <you>/);

      // Nobody decides without being named, and nobody approves their own request.
      await assert.rejects(() => executeCommand(session, 'approve', [pay.id]), /--as <actorId>/);
      await assert.rejects(() => executeCommand(session, 'approve', [pay.id, '--as', 'agent-1']), /Self-approval is forbidden/);

      const approved = await executeCommand(session, 'approve', [pay.id, '--as', 'alice', '--reason', 'Invoice checked']);
      assert.match(approved.stdout, new RegExp(`^approval ${pay.id}: approved by alice · tool=bank\\.send_payment`));
      assert.match(approved.stdout, /^grant \S+ \(single use/m);
      const rejected = JSON.parse((await executeCommand(session, 'reject', [refund.id, '--as', 'bob', '--json'])).stdout) as {
        approval: ApprovalRecord;
      };
      assert.deepEqual([rejected.approval.status, rejected.approval.decidedBy, rejected.approval.grantId], ['rejected', 'bob', undefined]);
      await assert.rejects(() => executeCommand(session, 'approve', [refund.id, '--as', 'alice']), /already "rejected"/);

      // An external call whose outcome is unknown is settled by the person who checked the other system.
      await assert.rejects(() =>
        session.kernel.runIntercepts<ActionExecuteInput, ActionExecuteOutput>(
          POINT_ACTION_EXECUTE,
          agent,
          { toolName: 'crm.write', effect: 'execute', args: { id: '2' }, opKey: 'op-crm-2' },
          async () => {
            throw new Error('network timeout');
          }
        )
      );
      const operations = session.port<OperationsPort>(OPERATIONS_PORT)!;
      assert.equal((await operations.getByOpKey(agent, 'op-crm-2'))?.status, 'UNKNOWN');
      assert.match((await executeCommand(session, 'waiting', [])).stdout, /settle:\s+neusym reconcile/);
      await assert.rejects(() => executeCommand(session, 'reconcile', ['op-crm-2', 'maybe', '--as', 'carol']), /Usage: neusym reconcile/);
      await assert.rejects(() => executeCommand(session, 'reconcile', ['op-crm-2', 'confirmed']), /--as <actorId>/);
      const settled = await executeCommand(session, 'reconcile', ['op-crm-2', 'confirmed', '--as', 'carol', '--note', 'Seen in the CRM']);
      assert.match(settled.stdout, /^operation op-crm-2: CONFIRMED by carol · tool=crm\.write\nnote: Seen in the CRM$/);
      assert.equal((await executeCommand(session, 'waiting', [])).stdout, 'waiting (default): nothing pending.');

      // An approval bound to its target's state: neusym approve shows the state and takes its hash back.
      let invoiceAmount = 75;
      const tools = session.port<ToolsPort>(TOOLS_PORT)!;
      tools.registerTool({
        name: 'bank.pay_invoice',
        description: 'Pay an invoice',
        effect: 'commit',
        inputSchema: { type: 'object', required: ['invoiceId'], additionalProperties: false, properties: { invoiceId: { type: 'string', minLength: 1 } } },
        readTargetState: () => ({ invoiceId: 'INV-3', amount: invoiceAmount }),
        execute: () => ({ untrusted: false, data: { paid: 75 } }),
      });
      const payer = session.kernel.createContext({ tenantId: session.tenantId, actorId: 'agent-1', taskId: 'task-3' });
      const held = await tools.invoke(payer, { toolName: 'bank.pay_invoice', args: { invoiceId: 'INV-3' } });
      const shown = await executeCommand(session, 'approve', [held.wait!.ref, '--as', 'alice']).then(
        () => assert.fail('a bound approval needs the state the person saw'),
        (err: Error) => err.message
      );
      assert.match(shown, /"amount": 75/);
      const hash = /--target-state ([0-9a-f]{64})/.exec(shown)![1]!;
      // A hash that is not the current state's is refused, and the request stays pending.
      invoiceAmount = 7500;
      await assert.rejects(
        () => executeCommand(session, 'approve', [held.wait!.ref, '--as', 'alice', '--target-state', hash]),
        /is not the current state/
      );
      invoiceAmount = 75;
      assert.match((await executeCommand(session, 'approve', [held.wait!.ref, '--as', 'alice', '--target-state', hash])).stdout, /approved by alice/);

      // review #95: the approval's grant is on the audit chain; its head is handed out to keep elsewhere.
      const anchored = await executeCommand(session, 'audit', ['--json'], 'anchor');
      const { anchor } = JSON.parse(anchored.stdout) as { anchor: { seq: number; hash: string } };
      assert.ok(anchor.seq >= 1);
      const holds = await executeCommand(session, 'audit', ['--anchor', `${anchor.seq}:${anchor.hash}`], 'verify');
      assert.deepEqual([holds.exitCode, /holds 1 anchor/.test(holds.stdout)], [0, true]);
      const forged = await executeCommand(session, 'audit', ['--anchor', `${anchor.seq}:${'0'.repeat(64)}`], 'verify');
      assert.equal(forged.exitCode, 1);
      assert.match(forged.stdout, /^audit chain BROKEN at seq \d+: .*rewritten/);
      await assert.rejects(() => executeCommand(session, 'audit', ['--anchor', 'x'], 'verify'), /--anchor is/);
    } finally {
      await session.close();
      rmSync(dir, { recursive: true, force: true });
    }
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
