import { APPROVALS_PORT, type ApprovalsPort } from '@nsym/contract-approvals';
import { OPERATIONS_PORT, type OperationsPort } from '@nsym/contract-operations';
import { TASKS_PORT, type TaskRecord, type TasksPort } from '@nsym/contract-tasks';
import type { WorkspaceTaskActivityRecord, WorkspaceWaitingView } from '@nsym/contract-workspace-ui';
import type { RuntimeContext } from '@nsym/sdk';
import { ACTIVITY_COLLECTION } from './constants.js';
import type { WorkspaceUiRuntime } from './types.js';

export const loadTaskActivity = async (
  rt: WorkspaceUiRuntime,
  ctx: RuntimeContext,
  taskId: string
): Promise<readonly WorkspaceTaskActivityRecord[]> => {
  const { handles } = rt;
  const docs = await handles.storeFor(ctx).query<WorkspaceTaskActivityRecord>(ACTIVITY_COLLECTION, {
    index: 'by_task',
    values: [taskId],
  });
  return docs.map((d) => d.data).sort((a, b) => a.seq - b.seq);
};

export const loadWaitingView = async (
  rt: WorkspaceUiRuntime,
  ctx: RuntimeContext,
  preloaded?: {
    readonly approvals: readonly Awaited<ReturnType<ApprovalsPort['listApprovals']>>[number][];
    readonly operations: readonly Awaited<ReturnType<OperationsPort['listOperations']>>[number][];
    readonly hydratedTasks: readonly TaskRecord[];
  }
): Promise<WorkspaceWaitingView> => {
  const { handles } = rt;
  const approvalsPort = handles.getPort<ApprovalsPort>(APPROVALS_PORT);
  const operationsPort = handles.getPort<OperationsPort>(OPERATIONS_PORT);
  const tasksPort = handles.requirePort<TasksPort>(TASKS_PORT);

  let approvals = preloaded?.approvals;
  let operations = preloaded?.operations;
  if (!approvals || !operations) {
    const [fetchedApprovals, unknownOps, preparedOps] = await Promise.all([
      approvals
        ? Promise.resolve(approvals)
        : approvalsPort
          ? approvalsPort.listApprovals(ctx, { status: 'pending' })
          : Promise.resolve([]),
      operations
        ? Promise.resolve([])
        : operationsPort
          ? operationsPort.listOperations(ctx, { status: 'UNKNOWN' })
          : Promise.resolve([]),
      operations
        ? Promise.resolve([])
        : operationsPort
          ? operationsPort.listOperations(ctx, { status: 'PREPARED' })
          : Promise.resolve([]),
    ]);
    approvals = fetchedApprovals;
    operations = operations ?? [...unknownOps, ...preparedOps];
  }

  let waitingTasks: TaskRecord[];
  if (preloaded?.hydratedTasks) {
    waitingTasks = preloaded.hydratedTasks.filter((t) => t.status === 'waiting');
  } else {
    // Bound waiting lookup to recent `waiting` activity records rather than scanning all tenant history.
    const waitingActivityDocs = await handles
      .storeFor(ctx)
      .query<WorkspaceTaskActivityRecord>(ACTIVITY_COLLECTION, {
        index: 'by_status',
        values: ['waiting'],
        order: 'desc',
        limit: 200,
      });
    const taskIds = new Set<string>();
    for (const doc of waitingActivityDocs) taskIds.add(doc.data.taskId);
    for (const a of approvals) if (a.taskId) taskIds.add(a.taskId);
    for (const op of operations) if (op.taskId) taskIds.add(op.taskId);
    const loaded = await Promise.all([...taskIds].map((id) => tasksPort.getTask(ctx, id)));
    waitingTasks = loaded.filter((t): t is TaskRecord => t !== undefined && t.status === 'waiting');
  }

  waitingTasks.sort((a, b) => (a.updatedAt > b.updatedAt ? -1 : a.updatedAt < b.updatedAt ? 1 : a.id < b.id ? -1 : 1));
  return {
    approvals,
    operations,
    waitingTasks,
    total: approvals.length + operations.length + waitingTasks.length,
  };
};
