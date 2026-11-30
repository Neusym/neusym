import { APPROVALS_PORT, type ApprovalsPort } from '@neusym/contract-approvals';
import { OPERATIONS_PORT, type OperationsPort } from '@neusym/contract-operations';
import { TASKS_PORT, type TaskRecord, type TasksPort } from '@neusym/contract-tasks';
import type { WorkspaceTaskActivityRecord, WorkspaceWaitingView } from '@neusym/contract-workspace-ui';
import type { RuntimeContext } from '@neusym/sdk';
import { ACTIVITY_COLLECTION, MAX_WAITING_TASKS, WAITING_TASKS_PAGE } from './constants.js';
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

/**
 * Every task now `waiting` (live sandbox trials included), read page by page from the tasks port's
 * status index and capped at `MAX_WAITING_TASKS`; `undefined` when the port cannot list tasks.
 */
const listWaitingTasks = async (tasksPort: TasksPort, ctx: RuntimeContext): Promise<readonly TaskRecord[] | undefined> => {
  if (!tasksPort.listTasks) return undefined;
  const out: TaskRecord[] = [];
  let afterId: string | undefined;
  while (out.length < MAX_WAITING_TASKS) {
    const page = await tasksPort.listTasks(ctx, {
      status: 'waiting',
      includeTrials: true,
      limit: WAITING_TASKS_PAGE,
      ...(afterId !== undefined ? { afterId } : {}),
    });
    out.push(...page.filter((t) => t.status === 'waiting'));
    if (page.length < WAITING_TASKS_PAGE) break;
    afterId = page[page.length - 1]!.id;
  }
  return out.slice(0, MAX_WAITING_TASKS);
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

  // The tasks port's status index is the authoritative list of waiting tasks: a task parked on a
  // delegation barrier or a dispute (no approval or operation) is found however long ago it parked.
  // Only a tasks port without `listTasks` falls back to recent `waiting` activity rows.
  const listed = await listWaitingTasks(tasksPort, ctx);
  let waitingTasks: TaskRecord[];
  if (preloaded?.hydratedTasks) {
    const byId = new Map<string, TaskRecord>();
    for (const t of preloaded.hydratedTasks) if (t.status === 'waiting') byId.set(t.id, t);
    for (const t of listed ?? []) if (!byId.has(t.id)) byId.set(t.id, t);
    waitingTasks = [...byId.values()];
  } else if (listed !== undefined) {
    waitingTasks = [...listed];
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
