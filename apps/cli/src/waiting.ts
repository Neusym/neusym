import { APPROVALS_PORT, type ApprovalRecord, type ApprovalsPort } from '@nsym/contract-approvals';
import { OPERATIONS_PORT, type OperationRecord, type OperationsPort } from '@nsym/contract-operations';
import type { DeliveryFailureRecord } from '@nsym/sdk';
import type { WorkspaceSession } from './session.js';

export interface CliWaitingSnapshot {
  readonly tenantId: string;
  readonly counts: {
    readonly approvals: number;
    readonly operations: number;
    readonly deliveryFailures: number;
    readonly total: number;
  };
  readonly approvals: readonly ApprovalRecord[];
  readonly operations: readonly OperationRecord[];
  readonly deliveryFailures: readonly DeliveryFailureRecord[];
}

/**
 * Collects every parked or unresolved item for the session's tenant across whichever ports are
 * loaded: pending approvals, unresolved external operations (`UNKNOWN` / `PREPARED`), and failed
 * event deliveries.
 */
export async function collectCliWaiting(session: WorkspaceSession): Promise<CliWaitingSnapshot> {
  const ctx = session.newContext();
  const approvalsPort = session.port<ApprovalsPort>(APPROVALS_PORT);
  const operationsPort = session.port<OperationsPort>(OPERATIONS_PORT);

  const [approvals, unknownOps, preparedOps, deliveryFailures] = await Promise.all([
    approvalsPort ? approvalsPort.listApprovals(ctx, { status: 'pending' }) : Promise.resolve([]),
    operationsPort ? operationsPort.listOperations(ctx, { status: 'UNKNOWN' }) : Promise.resolve([]),
    operationsPort ? operationsPort.listOperations(ctx, { status: 'PREPARED' }) : Promise.resolve([]),
    session.kernel.listDeliveryFailures(session.tenantId),
  ]);

  const operations = [...unknownOps, ...preparedOps];
  return {
    tenantId: session.tenantId,
    counts: {
      approvals: approvals.length,
      operations: operations.length,
      deliveryFailures: deliveryFailures.length,
      total: approvals.length + operations.length + deliveryFailures.length,
    },
    approvals,
    operations,
    deliveryFailures,
  };
}

/** Formats a waiting snapshot into a concise operator summary. */
export function renderWaiting(snapshot: CliWaitingSnapshot): string {
  if (snapshot.counts.total === 0) {
    return `waiting (${snapshot.tenantId}): nothing pending.`;
  }
  const lines: string[] = [
    `waiting (${snapshot.tenantId}) · ${snapshot.counts.total} item(s): ` +
      `${snapshot.counts.approvals} approval(s) · ${snapshot.counts.operations} operation(s) · ` +
      `${snapshot.counts.deliveryFailures} delivery failure(s)`,
  ];
  for (const a of snapshot.approvals) {
    lines.push(
      `  [approval]  ${a.id}  tool=${a.toolName}${a.taskId ? `  task=${a.taskId}` : ''}${a.goalId ? `  goal=${a.goalId}@${a.goalRevision ?? '?'}` : ''}`
    );
  }
  for (const op of snapshot.operations) {
    lines.push(
      `  [operation] ${op.opKey}  status=${op.status}  tool=${op.toolName}${op.taskId ? `  task=${op.taskId}` : ''}`
    );
  }
  for (const f of snapshot.deliveryFailures) {
    lines.push(
      `  [delivery]  ${f.consumerId}#${f.seq}  ${f.status}  ${f.eventType}  attempts=${f.attempts}  ${f.message}`
    );
  }
  // What settles each kind of item, for the kinds listed.
  if (snapshot.counts.approvals > 0) lines.push('decide:     nsym approve|reject <dir> <approvalId> --as <you>');
  if (snapshot.counts.operations > 0) lines.push('settle:     nsym reconcile <dir> <opKey> confirmed|rejected --as <you>');
  if (snapshot.counts.deliveryFailures > 0) lines.push('redeliver:  nsym events <dir> --redeliver');
  return lines.join('\n');
}
