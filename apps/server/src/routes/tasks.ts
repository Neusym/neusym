import {
  DELEGATION_PORT,
  type DelegationPort,
  type DisputeStatus,
  type SpawnBatchInput,
} from '@neusym/contract-delegation';
import { describeInvalidGoalLabels, type GoalCriterion, type GoalKind, GOALS_PORT, type GoalsPort, type GoalStatus } from '@neusym/contract-goals';
import {
  type CreatePlanInput,
  PLANNER_PORT,
  type PlannerPort,
  type PlanStatus,
  type PlanStepInput,
  type RevisePlanInput,
} from '@neusym/contract-planner';
import {
  isTaskStatus,
  isTerminalTaskStatus,
  type ListTasksFilter,
  TASK_CREATE_REFUSAL_CODES,
  type TaskAcceptanceCriterion,
  TASKS_PORT,
  type TasksPort,
  type TaskStatus,
  WORKER_ROLE_RE,
} from '@neusym/contract-tasks';
import { WORKSPACE_UI_PORT, type WorkspaceTaskTreeNode, type WorkspaceUiPort } from '@neusym/contract-workspace-ui';
import type {
  SignalResolvedResponse,
  TaskCreatedResponse,
  TaskListResponse,
  TaskResponse,
} from '@neusym/lib-server-protocol';
import { admitOrCreateTask, TaskAdmissionRejectedError } from '@neusym/operator';
import {
  headerValue,
  HttpError,
  parseBoundedIntParam,
  parseJsonBody,
  readRawBody,
  SECURITY_HEADERS,
  sendJson,
} from '../http.js';
import { apiSourceOf, type RouteHandlers, type RouteScope } from './scope.js';

const VALID_GOAL_STATUSES: ReadonlySet<GoalStatus> = new Set(['active', 'achieved', 'paused', 'cancelled']);

const VALID_PLAN_STATUSES: ReadonlySet<PlanStatus> = new Set(['active', 'paused', 'completed', 'cancelled']);

/** Every prompt a task-creating body carries (plan steps, delegation items) obeys the task prompt cap. */
function assertPromptsWithinLimit(items: unknown, maxChars: number, code: string, label: string): void {
  if (!Array.isArray(items)) return;
  for (const item of items) {
    const prompt = (item as { prompt?: unknown } | null)?.prompt;
    if (typeof prompt === 'string' && prompt.length > maxChars) {
      throw new HttpError(400, code, `${label} prompt exceeds maximum allowed length of ${maxChars} characters.`);
    }
  }
}

/**
 * The routes of the work itself: tasks (created through intake@1 when it is bound, and run within
 * `syncRunWaitMs`), the workspace cockpit views, goals, plans and delegations.
 */
export function createTaskRoutes(scope: RouteScope) {
  const { kernel, ids, maxBodyBytes, maxPromptChars, apiProducers, makeContext, bindSessionId, isPrivilegedPrincipal, awaitRun, sendRunGoingOn } = scope;
  return {
    'tasks.list': async ({ principal, req, res, parsedUrl }) => {
      const tasks = kernel.getPort<TasksPort>(TASKS_PORT);
      if (!tasks?.listTasks) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${TASKS_PORT}" does not support listing tasks.`);
      const statusRaw = parsedUrl.searchParams.get('status')?.trim();
      let status: TaskStatus | undefined;
      if (statusRaw !== undefined && statusRaw.length > 0) {
        if (!isTaskStatus(statusRaw)) {
          throw new HttpError(400, 'INVALID_TASK', `Invalid task status "${statusRaw}".`);
        }
        status = statusRaw;
      }
      const workerRoleParam = parsedUrl.searchParams.get('workerRole')?.trim();
      if (workerRoleParam !== undefined && workerRoleParam.length > 0 && !WORKER_ROLE_RE.test(workerRoleParam)) {
        throw new HttpError(
          400,
          'INVALID_WORKER_ROLE',
          `Task workerRole ${JSON.stringify(workerRoleParam)} must match ${WORKER_ROLE_RE.source}.`
        );
      }
      const limitRaw = parsedUrl.searchParams.get('limit');
      let limit: number | undefined;
      if (limitRaw !== null && limitRaw.length > 0) {
        if (!/^\d+$/.test(limitRaw)) {
          throw new HttpError(400, 'INVALID_URL', 'Query parameter "limit" must be a positive integer.');
        }
        const parsedLimit = Number(limitRaw);
        if (!Number.isSafeInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 200) {
          throw new HttpError(400, 'INVALID_URL', 'Query parameter "limit" must be between 1 and 200.');
        }
        limit = parsedLimit;
      }
      const privileged = isPrivilegedPrincipal(principal);
      const requestedActorId = parsedUrl.searchParams.get('actorId')?.trim() || undefined;
      if (!privileged && requestedActorId !== undefined && requestedActorId !== principal.actorId) {
        throw new HttpError(403, 'FORBIDDEN', `Actor "${principal.actorId}" cannot list another actor's tasks.`);
      }
      const goalId = parsedUrl.searchParams.get('goalId')?.trim() || undefined;
      const afterId = parsedUrl.searchParams.get('afterId')?.trim() || undefined;
      const includeTrials = privileged && parsedUrl.searchParams.get('includeTrials') === 'true';
      // Held-out replay tasks (shadow mode) hold evaluation cases: only an operator may list them.
      const includeShadow = principal.roles.includes('operator') && parsedUrl.searchParams.get('includeShadow') === 'true';
      const filter: ListTasksFilter = {
        ...(status !== undefined ? { status } : {}),
        ...(goalId ? { goalId } : {}),
        ...(workerRoleParam ? { workerRole: workerRoleParam } : {}),
        ...(privileged ? (requestedActorId ? { actorId: requestedActorId } : {}) : { actorId: principal.actorId }),
        ...(includeTrials ? { includeTrials: true } : {}),
        ...(includeShadow ? { includeShadow: true } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(afterId ? { afterId } : {}),
      };
      const list = await tasks.listTasks(makeContext(principal, req), filter);
      sendJson(res, 200, { tasks: list } satisfies TaskListResponse);
      return;
    },

    'tasks.create': async ({ principal, req, res }) => {
      const tasks = kernel.getPort<TasksPort>(TASKS_PORT);
      if (!tasks) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${TASKS_PORT}" is not loaded.`);
      const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
      if (typeof body.prompt !== 'string' || body.prompt.trim().length === 0) {
        throw new HttpError(400, 'INVALID_TASK', 'Task prompt must be a non-empty string.');
      }
      if (body.prompt.length > maxPromptChars) {
        throw new HttpError(
          400,
          'INVALID_TASK',
          `Task prompt exceeds maximum allowed length of ${maxPromptChars} characters.`
        );
      }
      let workerRole: string | undefined;
      if (body.workerRole !== undefined) {
        if (typeof body.workerRole !== 'string' || !WORKER_ROLE_RE.test(body.workerRole)) {
          throw new HttpError(
            400,
            'INVALID_WORKER_ROLE',
            `Task workerRole ${JSON.stringify(body.workerRole)} must match ${WORKER_ROLE_RE.source}.`
          );
        }
        workerRole = body.workerRole;
      }
      let agentDefId: string | undefined;
      if (body.agentDefId !== undefined) {
        if (typeof body.agentDefId !== 'string' || body.agentDefId.trim().length === 0) {
          throw new HttpError(400, 'INVALID_TASK', 'Task agentDefId must be a non-empty string when provided.');
        }
        agentDefId = body.agentDefId.trim();
      }
      // The agent by name, resolved when each run starts; tasks@1 refuses a task with both.
      let agentDefName: string | undefined;
      if (body.agentDefName !== undefined) {
        if (typeof body.agentDefName !== 'string' || body.agentDefName.trim().length === 0) {
          throw new HttpError(400, 'INVALID_TASK', 'Task agentDefName must be a non-empty string when provided.');
        }
        agentDefName = body.agentDefName.trim();
      }
      let procedureInput: Record<string, unknown> | undefined;
      if (body.procedureInput !== undefined) {
        if (body.procedureInput === null || typeof body.procedureInput !== 'object' || Array.isArray(body.procedureInput)) {
          throw new HttpError(400, 'INVALID_TASK', 'Task procedureInput must be a JSON object when provided.');
        }
        procedureInput = body.procedureInput as Record<string, unknown>;
      }
      let acceptanceCriteria: readonly TaskAcceptanceCriterion[] | undefined;
      if (body.acceptanceCriteria !== undefined) {
        if (!Array.isArray(body.acceptanceCriteria)) {
          throw new HttpError(400, 'INVALID_TASK', 'Task acceptanceCriteria must be an array when provided.');
        }
        acceptanceCriteria = body.acceptanceCriteria as readonly TaskAcceptanceCriterion[];
      }
      let scopeId: string | undefined;
      if (body.scopeId !== undefined) {
        if (!isPrivilegedPrincipal(principal)) {
          throw new HttpError(403, 'FORBIDDEN', 'Only operators or approvers may specify a custom task scopeId.');
        }
        if (typeof body.scopeId !== 'string' || body.scopeId.trim().length === 0) {
          throw new HttpError(400, 'INVALID_TASK', 'Task scopeId must be a non-empty string when provided.');
        }
        scopeId = body.scopeId.trim();
      }
      const requestedSession =
        (typeof body.sessionId === 'string' ? body.sessionId : undefined) ?? headerValue(req, 'x-session-id');
      const session = await bindSessionId(principal, requestedSession);
      const sessionId = session.sessionId;
      const ctx = makeContext(principal, req, { sessionId });

      // Through intake@1 when it is bound (its producer check, admission guards and context
      // stamping apply, as to every other task source), as the caller's own `api:` producer;
      // through tasks@1 otherwise.
      let created: Awaited<ReturnType<TasksPort['createTask']>>;
      try {
        ({ task: created } = await admitOrCreateTask(
          kernel,
          ctx,
          {
            prompt: body.prompt,
            ...(typeof body.goalId === 'string' ? { goalId: body.goalId } : {}),
            ...(scopeId !== undefined ? { scopeId } : {}),
            ...(workerRole !== undefined ? { workerRole } : {}),
            ...(agentDefId !== undefined ? { agentDefId } : {}),
            ...(agentDefName !== undefined ? { agentDefName } : {}),
            ...(procedureInput !== undefined ? { procedureInput } : {}),
            ...(acceptanceCriteria !== undefined ? { acceptanceCriteria } : {}),
          },
          { producer: apiProducers.producer(apiSourceOf(principal)), ids }
        ));
      } catch (err) {
        session.release();
        // A refused task input keeps tasks@1's code and status (mapDomainError); any other refusal
        // is intake's (a guard, its rate limit, UNTRUSTED_SCOPE_ID), a 403 as on POST /events/ingest.
        if (err instanceof TaskAdmissionRejectedError && !TASK_CREATE_REFUSAL_CODES.includes(err.code)) {
          throw new HttpError(403, err.code, err.reason ?? 'Intake did not admit the task.');
        }
        throw err;
      }
      session.confirm();
      let task = created;
      if (body.run === true) {
        const ran = await awaitRun(req, tasks.runTask(ctx, created.id));
        if (ran === undefined) {
          await sendRunGoingOn(res, tasks, ctx, created.id, { sessionId });
          return;
        }
        task = ran;
      }
      await kernel.settleEvents();
      sendJson(res, 201, { task, sessionId } satisfies TaskCreatedResponse);
      return;
    },

    'tasks.get': async ({ principal, req, res, params }) => {
      const tasks = kernel.getPort<TasksPort>(TASKS_PORT);
      if (!tasks) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${TASKS_PORT}" is not loaded.`);
      const ctx = makeContext(principal, req);
      const task = await tasks.getTask(ctx, params.id!);
      // A held-out replay task (shadow mode) is shown to operators only, as in GET /tasks.
      if (!task || ((task.mode ?? 'live') !== 'live' && !principal.roles.includes('operator'))) {
        throw new HttpError(404, 'TASK_NOT_FOUND', `Task "${params.id}" was not found.`);
      }
      if (!isPrivilegedPrincipal(principal) && task.actorId !== principal.actorId) {
        throw new HttpError(403, 'FORBIDDEN', `Actor "${principal.actorId}" cannot read another actor's task.`);
      }
      sendJson(res, 200, { task });
      return;
    },

    'tasks.run': async ({ principal, req, res, params }) => {
      const tasks = kernel.getPort<TasksPort>(TASKS_PORT);
      if (!tasks) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${TASKS_PORT}" is not loaded.`);
      const lookupCtx = makeContext(principal, req);
      const existing = await tasks.getTask(lookupCtx, params.id!);
      if (!existing) throw new HttpError(404, 'TASK_NOT_FOUND', `Task "${params.id}" was not found.`);
      if (!isPrivilegedPrincipal(principal) && existing.actorId !== principal.actorId) {
        throw new HttpError(403, 'FORBIDDEN', `Actor "${principal.actorId}" cannot run another actor's task.`);
      }
      // Run under the task's own actor (mirroring worker-pool) so an operator triggering a
      // client's task neither hits TASK_ACTOR_MISMATCH nor escalates the task's permissions.
      const runCtx =
        existing.actorId !== lookupCtx.actorId
          ? makeContext(principal, req, { actorId: existing.actorId ?? null })
          : lookupCtx;
      const task = await awaitRun(req, tasks.runTask(runCtx, params.id!));
      if (task === undefined) {
        await sendRunGoingOn(res, tasks, lookupCtx, params.id!);
        return;
      }
      await kernel.settleEvents();
      sendJson(res, 200, { task } satisfies TaskResponse);
      return;
    },

    'signals.resolve': async ({ principal, req, res }) => {
      const tasks = kernel.getPort<TasksPort>(TASKS_PORT);
      if (!tasks?.resolveExternalSignal) {
        throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${TASKS_PORT}" does not support resolving external signals.`);
      }
      const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
      for (const field of ['kind', 'ref', 'resolutionId'] as const) {
        if (typeof body[field] !== 'string') throw new HttpError(400, 'INVALID_SIGNAL', `Field "${field}" must be a string.`);
      }
      if (body.taskId !== undefined && typeof body.taskId !== 'string') {
        throw new HttpError(400, 'INVALID_SIGNAL', 'Field "taskId" must be a string when provided.');
      }
      const ctx = makeContext(principal, req);
      const resolved = await tasks.resolveExternalSignal(ctx, {
        kind: body.kind as string,
        ref: body.ref as string,
        resolutionId: body.resolutionId as string,
        ...(typeof body.taskId === 'string' ? { taskId: body.taskId } : {}),
      });
      // The tasks kit's own listener wakes the waiting tasks; settle it before answering.
      await kernel.settleEvents();
      sendJson(res, resolved.duplicate ? 200 : 201, resolved satisfies SignalResolvedResponse);
      return;
    },

    'tasks.cancel': async ({ principal, req, res, params }) => {
      const tasks = kernel.getPort<TasksPort>(TASKS_PORT);
      if (!tasks) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${TASKS_PORT}" is not loaded.`);
      const rawBody = await readRawBody(req, maxBodyBytes);
      const body = rawBody.trim().length > 0 ? parseJsonBody(rawBody) : {};
      if (body.reason !== undefined && typeof body.reason !== 'string') {
        throw new HttpError(400, 'INVALID_TASK', 'Field "reason" must be a string when provided.');
      }
      const ctx = makeContext(principal, req);
      const existing = await tasks.getTask(ctx, params.id!);
      if (!existing) throw new HttpError(404, 'TASK_NOT_FOUND', `Task "${params.id}" was not found.`);
      if (!isPrivilegedPrincipal(principal) && existing.actorId !== principal.actorId) {
        throw new HttpError(403, 'FORBIDDEN', `Actor "${principal.actorId}" cannot cancel another actor's task.`);
      }
      if (isTerminalTaskStatus(existing.status)) {
        throw new HttpError(
          409,
          'TASK_ALREADY_TERMINAL',
          `Task "${params.id}" is already in terminal status "${existing.status}".`
        );
      }
      const reason =
        typeof body.reason === 'string' && body.reason.trim().length > 0
          ? body.reason.trim().slice(0, 500)
          : `Cancelled by ${principal.actorId}.`;
      const task = await tasks.transitionTask(ctx, params.id!, 'halted', {
        haltCode: 'TASK_CANCELLED',
        haltReason: reason,
      });
      await kernel.settleEvents();
      sendJson(res, 200, { task } satisfies TaskResponse);
      return;
    },

    'workspace.snapshot': async ({ principal, req, res, parsedUrl }) => {
      const ui = kernel.getPort<WorkspaceUiPort>(WORKSPACE_UI_PORT);
      if (!ui) {
        throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${WORKSPACE_UI_PORT}" is not loaded.`);
      }
      const ctx = makeContext(principal, req);
      const limitRaw = parsedUrl.searchParams.get('limit');
      const limit = limitRaw && /^\d+$/.test(limitRaw) ? Number(limitRaw) : undefined;
      const verifyAudit = parsedUrl.searchParams.get('verifyAudit') === 'true';
      const snapshot = await ui.getWorkspaceSnapshot(ctx, {
        ...(limit !== undefined ? { limit } : {}),
        ...(verifyAudit ? { verifyAudit: true } : {}),
      });
      if (parsedUrl.searchParams.get('format') === 'html') {
        const html = await ui.renderSnapshotHtml(ctx, snapshot);
        res.writeHead(200, {
          ...SECURITY_HEADERS,
          'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
          'content-type': 'text/html; charset=utf-8',
          'content-length': Buffer.byteLength(html, 'utf8'),
        });
        res.end(html);
        return;
      }
      sendJson(res, 200, snapshot);
      return;
    },

    'workspace.run': async ({ principal, req, res, params }) => {
      const ui = kernel.getPort<WorkspaceUiPort>(WORKSPACE_UI_PORT);
      if (!ui) {
        throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${WORKSPACE_UI_PORT}" is not loaded.`);
      }
      const ctx = makeContext(principal, req);
      const view = await ui.getRunView(ctx, params.id!);
      if (!view) {
        throw new HttpError(404, 'RUN_NOT_FOUND', `Run "${params.id}" was not found.`);
      }
      sendJson(res, 200, view);
      return;
    },

    'workspace.task_tree': async ({ principal, req, res, parsedUrl, params }) => {
      const tasks = kernel.getPort<TasksPort>(TASKS_PORT);
      if (!tasks) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${TASKS_PORT}" is not loaded.`);
      const ui = kernel.getPort<WorkspaceUiPort>(WORKSPACE_UI_PORT);
      if (!ui || typeof ui.getTaskTree !== 'function') {
        throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${WORKSPACE_UI_PORT}" is not loaded.`);
      }
      const maxDepth = parseBoundedIntParam(parsedUrl.searchParams.get('maxDepth'), 'maxDepth', 0, 8);
      const maxNodes = parseBoundedIntParam(parsedUrl.searchParams.get('maxNodes'), 'maxNodes', 1, 1_000);

      const ctx = makeContext(principal, req);
      const rootTask = await tasks.getTask(ctx, params.id!);
      if (!rootTask) {
        throw new HttpError(404, 'TASK_NOT_FOUND', `Task "${params.id}" was not found.`);
      }
      const privileged = isPrivilegedPrincipal(principal);
      if (!privileged && rootTask.actorId !== principal.actorId) {
        throw new HttpError(403, 'FORBIDDEN', `Actor "${principal.actorId}" cannot inspect another actor's task tree.`);
      }

      const tree = await ui.getTaskTree(ctx, params.id!, {
        ...(maxDepth !== undefined ? { maxDepth } : {}),
        ...(maxNodes !== undefined ? { maxNodes } : {}),
        detail: privileged ? 'full' : 'status',
      });
      if (!tree) {
        throw new HttpError(404, 'TASK_NOT_FOUND', `Task "${params.id}" was not found.`);
      }

      if (privileged) {
        sendJson(res, 200, tree);
        return;
      }

      const keptIds = new Set<string>();
      const visibleNodes: WorkspaceTaskTreeNode[] = [];
      for (const node of tree.nodes) {
        if (node.depth === 0) {
          keptIds.add(node.taskId);
          visibleNodes.push(node);
          continue;
        }
        if (node.parentTaskId !== undefined && !keptIds.has(node.parentTaskId)) {
          continue;
        }
        if (node.actorId !== principal.actorId) {
          continue;
        }
        keptIds.add(node.taskId);
        visibleNodes.push(node);
      }
      sendJson(res, 200, {
        rootTaskId: tree.rootTaskId,
        nodes: visibleNodes,
        truncated: tree.truncated,
      });
      return;
    },

    // goals@1
    'goals.list': async ({ principal, req, res, parsedUrl }) => {
      const goals = kernel.getPort<GoalsPort>(GOALS_PORT);
      if (!goals) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${GOALS_PORT}" is not loaded.`);
      const statusRaw = parsedUrl.searchParams.get('status');
      if (statusRaw !== null && !VALID_GOAL_STATUSES.has(statusRaw as GoalStatus)) {
        throw new HttpError(400, 'INVALID_URL', `Invalid goal status "${statusRaw}".`);
      }
      const limit = parseBoundedIntParam(parsedUrl.searchParams.get('limit'), 'limit', 1, 500) ?? 100;
      // ?label=key=value, repeatable: goals holding every one.
      const labels: Record<string, string> = {};
      for (const pair of parsedUrl.searchParams.getAll('label')) {
        const at = pair.indexOf('=');
        if (at <= 0) throw new HttpError(400, 'INVALID_URL', `Invalid label filter "${pair}" (key=value).`);
        labels[pair.slice(0, at)] = pair.slice(at + 1);
      }
      const list = await goals.listGoals(makeContext(principal, req), {
        ...(statusRaw !== null ? { status: statusRaw as GoalStatus } : {}),
        limit,
        ...(Object.keys(labels).length > 0 ? { labels } : {}),
      });
      sendJson(res, 200, { goals: list });
      return;
    },

    'goals.create': async ({ principal, req, res }) => {
      const goals = kernel.getPort<GoalsPort>(GOALS_PORT);
      if (!goals) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${GOALS_PORT}" is not loaded.`);
      const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
      if (typeof body.title !== 'string' || body.title.trim().length === 0) {
        throw new HttpError(400, 'INVALID_GOAL', 'Goal title must be a non-empty string.');
      }
      if (body.id !== undefined && (typeof body.id !== 'string' || body.id.trim().length === 0)) {
        throw new HttpError(400, 'INVALID_GOAL', 'Goal id must be a non-empty string when provided.');
      }
      if (body.description !== undefined && typeof body.description !== 'string') {
        throw new HttpError(400, 'INVALID_GOAL', 'Goal description must be a string when provided.');
      }
      if (body.kind !== undefined && body.kind !== 'finite' && body.kind !== 'continuous') {
        throw new HttpError(400, 'INVALID_GOAL', 'Goal kind must be "finite" or "continuous".');
      }
      if (body.scope !== undefined && (body.scope === null || typeof body.scope !== 'object' || Array.isArray(body.scope))) {
        throw new HttpError(400, 'INVALID_GOAL', 'Goal scope must be an object when provided.');
      }
      if (body.acceptanceCriteria !== undefined && !Array.isArray(body.acceptanceCriteria)) {
        throw new HttpError(400, 'INVALID_GOAL', 'Goal acceptanceCriteria must be an array when provided.');
      }
      if (body.requireEvidence !== undefined && typeof body.requireEvidence !== 'boolean') {
        throw new HttpError(400, 'INVALID_GOAL', 'Goal requireEvidence must be a boolean when provided.');
      }
      if (body.labels !== undefined) {
        const invalid = describeInvalidGoalLabels(body.labels);
        if (invalid !== undefined) throw new HttpError(400, 'INVALID_GOAL', `Goal ${invalid}`);
      }
      const ctx = makeContext(principal, req);
      const goal = await goals.createGoal(ctx, {
        ...(typeof body.id === 'string' ? { id: body.id.trim() } : {}),
        title: body.title.trim(),
        ...(typeof body.description === 'string' ? { description: body.description } : {}),
        ...(body.kind !== undefined ? { kind: body.kind as GoalKind } : {}),
        ...(body.scope !== undefined ? { scope: body.scope as Record<string, unknown> } : {}),
        ...(body.acceptanceCriteria !== undefined
          ? { acceptanceCriteria: body.acceptanceCriteria as readonly GoalCriterion[] }
          : {}),
        ...(typeof body.requireEvidence === 'boolean' ? { requireEvidence: body.requireEvidence } : {}),
        ...(body.labels !== undefined ? { labels: body.labels as Record<string, string> } : {}),
      });
      await kernel.settleEvents();
      sendJson(res, 201, { goal });
      return;
    },

    'goals.get': async ({ principal, req, res, params }) => {
      const goals = kernel.getPort<GoalsPort>(GOALS_PORT);
      if (!goals) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${GOALS_PORT}" is not loaded.`);
      const goal = await goals.getGoal(makeContext(principal, req), params.id!);
      if (!goal) {
        throw new HttpError(404, 'GOAL_NOT_FOUND', `Goal "${params.id}" was not found.`);
      }
      sendJson(res, 200, { goal });
      return;
    },

    // planner@1
    'plans.list': async ({ principal, req, res, parsedUrl }) => {
      const planner = kernel.getPort<PlannerPort>(PLANNER_PORT);
      if (!planner) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${PLANNER_PORT}" is not loaded.`);
      const statusRaw = parsedUrl.searchParams.get('status');
      if (statusRaw !== null && !VALID_PLAN_STATUSES.has(statusRaw as PlanStatus)) {
        throw new HttpError(400, 'INVALID_URL', `Invalid plan status "${statusRaw}".`);
      }
      const goalId = parsedUrl.searchParams.get('goalId')?.trim() || undefined;
      const list = await planner.listPlans(makeContext(principal, req), {
        ...(statusRaw !== null ? { status: statusRaw as PlanStatus } : {}),
      });
      const filtered = goalId ? list.filter((p) => p.goalId === goalId) : list;
      sendJson(res, 200, { plans: filtered });
      return;
    },

    'plans.create': async ({ principal, req, res }) => {
      const planner = kernel.getPort<PlannerPort>(PLANNER_PORT);
      if (!planner) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${PLANNER_PORT}" is not loaded.`);
      const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
      if (typeof body.goalId !== 'string' || body.goalId.trim().length === 0) {
        throw new HttpError(400, 'INVALID_PLAN', 'Field "goalId" must be a non-empty string.');
      }
      if (body.steps !== undefined && (!Array.isArray(body.steps) || body.steps.some((s) => s === null || typeof s !== 'object' || Array.isArray(s)))) {
        throw new HttpError(400, 'INVALID_PLAN', 'Field "steps" must be an array of step objects.');
      }
      assertPromptsWithinLimit(body.steps, maxPromptChars, 'INVALID_PLAN', 'Plan step');
      // A plan's id derives from its goal, and subtask/parallelism limits are planner kit config
      // (maxSubtasksPerGoal, maxParallelSteps): refuse them rather than silently dropping them.
      if (body.id !== undefined || body.maxSubtasks !== undefined || body.maxParallelSteps !== undefined) {
        throw new HttpError(
          400,
          'INVALID_PLAN',
          'Plans take no id, maxSubtasks or maxParallelSteps; limits are planner kit config.'
        );
      }
      if (body.continueOnStepFailure !== undefined && typeof body.continueOnStepFailure !== 'boolean') {
        throw new HttpError(400, 'INVALID_PLAN', 'Field "continueOnStepFailure" must be a boolean when provided.');
      }
      const input: CreatePlanInput = {
        goalId: body.goalId.trim(),
        ...(Array.isArray(body.steps) ? { steps: body.steps as readonly PlanStepInput[] } : {}),
        ...(typeof body.checkIntervalMs === 'number' ? { checkIntervalMs: body.checkIntervalMs } : {}),
        ...(typeof body.checkPrompt === 'string' ? { checkPrompt: body.checkPrompt } : {}),
        ...(typeof body.startImmediately === 'boolean' ? { startImmediately: body.startImmediately } : {}),
        ...(body.continueOnStepFailure === true ? { continueOnStepFailure: true } : {}),
        // Checked by the planner (INVALID_PLAN): an integer 0..100, and a task urgency.
        ...(body.priority !== undefined ? { priority: body.priority as number } : {}),
        ...(body.urgency !== undefined ? { urgency: body.urgency as CreatePlanInput['urgency'] } : {}),
      };
      const plan = await planner.createPlan(makeContext(principal, req), input);
      await kernel.settleEvents();
      sendJson(res, 201, { plan });
      return;
    },

    'plans.get': async ({ principal, req, res, params }) => {
      const planner = kernel.getPort<PlannerPort>(PLANNER_PORT);
      if (!planner) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${PLANNER_PORT}" is not loaded.`);
      const plan = await planner.getPlan(makeContext(principal, req), params.id!);
      if (!plan) throw new HttpError(404, 'PLAN_NOT_FOUND', `Plan "${params.id}" was not found.`);
      sendJson(res, 200, { plan });
      return;
    },

    'plans.revise': async ({ principal, req, res, params }) => {
      const planner = kernel.getPort<PlannerPort>(PLANNER_PORT);
      if (!planner) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${PLANNER_PORT}" is not loaded.`);
      const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
      if (body.steps !== undefined && (!Array.isArray(body.steps) || body.steps.some((s) => s === null || typeof s !== 'object' || Array.isArray(s)))) {
        throw new HttpError(400, 'INVALID_PLAN', 'Field "steps" must be an array of step objects.');
      }
      assertPromptsWithinLimit(body.steps, maxPromptChars, 'INVALID_PLAN', 'Plan step');
      const ctx = makeContext(principal, req);
      const existing = await planner.getPlan(ctx, params.id!);
      if (!existing) throw new HttpError(404, 'PLAN_NOT_FOUND', `Plan "${params.id}" was not found.`);
      // RevisePlanInput carries only steps, checkIntervalMs and checkPrompt; subtask and parallelism
      // limits are planner kit config, so they are refused here rather than silently ignored.
      if (body.maxSubtasks !== undefined || body.maxParallelSteps !== undefined) {
        throw new HttpError(400, 'INVALID_PLAN', 'maxSubtasks and maxParallelSteps are planner kit config, not plan fields.');
      }
      const patch: RevisePlanInput = {
        ...(Array.isArray(body.steps) ? { steps: body.steps as readonly PlanStepInput[] } : {}),
        ...(typeof body.checkIntervalMs === 'number' ? { checkIntervalMs: body.checkIntervalMs } : {}),
        ...(typeof body.checkPrompt === 'string' ? { checkPrompt: body.checkPrompt } : {}),
      };
      const plan = await planner.revisePlan(ctx, params.id!, patch);
      await kernel.settleEvents();
      sendJson(res, 200, { plan });
      return;
    },

    'plans.status': async ({ principal, req, res, params }) => {
      const planner = kernel.getPort<PlannerPort>(PLANNER_PORT);
      if (!planner) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${PLANNER_PORT}" is not loaded.`);
      const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
      if (body.status !== 'active' && body.status !== 'paused' && body.status !== 'cancelled') {
        throw new HttpError(400, 'INVALID_PLAN', 'Plan status must be "active", "paused", or "cancelled".');
      }
      const ctx = makeContext(principal, req);
      const existing = await planner.getPlan(ctx, params.id!);
      if (!existing) throw new HttpError(404, 'PLAN_NOT_FOUND', `Plan "${params.id}" was not found.`);
      const plan = await planner.setPlanStatus(ctx, params.id!, body.status);
      await kernel.settleEvents();
      sendJson(res, 200, { plan });
      return;
    },

    // delegation@1
    'delegations.list': async ({ principal, req, res, parsedUrl }) => {
      const delegation = kernel.getPort<DelegationPort>(DELEGATION_PORT);
      if (!delegation) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${DELEGATION_PORT}" is not loaded.`);
      const id = parsedUrl.searchParams.get('id')?.trim() || undefined;
      const parentTaskId = parsedUrl.searchParams.get('parentTaskId')?.trim() || undefined;
      const childTaskId = parsedUrl.searchParams.get('childTaskId')?.trim() || undefined;
      if (!id && !parentTaskId && !childTaskId) {
        throw new HttpError(400, 'INVALID_URL', 'GET /delegations requires id, parentTaskId, or childTaskId.');
      }
      const ctx = makeContext(principal, req);
      if (id) {
        const single = await delegation.getDelegation(ctx, id);
        sendJson(res, 200, { delegations: single ? [single] : [] });
        return;
      }
      if (childTaskId) {
        const single = await delegation.getByChildTask(ctx, childTaskId);
        sendJson(res, 200, { delegations: single ? [single] : [] });
        return;
      }
      const limit = parseBoundedIntParam(parsedUrl.searchParams.get('limit'), 'limit', 1, 500);
      const afterId = parsedUrl.searchParams.get('afterId')?.trim() || undefined;
      const delegations = await delegation.listForParent(ctx, parentTaskId!, {
        ...(limit !== undefined ? { limit } : {}),
        ...(afterId !== undefined ? { afterId } : {}),
      });
      sendJson(res, 200, { delegations });
      return;
    },

    'delegations.batches.spawn': async ({ principal, req, res }) => {
      const delegation = kernel.getPort<DelegationPort>(DELEGATION_PORT);
      if (!delegation?.spawnBatch) {
        throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${DELEGATION_PORT}" does not support spawnBatch.`);
      }
      const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
      if (typeof body.parentTaskId !== 'string' || body.parentTaskId.trim().length === 0) {
        throw new HttpError(400, 'INVALID_DELEGATION', 'Field "parentTaskId" must be a non-empty string.');
      }
      if (
        !Array.isArray(body.items) ||
        body.items.length === 0 ||
        body.items.some(
          (item) =>
            item === null ||
            typeof item !== 'object' ||
            Array.isArray(item) ||
            typeof (item as Record<string, unknown>).prompt !== 'string' ||
            ((item as Record<string, unknown>).prompt as string).trim().length === 0
        )
      ) {
        throw new HttpError(
          400,
          'INVALID_DELEGATION',
          'Field "items" must be a non-empty array of delegation items with non-empty "prompt".'
        );
      }
      assertPromptsWithinLimit(body.items, maxPromptChars, 'INVALID_DELEGATION', 'Delegation item');
      const result = await delegation.spawnBatch(makeContext(principal, req), {
        parentTaskId: body.parentTaskId.trim(),
        ...(typeof body.batchKey === 'string' && body.batchKey.trim().length > 0
          ? { batchKey: body.batchKey.trim() }
          : {}),
        items: body.items as SpawnBatchInput['items'],
      });
      await kernel.settleEvents();
      sendJson(res, 201, result);
      return;
    },

    'delegations.disputes.list': async ({ principal, req, res, parsedUrl }) => {
      const delegation = kernel.getPort<DelegationPort>(DELEGATION_PORT);
      if (!delegation) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${DELEGATION_PORT}" is not loaded.`);
      const taskId = parsedUrl.searchParams.get('taskId')?.trim() || undefined;
      const statusRaw = parsedUrl.searchParams.get('status');
      if (statusRaw !== null && statusRaw !== 'open' && statusRaw !== 'resolved') {
        throw new HttpError(400, 'INVALID_URL', `Invalid dispute status "${statusRaw}".`);
      }
      const disputes = await delegation.listDisputes(makeContext(principal, req), {
        ...(taskId !== undefined ? { taskId } : {}),
        ...(statusRaw !== null ? { status: statusRaw as DisputeStatus } : {}),
      });
      sendJson(res, 200, { disputes });
      return;
    },

    'delegations.disputes.resolve': async ({ principal, req, res, params }) => {
      const delegation = kernel.getPort<DelegationPort>(DELEGATION_PORT);
      if (!delegation) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${DELEGATION_PORT}" is not loaded.`);
      const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
      if (typeof body.decision !== 'string' || body.decision.trim().length === 0) {
        throw new HttpError(400, 'INVALID_DELEGATION', 'Field "decision" must be a non-empty string.');
      }
      const ctx = makeContext(principal, req);
      const existing = await delegation.getDispute(ctx, params.id!);
      if (!existing) throw new HttpError(404, 'DISPUTE_NOT_FOUND', `Dispute "${params.id}" was not found.`);
      const dispute = await delegation.resolveDispute(ctx, {
        disputeId: params.id!,
        decision: body.decision.trim(),
        ...(typeof body.chosenAgentId === 'string' && body.chosenAgentId.trim().length > 0
          ? { chosenAgentId: body.chosenAgentId.trim() }
          : {}),
        ...(typeof body.rationale === 'string' ? { rationale: body.rationale } : {}),
      });
      await kernel.settleEvents();
      sendJson(res, 200, { dispute });
      return;
    },
  } satisfies RouteHandlers;
}
