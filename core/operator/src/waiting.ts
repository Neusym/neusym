import { APPROVALS_PORT, type ApprovalRecord, type ApprovalsPort } from '@neusym/contract-approvals';
import { OPERATIONS_PORT, type OperationRecord, type OperationsPort } from '@neusym/contract-operations';
import type { Kernel } from '@neusym/kernel';
import type { DeliveryFailureRecord, RuntimeContext } from '@neusym/sdk';

export interface WaitingSnapshot {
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
  /**
   * Requests a decision rule approved without a person in the last day, newest first (at most
   * `MAX_RULE_DECISIONS_SHOWN`): nothing waits on them, they are shown so a person sees what was
   * decided for them. Not counted in `counts.total`.
   */
  readonly decidedByRule?: readonly ApprovalRecord[];
}

/** The most rule decisions a waiting snapshot lists. */
export const MAX_RULE_DECISIONS_SHOWN = 20;
const RULE_DECISIONS_WINDOW_MS = 24 * 60 * 60 * 1000;

/** What `collectWaitingSnapshot` uses of a kernel. */
export type WaitingKernel = Pick<Kernel, 'getPort' | 'listDeliveryFailures'>;

/**
 * Collects every parked or unresolved item for the context's tenant across whichever ports are
 * loaded: pending human approvals, unresolved external operations (`UNKNOWN` / `PREPARED`), and
 * retrying or dead-lettered event deliveries.
 */
export async function collectWaitingSnapshot(kernel: WaitingKernel, ctx: RuntimeContext): Promise<WaitingSnapshot> {
  const approvalsPort = kernel.getPort<ApprovalsPort>(APPROVALS_PORT);
  const operationsPort = kernel.getPort<OperationsPort>(OPERATIONS_PORT);

  const [approvals, approved, unknownOps, preparedOps, deliveryFailures] = await Promise.all([
    approvalsPort ? approvalsPort.listApprovals(ctx, { status: 'pending' }) : Promise.resolve([]),
    approvalsPort ? approvalsPort.listApprovals(ctx, { status: 'approved' }) : Promise.resolve([]),
    operationsPort ? operationsPort.listOperations(ctx, { status: 'UNKNOWN' }) : Promise.resolve([]),
    operationsPort ? operationsPort.listOperations(ctx, { status: 'PREPARED' }) : Promise.resolve([]),
    kernel.listDeliveryFailures(ctx.tenantId),
  ]);

  const operations = [...unknownOps, ...preparedOps];
  const since = ctx.nowMs() - RULE_DECISIONS_WINDOW_MS;
  const decidedByRule = approved
    .filter((a) => a.decidedByRule !== undefined && a.decidedAt !== undefined && Date.parse(a.decidedAt) >= since)
    .sort((a, b) => (a.decidedAt! < b.decidedAt! ? 1 : a.decidedAt! > b.decidedAt! ? -1 : 0))
    .slice(0, MAX_RULE_DECISIONS_SHOWN);
  return {
    tenantId: ctx.tenantId,
    counts: {
      approvals: approvals.length,
      operations: operations.length,
      deliveryFailures: deliveryFailures.length,
      total: approvals.length + operations.length + deliveryFailures.length,
    },
    approvals,
    operations,
    deliveryFailures,
    decidedByRule,
  };
}
