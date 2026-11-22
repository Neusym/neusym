import { APPROVALS_PORT, type ApprovalRecord, type ApprovalsPort } from '@nsym/contract-approvals';
import { OPERATIONS_PORT, type OperationRecord, type OperationsPort } from '@nsym/contract-operations';
import type { Kernel } from '@nsym/kernel';
import type { DeliveryFailureRecord, RuntimeContext } from '@nsym/sdk';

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
}

/**
 * Collects every parked or unresolved item for a tenant across loaded ports:
 * pending human approvals, unresolved external operations (`UNKNOWN` / `PREPARED`),
 * and retrying/dead-lettered event deliveries.
 */
export async function collectWaitingSnapshot(
  kernel: Kernel,
  ctx: RuntimeContext
): Promise<WaitingSnapshot> {
  const approvalsPort = kernel.getPort<ApprovalsPort>(APPROVALS_PORT);
  const operationsPort = kernel.getPort<OperationsPort>(OPERATIONS_PORT);

  const [approvals, unknownOps, preparedOps, deliveryFailures] = await Promise.all([
    approvalsPort ? approvalsPort.listApprovals(ctx, { status: 'pending' }) : Promise.resolve([]),
    operationsPort ? operationsPort.listOperations(ctx, { status: 'UNKNOWN' }) : Promise.resolve([]),
    operationsPort ? operationsPort.listOperations(ctx, { status: 'PREPARED' }) : Promise.resolve([]),
    kernel.listDeliveryFailures(ctx.tenantId),
  ]);

  const operations = [...unknownOps, ...preparedOps];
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
  };
}
