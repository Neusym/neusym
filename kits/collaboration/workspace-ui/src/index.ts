import { APPROVALS_CONTRACT, APPROVALS_PORT, type ApprovalsPort } from '@nsym/contract-approvals';
import {
  DIAGNOSTICS_CONTRACT,
  DIAGNOSTICS_PORT,
  type DiagnosticsPort,
  type RunSummary,
  type SessionSummary,
} from '@nsym/contract-diagnostics';
import { GOALS_CONTRACT, GOALS_PORT, type GoalRecord, type GoalsPort } from '@nsym/contract-goals';
import {
  OPERATIONS_CONTRACT,
  OPERATIONS_PORT,
  type OperationsPort,
} from '@nsym/contract-operations';
import {
  EVENT_TASK_CHANGED,
  TASKS_CONTRACT,
  TASKS_EVENTS,
  TASKS_PORT,
  type TaskChangedPayload,
  type TaskRecord,
  type TasksPort,
} from '@nsym/contract-tasks';
import {
  TELEMETRY_CONTRACT,
  TELEMETRY_PORT,
  type TelemetryKitPort,
  type TelemetrySpan,
} from '@nsym/contract-telemetry';
import {
  WORKSPACE_UI_CONTRACT,
  WORKSPACE_UI_PORT,
  type WorkspaceRunView,
  type WorkspaceSnapshot,
  type WorkspaceTaskActivityRecord,
  type WorkspaceUiPort,
  type WorkspaceWaitingView,
} from '@nsym/contract-workspace-ui';
import type { KitDefinition, KitManifest, RuntimeContext, WriteOp } from '@nsym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const WORKSPACE_UI_KIT: KitManifest = kitJson as KitManifest;

const ACTIVITY_COLLECTION = 'ui_task_activity' as const;

function escapeHtml(raw: string): string {
  return raw
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export const workspaceUiKit: KitDefinition = {
  manifest: WORKSPACE_UI_KIT,
  contracts: {
    ports: [
      WORKSPACE_UI_CONTRACT,
      TASKS_CONTRACT,
      GOALS_CONTRACT,
      APPROVALS_CONTRACT,
      OPERATIONS_CONTRACT,
      DIAGNOSTICS_CONTRACT,
      TELEMETRY_CONTRACT,
    ],
    events: [...TASKS_EVENTS],
  },
  create(handles, config) {
    const maxActivityPerTask = config.maxActivityPerTask as number;

    const loadTaskActivity = async (
      ctx: RuntimeContext,
      taskId: string
    ): Promise<readonly WorkspaceTaskActivityRecord[]> => {
      const docs = await handles.storeFor(ctx).query<WorkspaceTaskActivityRecord>(ACTIVITY_COLLECTION, {
        index: 'by_task',
        values: [taskId],
      });
      return docs.map((d) => d.data).sort((a, b) => a.seq - b.seq);
    };

    const loadWaitingView = async (
      ctx: RuntimeContext,
      hydratedTasks?: readonly TaskRecord[]
    ): Promise<WorkspaceWaitingView> => {
      const approvalsPort = handles.getPort<ApprovalsPort>(APPROVALS_PORT);
      const operationsPort = handles.getPort<OperationsPort>(OPERATIONS_PORT);
      const tasksPort = handles.requirePort<TasksPort>(TASKS_PORT);

      const approvals = approvalsPort
        ? await approvalsPort.listApprovals(ctx, { status: 'pending' })
        : [];
      const [unknownOps, preparedOps] = operationsPort
        ? await Promise.all([
            operationsPort.listOperations(ctx, { status: 'UNKNOWN' }),
            operationsPort.listOperations(ctx, { status: 'PREPARED' }),
          ])
        : [[], []];
      const operations = [...unknownOps, ...preparedOps];

      let waitingTasks: TaskRecord[];
      if (hydratedTasks) {
        waitingTasks = hydratedTasks.filter((t) => t.status === 'waiting');
      } else {
        const activityDocs = await handles
          .storeFor(ctx)
          .query<WorkspaceTaskActivityRecord>(ACTIVITY_COLLECTION, {
            index: 'by_tenant',
            values: [ctx.tenantId],
          });
        const taskIds = new Set<string>(activityDocs.map((d) => d.data.taskId));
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

    const port: WorkspaceUiPort = {
      async getWorkspaceSnapshot(
        ctx: RuntimeContext,
        options?: { readonly limit?: number }
      ): Promise<WorkspaceSnapshot> {
        const limit = Math.max(1, options?.limit ?? 50);
        const tasksPort = handles.requirePort<TasksPort>(TASKS_PORT);
        const goalsPort = handles.getPort<GoalsPort>(GOALS_PORT);
        const approvalsPort = handles.getPort<ApprovalsPort>(APPROVALS_PORT);
        const operationsPort = handles.getPort<OperationsPort>(OPERATIONS_PORT);
        const diagnosticsPort = handles.getPort<DiagnosticsPort>(DIAGNOSTICS_PORT);

        const activityDocs = await handles
          .storeFor(ctx)
          .query<WorkspaceTaskActivityRecord>(ACTIVITY_COLLECTION, {
            index: 'by_tenant',
            values: [ctx.tenantId],
          });
        const recentActivity = activityDocs
          .map((d) => d.data)
          .sort((a, b) => b.seq - a.seq)
          .slice(0, limit);

        const [goals, runs, sessions, approvals, unknownOps, preparedOps] = await Promise.all([
          goalsPort ? goalsPort.listGoals(ctx) : Promise.resolve([] as GoalRecord[]),
          diagnosticsPort ? diagnosticsPort.listRuns(ctx, { limit }) : Promise.resolve([] as RunSummary[]),
          diagnosticsPort
            ? diagnosticsPort.listSessions(ctx, { limit })
            : Promise.resolve([] as SessionSummary[]),
          approvalsPort ? approvalsPort.listApprovals(ctx, { status: 'pending' }) : Promise.resolve([]),
          operationsPort ? operationsPort.listOperations(ctx, { status: 'UNKNOWN' }) : Promise.resolve([]),
          operationsPort ? operationsPort.listOperations(ctx, { status: 'PREPARED' }) : Promise.resolve([]),
        ]);

        const taskIds = new Set<string>(activityDocs.map((d) => d.data.taskId));
        for (const r of runs) if (r.taskId) taskIds.add(r.taskId);
        for (const a of approvals) if (a.taskId) taskIds.add(a.taskId);
        for (const o of [...unknownOps, ...preparedOps]) if (o.taskId) taskIds.add(o.taskId);

        const loadedTasks = (await Promise.all([...taskIds].map((id) => tasksPort.getTask(ctx, id))))
          .filter((t): t is TaskRecord => t !== undefined)
          .sort((a, b) =>
            a.updatedAt > b.updatedAt ? -1 : a.updatedAt < b.updatedAt ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0
          );

        const waiting = await loadWaitingView(ctx, loadedTasks);
        const tasks = loadedTasks.slice(0, limit);
        const feedbackCount = runs.reduce((acc, r) => acc + r.feedback.up + r.feedback.down, 0);

        return {
          tenantId: ctx.tenantId,
          generatedAt: ctx.nowIso(),
          counts: {
            tasks: loadedTasks.length,
            waitingApprovals: waiting.approvals.length,
            openOperations: waiting.operations.length,
            waitingTasks: waiting.waitingTasks.length,
            goals: goals.length,
            runs: runs.length,
            feedback: feedbackCount,
          },
          tasks,
          recentActivity,
          goals,
          runs,
          sessions,
          waiting,
        };
      },

      async getTaskView(ctx: RuntimeContext, taskId: string) {
        const tasksPort = handles.requirePort<TasksPort>(TASKS_PORT);
        const task = await tasksPort.getTask(ctx, taskId);
        if (!task) return undefined;
        const [run, activity] = await Promise.all([
          tasksPort.getLatestRunForTask(ctx, taskId),
          loadTaskActivity(ctx, taskId),
        ]);
        return {
          task,
          ...(run !== undefined ? { run } : {}),
          activity,
        };
      },

      async getRunView(ctx: RuntimeContext, runId: string): Promise<WorkspaceRunView | undefined> {
        const tasksPort = handles.requirePort<TasksPort>(TASKS_PORT);
        const diagnosticsPort = handles.getPort<DiagnosticsPort>(DIAGNOSTICS_PORT);
        // review #2: context-first; the kernel binds the span query to the caller's tenant.
        const telemetryEngine = handles.getPort<TelemetryKitPort>(TELEMETRY_PORT);

        const [run, summary, feedback, spans] = await Promise.all([
          tasksPort.getRun(ctx, runId),
          diagnosticsPort ? diagnosticsPort.getRun(ctx, runId) : Promise.resolve(undefined),
          diagnosticsPort ? diagnosticsPort.listFeedback(ctx, runId) : Promise.resolve([]),
          telemetryEngine && typeof telemetryEngine.readSpans === 'function'
            ? Promise.resolve(telemetryEngine.readSpans(ctx, { tenantId: ctx.tenantId, runId }))
            : Promise.resolve([] as readonly TelemetrySpan[]),
        ]);

        if (!run && !summary && spans.length === 0 && feedback.length === 0) {
          return undefined;
        }

        const taskId = run?.taskId ?? summary?.taskId;
        const [task, activity] = taskId
          ? await Promise.all([tasksPort.getTask(ctx, taskId), loadTaskActivity(ctx, taskId)])
          : [undefined, [] as readonly WorkspaceTaskActivityRecord[]];

        return {
          runId,
          ...(taskId !== undefined ? { taskId } : {}),
          tenantId: ctx.tenantId,
          ...(task !== undefined ? { task } : {}),
          ...(run !== undefined ? { run } : {}),
          ...(summary !== undefined ? { summary } : {}),
          feedback,
          spans,
          activity,
        };
      },

      async getWaitingView(ctx: RuntimeContext): Promise<WorkspaceWaitingView> {
        return loadWaitingView(ctx);
      },

      async renderSnapshotHtml(_ctx: RuntimeContext, snapshot: WorkspaceSnapshot): Promise<string> {
        const tenant = escapeHtml(snapshot.tenantId);
        const generated = escapeHtml(snapshot.generatedAt);
        const taskRows = snapshot.tasks
          .map(
            (t) =>
              `<tr><td>${escapeHtml(t.id)}</td><td>${escapeHtml(t.status)}</td><td>${escapeHtml(t.prompt)}</td></tr>`
          )
          .join('');
        const runRows = snapshot.runs
          .map(
            (r) =>
              `<tr><td>${escapeHtml(r.runId)}</td><td>${escapeHtml(r.status)}</td><td>${escapeHtml(r.category)}</td><td>${r.feedback.up}/${r.feedback.down}</td></tr>`
          )
          .join('');
        const waitingRows = snapshot.waiting.approvals
          .map(
            (a) =>
              `<li>approval ${escapeHtml(a.id)}: ${escapeHtml(a.toolName)} (${escapeHtml(a.status)})</li>`
          )
          .join('');

        return [
          '<!doctype html>',
          '<html lang="en">',
          '<head><meta charset="utf-8"><title>Neusym Workspace View</title></head>',
          '<body>',
          '<main data-view="workspace-ui">',
          `<h1>Workspace ${tenant}</h1>`,
          `<p>Generated at ${generated}</p>`,
          `<section data-section="counts">Tasks: ${snapshot.counts.tasks} | Runs: ${snapshot.counts.runs} | Waiting Approvals: ${snapshot.counts.waitingApprovals} | Open Operations: ${snapshot.counts.openOperations} | Goals: ${snapshot.counts.goals}</section>`,
          `<section data-section="tasks"><h2>Tasks</h2><table><thead><tr><th>ID</th><th>Status</th><th>Prompt</th></tr></thead><tbody>${taskRows}</tbody></table></section>`,
          `<section data-section="runs"><h2>Runs</h2><table><thead><tr><th>Run</th><th>Status</th><th>Category</th><th>Feedback</th></tr></thead><tbody>${runRows}</tbody></table></section>`,
          `<section data-section="waiting"><h2>Waiting</h2><ul>${waitingRows}</ul></section>`,
          '</main>',
          '</body>',
          '</html>',
        ].join('');
      },
    };

    return {
      ports: {
        [WORKSPACE_UI_PORT]: port,
      },
      events: {
        [EVENT_TASK_CHANGED]: async (event, ctx) => {
          const payload = event.payload as TaskChangedPayload | undefined;
          if (!payload?.taskId || !payload.status) return;
          const store = handles.storeFor(ctx);
          const id = `act_${event.seq}`;
          const existing = await store.get<WorkspaceTaskActivityRecord>(ACTIVITY_COLLECTION, id);
          if (existing) return;

          const record: WorkspaceTaskActivityRecord = {
            taskId: payload.taskId,
            tenantId: event.tenantId,
            seq: event.seq,
            status: payload.status,
            occurredAt: event.occurredAt,
            ...(payload.runId !== undefined ? { runId: payload.runId } : {}),
            ...(payload.haltCode !== undefined ? { haltCode: payload.haltCode } : {}),
          };

          const existingForTask = await store.query<WorkspaceTaskActivityRecord>(ACTIVITY_COLLECTION, {
            index: 'by_task',
            values: [payload.taskId],
          });
          const sorted = [...existingForTask].sort((a, b) => a.data.seq - b.data.seq);
          const overflow = Math.max(0, sorted.length + 1 - maxActivityPerTask);
          const writes: WriteOp[] = sorted.slice(0, overflow).map((doc) => ({
            kind: 'delete',
            collection: ACTIVITY_COLLECTION,
            id: doc.id,
            expectedVersion: doc.version,
          }));
          writes.push({
            kind: 'put',
            collection: ACTIVITY_COLLECTION,
            id,
            data: record as unknown as Record<string, unknown>,
            expectedVersion: 0,
          });

          await store.commit({ writes });
        },
      },
    };
  },
};

export function createWorkspaceUiKit(): KitDefinition {
  return workspaceUiKit;
}

export default workspaceUiKit;
