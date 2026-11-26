import { APPROVALS_CONTRACT, APPROVALS_PORT, type ApprovalsPort } from '@nsym/contract-approvals';
import {
  ARTIFACTS_CONTRACT,
  ARTIFACTS_PORT,
  type ArtifactRecord,
  type ArtifactsPort,
} from '@nsym/contract-artifacts';
import { AUDIT_CONTRACT, AUDIT_PORT, type AuditPort } from '@nsym/contract-audit';
import {
  BLACKBOARD_CONTRACT,
  BLACKBOARD_PORT,
  type BlackboardPort,
} from '@nsym/contract-blackboard';
import {
  DELEGATION_CONTRACT,
  DELEGATION_PORT,
  type DelegationPort,
} from '@nsym/contract-delegation';
import {
  DIAGNOSTICS_CONTRACT,
  DIAGNOSTICS_PORT,
  type DefectSeverity,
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
  PROPOSALS_CONTRACT,
  PROPOSALS_PORT,
  isOpenProposalState,
  type ProposalRecord,
  type ProposalsPort,
} from '@nsym/contract-proposals';
import {
  RELEASES_CONTRACT,
  RELEASES_PORT,
  type ReleaseRecord,
  type ReleasesPort,
} from '@nsym/contract-releases';
import {
  EVENT_TASK_CHANGED,
  TASKS_CONTRACT,
  TASKS_EVENTS,
  TASKS_PORT,
  type RunUsageSummary,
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
  type PruneActivityResult,
  type WorkspaceAuditStatus,
  type WorkspaceRunView,
  type WorkspaceSnapshot,
  type WorkspaceSnapshotOptions,
  type WorkspaceTaskActivityRecord,
  type WorkspaceTaskTree,
  type WorkspaceTaskTreeArtifactSummary,
  type WorkspaceTaskTreeDefectTag,
  type WorkspaceTaskTreeNode,
  type WorkspaceTaskTreeOptions,
  type WorkspaceUiPort,
  type WorkspaceWaitingView,
} from '@nsym/contract-workspace-ui';
import type { KitDefinition, KitManifest, RuntimeContext, WriteOp } from '@nsym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const WORKSPACE_UI_KIT: KitManifest = kitJson as KitManifest;

const ACTIVITY_COLLECTION = 'ui_task_activity' as const;
const DEFAULT_TREE_MAX_DEPTH = 4;
const LIMIT_TREE_MAX_DEPTH = 8;
const DEFAULT_TREE_MAX_NODES = 200;
const LIMIT_TREE_MAX_NODES = 1_000;
const TREE_NODE_ENRICH_LIMIT = 100;

function projectUsage(raw: RunUsageSummary | undefined): RunUsageSummary | undefined {
  if (!raw) return undefined;
  return {
    inputTokens: raw.inputTokens,
    outputTokens: raw.outputTokens,
    costUsd: raw.costUsd,
    modelCalls: raw.modelCalls,
    ...(raw.modelIds !== undefined ? { modelIds: [...raw.modelIds] } : {}),
  };
}

function projectArtifactSummary(artifact: ArtifactRecord): WorkspaceTaskTreeArtifactSummary {
  return {
    id: artifact.id,
    key: artifact.key,
    kind: artifact.kind,
    contentType: artifact.contentType,
    sizeBytes: artifact.sizeBytes,
    ...(artifact.trusted === true ? { trusted: true as const } : {}),
    createdAt: artifact.createdAt,
  };
}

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
      PROPOSALS_CONTRACT,
      RELEASES_CONTRACT,
      AUDIT_CONTRACT,
      DELEGATION_CONTRACT,
      ARTIFACTS_CONTRACT,
      BLACKBOARD_CONTRACT,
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
      preloaded?: {
        readonly approvals: readonly Awaited<ReturnType<ApprovalsPort['listApprovals']>>[number][];
        readonly operations: readonly Awaited<ReturnType<OperationsPort['listOperations']>>[number][];
        readonly hydratedTasks: readonly TaskRecord[];
      }
    ): Promise<WorkspaceWaitingView> => {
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

    const port: WorkspaceUiPort = {
      async getWorkspaceSnapshot(
        ctx: RuntimeContext,
        options?: WorkspaceSnapshotOptions
      ): Promise<WorkspaceSnapshot> {
        const limit = Math.max(1, options?.limit ?? 50);
        const verifyAudit = options?.verifyAudit === true;
        const tasksPort = handles.requirePort<TasksPort>(TASKS_PORT);
        const goalsPort = handles.getPort<GoalsPort>(GOALS_PORT);
        const approvalsPort = handles.getPort<ApprovalsPort>(APPROVALS_PORT);
        const operationsPort = handles.getPort<OperationsPort>(OPERATIONS_PORT);
        const diagnosticsPort = handles.getPort<DiagnosticsPort>(DIAGNOSTICS_PORT);
        const proposalsPort = handles.getPort<ProposalsPort>(PROPOSALS_PORT);
        const releasesPort = handles.getPort<ReleasesPort>(RELEASES_PORT);
        const auditPort = handles.getPort<AuditPort>(AUDIT_PORT);

        const activityScanLimit = Math.max(limit * 4, 200);
        const [activityDocs, waitingActivityDocs] = await Promise.all([
          handles.storeFor(ctx).query<WorkspaceTaskActivityRecord>(ACTIVITY_COLLECTION, {
            index: 'by_tenant',
            values: [ctx.tenantId],
            order: 'desc',
            limit: activityScanLimit,
          }),
          handles.storeFor(ctx).query<WorkspaceTaskActivityRecord>(ACTIVITY_COLLECTION, {
            index: 'by_status',
            values: ['waiting'],
            order: 'desc',
            limit: activityScanLimit,
          }),
        ]);
        const sortedActivity = activityDocs.map((d) => d.data).sort((a, b) => b.seq - a.seq);
        const recentActivity = sortedActivity.slice(0, limit);

        // Compute unique tasks ordered by most-recent activity seq without scanning unbounded history.
        const latestByTask = new Map<string, WorkspaceTaskActivityRecord>();
        for (const rec of sortedActivity) {
          if (!latestByTask.has(rec.taskId)) {
            latestByTask.set(rec.taskId, rec);
          }
        }
        for (const doc of waitingActivityDocs) {
          const rec = doc.data;
          const prev = latestByTask.get(rec.taskId);
          if (!prev || rec.seq > prev.seq) {
            latestByTask.set(rec.taskId, rec);
          }
        }

        const loadAuditStatus = async (): Promise<WorkspaceAuditStatus | undefined> => {
          if (!auditPort) return undefined;
          if (!verifyAudit) {
            const latestAnchor = auditPort.getHead
              ? await auditPort.getHead(ctx)
              : await auditPort.getAnchor(ctx);
            return {
              entryCount: latestAnchor?.seq ?? 0,
              verified: false,
              ...(latestAnchor !== undefined ? { latestAnchor } : {}),
            };
          }
          const verification = await auditPort.verifyChain(ctx);
          const latestAnchor =
            verification.valid && verification.count > 0
              ? auditPort.getHead
                ? await auditPort.getHead(ctx)
                : await auditPort.getAnchor(ctx)
              : undefined;
          return {
            entryCount: verification.count,
            verified: true,
            chainValid: verification.valid,
            auditChainVerified: verification.valid,
            ...(latestAnchor !== undefined ? { latestAnchor } : {}),
            ...(verification.brokenAtSeq !== undefined ? { brokenAtSeq: verification.brokenAtSeq } : {}),
            ...(verification.reason !== undefined ? { reason: verification.reason } : {}),
          };
        };

        const [goals, runs, sessions, approvals, unknownOps, preparedOps, allProposals, allReleases, audit] =
          await Promise.all([
            goalsPort ? goalsPort.listGoals(ctx) : Promise.resolve([] as GoalRecord[]),
            diagnosticsPort ? diagnosticsPort.listRuns(ctx, { limit }) : Promise.resolve([] as RunSummary[]),
            diagnosticsPort
              ? diagnosticsPort.listSessions(ctx, { limit })
              : Promise.resolve([] as SessionSummary[]),
            approvalsPort ? approvalsPort.listApprovals(ctx, { status: 'pending' }) : Promise.resolve([]),
            operationsPort ? operationsPort.listOperations(ctx, { status: 'UNKNOWN' }) : Promise.resolve([]),
            operationsPort ? operationsPort.listOperations(ctx, { status: 'PREPARED' }) : Promise.resolve([]),
            proposalsPort ? proposalsPort.listProposals(ctx) : Promise.resolve([] as ProposalRecord[]),
            releasesPort ? releasesPort.listReleases(ctx) : Promise.resolve([] as ReleaseRecord[]),
            loadAuditStatus(),
          ]);

        const operations = [...unknownOps, ...preparedOps];

        // Bound task hydration: take the top `limit` most-recent tasks plus any currently waiting
        // tasks and tasks linked from recent runs, pending approvals, or open operations.
        const hydrateTaskIds = new Set<string>();
        let recentTaken = 0;
        for (const [taskId, latest] of latestByTask) {
          if (latest.status === 'waiting') {
            hydrateTaskIds.add(taskId);
          } else if (recentTaken < limit) {
            hydrateTaskIds.add(taskId);
            recentTaken++;
          }
        }
        for (const r of runs) if (r.taskId) hydrateTaskIds.add(r.taskId);
        for (const a of approvals) if (a.taskId) hydrateTaskIds.add(a.taskId);
        for (const o of operations) if (o.taskId) hydrateTaskIds.add(o.taskId);

        const loadedTasks = (await Promise.all([...hydrateTaskIds].map((id) => tasksPort.getTask(ctx, id))))
          .filter((t): t is TaskRecord => t !== undefined)
          .sort((a, b) =>
            a.updatedAt > b.updatedAt ? -1 : a.updatedAt < b.updatedAt ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0
          );

        // Reuse already-fetched approvals & operations (zero duplicate queries).
        const waiting = await loadWaitingView(ctx, {
          approvals,
          operations,
          hydratedTasks: loadedTasks,
        });
        const tasks = loadedTasks.slice(0, limit);
        const totalKnownTaskIds = new Set<string>(latestByTask.keys());
        for (const t of loadedTasks) totalKnownTaskIds.add(t.id);
        const feedbackCount = runs.reduce((acc, r) => acc + r.feedback.up + r.feedback.down, 0);
        const openProposals = allProposals.filter((p) => isOpenProposalState(p.state)).length;
        const proposals = [...allProposals]
          .sort((a, b) => (a.updatedAt > b.updatedAt ? -1 : a.updatedAt < b.updatedAt ? 1 : a.id < b.id ? -1 : 1))
          .slice(0, limit);
        const releases = [...allReleases]
          .sort((a, b) => (a.updatedAt > b.updatedAt ? -1 : a.updatedAt < b.updatedAt ? 1 : b.version - a.version))
          .slice(0, limit);

        return {
          tenantId: ctx.tenantId,
          generatedAt: ctx.nowIso(),
          counts: {
            tasks: Math.max(loadedTasks.length, totalKnownTaskIds.size),
            waitingApprovals: waiting.approvals.length,
            openOperations: waiting.operations.length,
            waitingTasks: waiting.waitingTasks.length,
            goals: goals.length,
            runs: runs.length,
            feedback: feedbackCount,
            openProposals,
            releases: allReleases.length,
            auditEntries: audit?.entryCount ?? 0,
          },
          tasks,
          recentActivity,
          goals,
          runs,
          sessions,
          waiting,
          proposals,
          releases,
          ...(audit !== undefined ? { audit } : {}),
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

      async getTaskTree(
        ctx: RuntimeContext,
        rootTaskId: string,
        options?: WorkspaceTaskTreeOptions
      ): Promise<WorkspaceTaskTree | undefined> {
        const rawMaxDepth = options?.maxDepth ?? DEFAULT_TREE_MAX_DEPTH;
        if (!Number.isInteger(rawMaxDepth) || rawMaxDepth < 0) {
          throw new Error(`getTaskTree maxDepth must be a non-negative integer, got ${String(rawMaxDepth)}.`);
        }
        const maxDepth = Math.min(rawMaxDepth, LIMIT_TREE_MAX_DEPTH);

        const rawMaxNodes = options?.maxNodes ?? DEFAULT_TREE_MAX_NODES;
        if (!Number.isInteger(rawMaxNodes) || rawMaxNodes < 1) {
          throw new Error(`getTaskTree maxNodes must be a positive integer, got ${String(rawMaxNodes)}.`);
        }
        const maxNodes = Math.min(rawMaxNodes, LIMIT_TREE_MAX_NODES);

        const detail = options?.detail ?? 'status';
        if (detail !== 'status' && detail !== 'full') {
          throw new Error(`getTaskTree detail must be "status" or "full", got ${String(detail)}.`);
        }

        const tasksPort = handles.requirePort<TasksPort>(TASKS_PORT);
        const rootTask = await tasksPort.getTask(ctx, rootTaskId);
        if (!rootTask) return undefined;

        const delegationPort = handles.getPort<DelegationPort>(DELEGATION_PORT);
        const artifactsPort = detail === 'full' ? handles.getPort<ArtifactsPort>(ARTIFACTS_PORT) : undefined;
        const blackboardPort = detail === 'full' ? handles.getPort<BlackboardPort>(BLACKBOARD_PORT) : undefined;
        const diagnosticsPort = detail === 'full' ? handles.getPort<DiagnosticsPort>(DIAGNOSTICS_PORT) : undefined;
        const defectSeverityById = new Map<string, DefectSeverity>();
        if (diagnosticsPort?.listDefectDefinitions) {
          const defs = await diagnosticsPort.listDefectDefinitions(ctx);
          for (const def of defs) defectSeverityById.set(def.id, def.severity);
        }

        const queue: Array<{ task: TaskRecord; parentTaskId?: string; depth: number }> = [
          { task: rootTask, depth: 0 },
        ];
        const visited = new Set<string>([rootTask.id]);
        const nodes: WorkspaceTaskTreeNode[] = [];
        let truncated = false;

        while (queue.length > 0) {
          const entry = queue.shift()!;
          const { task, parentTaskId, depth } = entry;

          let usage: RunUsageSummary | undefined;
          let artifacts: readonly WorkspaceTaskTreeArtifactSummary[] | undefined;
          let leases: Awaited<ReturnType<BlackboardPort['listLeases']>> | undefined;
          let defects: readonly WorkspaceTaskTreeDefectTag[] | undefined;

          if (detail === 'full') {
            const [run, artifactRecords, leaseRecords, defectRecords] = await Promise.all([
              task.activeRunId ? tasksPort.getRun(ctx, task.activeRunId) : Promise.resolve(undefined),
              artifactsPort
                ? artifactsPort.listArtifacts(ctx, { taskId: task.id, limit: TREE_NODE_ENRICH_LIMIT })
                : Promise.resolve(undefined),
              blackboardPort
                ? blackboardPort.listLeases(ctx, { holderTaskId: task.id, limit: TREE_NODE_ENRICH_LIMIT })
                : Promise.resolve(undefined),
              task.activeRunId && diagnosticsPort?.listRunDefects
                ? diagnosticsPort.listRunDefects(ctx, { runId: task.activeRunId, limit: TREE_NODE_ENRICH_LIMIT })
                : Promise.resolve(undefined),
            ]);
            // Project checkpoint.usage strictly — never expose run.checkpoint.executorState.
            usage = projectUsage(run?.checkpoint?.usage);
            if (artifactRecords !== undefined) {
              artifacts = artifactRecords.map(projectArtifactSummary);
            }
            if (leaseRecords !== undefined) {
              leases = leaseRecords;
            }
            if (defectRecords !== undefined) {
              defects = defectRecords.map((d) => ({
                defectId: d.defectId,
                severity: defectSeverityById.get(d.defectId) ?? 'medium',
                source: d.source,
              }));
            }
          }

          nodes.push({
            taskId: task.id,
            ...(parentTaskId !== undefined ? { parentTaskId } : {}),
            depth,
            status: task.status,
            ...(task.haltCode !== undefined ? { haltCode: task.haltCode } : {}),
            ...(task.workerRole !== undefined ? { workerRole: task.workerRole } : {}),
            ...(task.agentDefId !== undefined ? { agentDefId: task.agentDefId } : {}),
            ...(task.actorId !== undefined ? { actorId: task.actorId } : {}),
            ...(task.activeRunId !== undefined ? { activeRunId: task.activeRunId } : {}),
            createdAt: task.createdAt,
            updatedAt: task.updatedAt,
            ...(usage !== undefined ? { usage } : {}),
            ...(artifacts !== undefined ? { artifacts } : {}),
            ...(leases !== undefined ? { leases } : {}),
            ...(defects !== undefined ? { defects } : {}),
          });

          if (!delegationPort) continue;

          const remainingSlots = maxNodes - (nodes.length + queue.length);
          if (depth >= maxDepth || remainingSlots <= 0) {
            const peek = await delegationPort.listForParent(ctx, task.id, { limit: 1 });
            if (peek.length > 0) truncated = true;
            continue;
          }

          const children = await delegationPort.listForParent(ctx, task.id, { limit: remainingSlots + 1 });
          for (const child of children) {
            if (visited.has(child.childTaskId)) continue;
            if (nodes.length + queue.length >= maxNodes) {
              truncated = true;
              break;
            }
            const childTask = await tasksPort.getTask(ctx, child.childTaskId);
            if (!childTask) continue;
            visited.add(childTask.id);
            queue.push({ task: childTask, parentTaskId: task.id, depth: depth + 1 });
          }
        }

        return {
          rootTaskId: rootTask.id,
          nodes,
          truncated,
        };
      },

      async getRunView(ctx: RuntimeContext, runId: string): Promise<WorkspaceRunView | undefined> {
        const tasksPort = handles.requirePort<TasksPort>(TASKS_PORT);
        const diagnosticsPort = handles.getPort<DiagnosticsPort>(DIAGNOSTICS_PORT);
        // review #2: context-first; the kernel binds the span query to the caller's tenant.
        const telemetryEngine = handles.getPort<TelemetryKitPort>(TELEMETRY_PORT);
        const spansAvailable = Boolean(telemetryEngine && typeof telemetryEngine.readSpans === 'function');

        const [run, summary, feedback, spans] = await Promise.all([
          tasksPort.getRun(ctx, runId),
          diagnosticsPort ? diagnosticsPort.getRun(ctx, runId) : Promise.resolve(undefined),
          diagnosticsPort ? diagnosticsPort.listFeedback(ctx, runId) : Promise.resolve([]),
          spansAvailable
            ? Promise.resolve(telemetryEngine!.readSpans!(ctx, { tenantId: ctx.tenantId, runId }))
            : Promise.resolve([] as readonly TelemetrySpan[]),
        ]);

        if (!run && !summary && spans.length === 0 && feedback.length === 0) {
          return undefined;
        }

        const taskId = run?.taskId ?? summary?.taskId;
        const traceId = summary?.traceId ?? spans[0]?.traceId;
        const [task, activity] = taskId
          ? await Promise.all([tasksPort.getTask(ctx, taskId), loadTaskActivity(ctx, taskId)])
          : [undefined, [] as readonly WorkspaceTaskActivityRecord[]];

        return {
          runId,
          ...(taskId !== undefined ? { taskId } : {}),
          ...(traceId !== undefined ? { traceId } : {}),
          tenantId: ctx.tenantId,
          ...(task !== undefined ? { task } : {}),
          ...(run !== undefined ? { run } : {}),
          ...(summary !== undefined ? { summary } : {}),
          feedback,
          spans,
          spansAvailable,
          activity,
        };
      },

      async getWaitingView(ctx: RuntimeContext): Promise<WorkspaceWaitingView> {
        return loadWaitingView(ctx);
      },

      async pruneActivity(ctx: RuntimeContext, options: { readonly beforeIso: string }): Promise<PruneActivityResult> {
        const cutoffMs = Date.parse(options.beforeIso);
        if (!Number.isFinite(cutoffMs)) {
          throw new Error(`Invalid beforeIso timestamp "${options.beforeIso}".`);
        }
        const store = handles.storeFor(ctx);
        const docs = await store.query<WorkspaceTaskActivityRecord>(ACTIVITY_COLLECTION, {
          index: 'by_tenant',
          values: [ctx.tenantId],
        });
        const toDelete = docs.filter((doc) => {
          const ts = Date.parse(doc.data.occurredAt);
          return Number.isFinite(ts) && ts < cutoffMs;
        });
        if (toDelete.length > 0) {
          await store.commit({
            writes: toDelete.map((doc) => ({
              kind: 'delete' as const,
              collection: ACTIVITY_COLLECTION,
              id: doc.id,
              expectedVersion: doc.version,
            })),
          });
        }
        return { removed: toDelete.length, kept: docs.length - toDelete.length };
      },

      async renderSnapshotHtml(_ctx: RuntimeContext, snapshot: WorkspaceSnapshot): Promise<string> {
        const tenant = escapeHtml(snapshot.tenantId);
        const generated = escapeHtml(snapshot.generatedAt);
        const taskRows = snapshot.tasks
          .map(
            (t) =>
              `<tr><td><a href="/tasks/${escapeHtml(encodeURIComponent(t.id))}">${escapeHtml(t.id)}</a></td><td>${escapeHtml(t.status)}</td><td>${escapeHtml(t.prompt)}</td></tr>`
          )
          .join('');
        const runRows = snapshot.runs
          .map(
            (r) =>
              `<tr><td><a href="/workspace/runs/${escapeHtml(encodeURIComponent(r.runId))}">${escapeHtml(r.runId)}</a></td><td>${escapeHtml(r.status)}</td><td>${escapeHtml(r.category)}</td><td>${r.feedback.up}/${r.feedback.down}</td></tr>`
          )
          .join('');
        const waitingRows = [
          ...snapshot.waiting.approvals.map(
            (a) =>
              `<li>approval <a href="/approvals/${escapeHtml(encodeURIComponent(a.id))}">${escapeHtml(a.id)}</a>: ${escapeHtml(a.toolName)} (${escapeHtml(a.status)}) · POST <code>/approvals/${escapeHtml(encodeURIComponent(a.id))}/decide</code></li>`
          ),
          ...snapshot.waiting.operations.map(
            (o) =>
              `<li>operation ${escapeHtml(o.opKey)}: ${escapeHtml(o.toolName)} (${escapeHtml(o.status)}) · POST <code>/operations/${escapeHtml(encodeURIComponent(o.opKey))}/reconcile</code></li>`
          ),
        ].join('');
        const proposalRows = snapshot.proposals
          .map((p) => {
            const verdict = p.verdict ? `${p.verdict.passed ? 'PASS' : 'FAIL'} (${p.verdict.suite})` : 'pending';
            const actions = [
              `POST /proposals/${encodeURIComponent(p.id)}/reject`,
              ...(p.releaseId ? [`POST /releases/${encodeURIComponent(p.releaseId)}/promote`] : []),
            ]
              .map((act) => `<code>${escapeHtml(act)}</code>`)
              .join(' · ');
            return `<tr><td><a href="/proposals/${escapeHtml(encodeURIComponent(p.id))}">${escapeHtml(p.id)}</a></td><td>${escapeHtml(p.agentDefName)}@v${p.baseVersion}</td><td>${escapeHtml(p.state)}</td><td>${escapeHtml(verdict)}</td><td>${actions}</td></tr>`;
          })
          .join('');
        const releaseRows = snapshot.releases
          .map((r) => {
            const gate = r.gate ? `${r.gate.passed ? 'PASS' : 'FAIL'} (${r.gate.suite})` : '—';
            const action =
              r.state === 'active'
                ? `POST /releases/rollback`
                : `POST /releases/${encodeURIComponent(r.id)}/promote`;
            return `<tr><td><a href="/releases/${escapeHtml(encodeURIComponent(r.id))}">${escapeHtml(r.id)}</a></td><td>${escapeHtml(r.name)}@v${r.version}</td><td>${escapeHtml(r.state)}</td><td>${escapeHtml(r.agentDefId)}</td><td>${escapeHtml(gate)}</td><td><code>${escapeHtml(action)}</code></td></tr>`;
          })
          .join('');
        const auditSummary = snapshot.audit
          ? `<p>Chain: <strong>${snapshot.audit.verified ? (snapshot.audit.chainValid ? 'VALID' : 'BROKEN') : 'UNVERIFIED'}</strong> · Entries: ${snapshot.audit.entryCount}` +
            (snapshot.audit.latestAnchor
              ? ` · Anchor: <code>${snapshot.audit.latestAnchor.seq}:${escapeHtml(snapshot.audit.latestAnchor.hash)}</code>`
              : '') +
            (snapshot.audit.brokenAtSeq !== undefined
              ? ` · Broken at seq ${snapshot.audit.brokenAtSeq}${snapshot.audit.reason ? ` (${escapeHtml(snapshot.audit.reason)})` : ''}`
              : '') +
            ` · <a href="/audit/verify">Verify</a> · <a href="/audit/anchor">Anchor</a></p>`
          : '<p>Audit ledger not loaded.</p>';

        return [
          '<!doctype html>',
          '<html lang="en">',
          '<head><meta charset="utf-8"><title>Neusym Workspace View</title></head>',
          '<body>',
          '<main data-view="workspace-ui">',
          `<h1>Workspace ${tenant}</h1>`,
          `<p>Generated at ${generated}</p>`,
          `<section data-section="counts">Tasks: ${snapshot.counts.tasks} | Runs: ${snapshot.counts.runs} | Waiting Approvals: ${snapshot.counts.waitingApprovals} | Open Operations: ${snapshot.counts.openOperations} | Goals: ${snapshot.counts.goals} | Open Proposals: ${snapshot.counts.openProposals} | Releases: ${snapshot.counts.releases} | Audit Entries: ${snapshot.counts.auditEntries}</section>`,
          `<section data-section="tasks"><h2>Tasks</h2><table><thead><tr><th>ID</th><th>Status</th><th>Prompt</th></tr></thead><tbody>${taskRows}</tbody></table></section>`,
          `<section data-section="runs"><h2>Runs</h2><table><thead><tr><th>Run</th><th>Status</th><th>Category</th><th>Feedback</th></tr></thead><tbody>${runRows}</tbody></table></section>`,
          `<section data-section="waiting"><h2>Waiting</h2><ul>${waitingRows}</ul></section>`,
          `<section data-section="proposals"><h2>Proposals</h2><table><thead><tr><th>ID</th><th>Definition</th><th>State</th><th>Verdict</th><th>Actions</th></tr></thead><tbody>${proposalRows}</tbody></table></section>`,
          `<section data-section="releases"><h2>Releases</h2><table><thead><tr><th>ID</th><th>Release</th><th>State</th><th>Agent Def</th><th>Gate</th><th>Action</th></tr></thead><tbody>${releaseRows}</tbody></table></section>`,
          `<section data-section="audit"><h2>Audit Ledger</h2>${auditSummary}</section>`,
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
          const id = `act_${String(event.seq).padStart(16, '0')}`;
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
