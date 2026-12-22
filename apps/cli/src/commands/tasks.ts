// `neusym run`, `cancel` and `tasks`, and the goals and plans tasks are made for (`goals`, `plans`).

import { resolve } from 'node:path';
import { DIAGNOSTICS_PORT, type DiagnosticsPort } from '@neusym/contract-diagnostics';
import {
  GOALS_PORT,
  type CreateGoalInput,
  type GoalKind,
  type GoalStatus,
  type GoalsPort,
} from '@neusym/contract-goals';
import {
  PLANNER_PORT,
  type CreatePlanInput,
  type PlanStatus,
  type PlannerPort,
} from '@neusym/contract-planner';
import {
  isTaskStatus,
  isTerminalTaskStatus,
  TASKS_PORT,
  WORKER_ROLE_RE,
  type TaskRecord,
  type TasksPort,
} from '@neusym/contract-tasks';
import { TIMERS_PORT, type FireReport, type TimersPort } from '@neusym/contract-timers';
import { WORKERS_PORT, type WorkersPort } from '@neusym/contract-workers';
import { readConfigFile } from '@neusym/loader';
import type { BusDeliveryFailure, RuntimeContext } from '@neusym/sdk';
import { admitOrCreateTask, TaskAdmissionRejectedError } from '@neusym/operator';
import { renderDeliveryFailures, renderRun } from '../render.js';
import type { WorkspaceSession } from '../session.js';
import { type CommandResult, type ParsedArgs, one, positiveInt, requirePort, json } from './common.js';
import { MAX_WORK_ROUNDS } from './work.js';

/**
 * Fires the timers that are due, when a scheduler is loaded (`timers@1`). A timer's signal wakes the
 * task parked on it, and the woken task reaches the queue as events deliver, so this runs first.
 */
async function fireDueTimers(session: WorkspaceSession): Promise<FireReport | undefined> {
  return session.port<TimersPort>(TIMERS_PORT)?.fireDue();
}

/**
 * Creates the task: through intake when the workspace has it (admission guards run), else directly.
 * Takes the run's context, so admission and run share one trace.
 */
function parseProcedureInputArg(raw: string | undefined): Readonly<Record<string, unknown>> | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  const parsed: unknown = trimmed.startsWith('@')
    ? readConfigFile(resolve(trimmed.slice(1)))
    : (() => {
        try {
          return JSON.parse(trimmed);
        } catch {
          throw new Error('--procedure-input must be a valid JSON object or @<path.json|yaml>.');
        }
      })();
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('--procedure-input must evaluate to a plain object.');
  }
  return parsed as Readonly<Record<string, unknown>>;
}

async function createTask(
  session: WorkspaceSession,
  ctx: RuntimeContext,
  prompt: string,
  opts: {
    readonly goalId?: string;
    readonly workerRole?: string;
    readonly agentDefId?: string;
    readonly agentDefName?: string;
    readonly procedureInput?: Readonly<Record<string, unknown>>;
  } = {}
): Promise<TaskRecord> {
  requirePort<TasksPort>(session, TASKS_PORT);
  // Through intake when it is loaded (its producer check, admission guards and context stamping), as
  // the server's POST /tasks does, and through tasks@1 otherwise.
  try {
    const { task } = await admitOrCreateTask(
      session.kernel,
      ctx,
      {
        prompt,
        ...(opts.goalId !== undefined ? { goalId: opts.goalId } : {}),
        ...(opts.workerRole !== undefined ? { workerRole: opts.workerRole } : {}),
        ...(opts.agentDefId !== undefined ? { agentDefId: opts.agentDefId } : {}),
        ...(opts.agentDefName !== undefined ? { agentDefName: opts.agentDefName } : {}),
        ...(opts.procedureInput !== undefined ? { procedureInput: opts.procedureInput } : {}),
      },
      { producer: session.taskProducer, ids: { next: (prefix) => ctx.nextId(prefix) }, eventId: ctx.nextId('cli-event') }
    );
    return task;
  } catch (err) {
    // What intake answered: its code (tasks@1's, when that refused the task input) and its reason.
    if (err instanceof TaskAdmissionRejectedError) {
      const why = (err.reason ?? err.status).replace(/\.+$/, '');
      throw Object.assign(new Error(`Intake did not admit the prompt (${err.code}): ${why}.`, { cause: err }), {
        code: err.code,
        status: err.status,
      });
    }
    throw err;
  }
}

/** `neusym run <dir> <prompt...> [--session <id>] [--resume <taskId>] [--agent-def <id> | --agent <name>] [--role <r>] [--goal <id>] [--procedure-input <json|@path>] [--full] [--json]` */
export async function runTask(session: WorkspaceSession, args: ParsedArgs): Promise<CommandResult> {
  const tasks = requirePort<TasksPort>(session, TASKS_PORT);
  const resume = one(args, 'resume');
  const prompt = args.positionals.join(' ').trim();
  if (resume === undefined && prompt === '') throw new Error('Give a prompt to run, or --resume <taskId>.');
  const workerRole = one(args, 'role');
  if (workerRole !== undefined && !WORKER_ROLE_RE.test(workerRole)) {
    throw new Error(`--role "${workerRole}" must match ${WORKER_ROLE_RE.source}.`);
  }
  const agentDefId = one(args, 'agent-def');
  if (agentDefId !== undefined && agentDefId.trim().length === 0) {
    throw new Error('--agent-def must be a non-empty string.');
  }
  // `--agent <name>`: the task runs that name's active definition (or its canary's) when it starts.
  const agentDefName = one(args, 'agent');
  if (agentDefName !== undefined && agentDefName.trim().length === 0) {
    throw new Error('--agent must be a non-empty string.');
  }
  if (agentDefId !== undefined && agentDefName !== undefined) {
    throw new Error('Give --agent-def <id> or --agent <name>, not both.');
  }
  const goalId = one(args, 'goal');
  if (goalId !== undefined && goalId.trim().length === 0) {
    throw new Error('--goal must be a non-empty string.');
  }
  const procedureInput = parseProcedureInputArg(one(args, 'procedure-input'));
  if (resume !== undefined && procedureInput !== undefined) {
    throw new Error('--procedure-input cannot be combined with --resume.');
  }

  // A new task starts a session (or joins `--session`); a resumed task stays in the session it started in.
  const sessionId = one(args, 'session') ?? (resume === undefined ? session.newSessionId() : undefined);
  const ctx = session.newContext(sessionId !== undefined ? { sessionId } : {});
  const created =
    resume === undefined
      ? await createTask(session, ctx, prompt, {
          ...(goalId !== undefined ? { goalId: goalId.trim() } : {}),
          ...(workerRole !== undefined ? { workerRole } : {}),
          ...(agentDefId !== undefined ? { agentDefId: agentDefId.trim() } : {}),
          ...(agentDefName !== undefined ? { agentDefName: agentDefName.trim() } : {}),
          ...(procedureInput !== undefined ? { procedureInput } : {}),
        })
      : undefined;
  const taskId = resume ?? created!.id;
  const deliveryFailures: BusDeliveryFailure[] = [];
  let error: string | undefined;

  // With workers loaded, a new task goes through the queue like any queued task: the worker runs it
  // under the task's origin (same actor and trace). `--resume` is an operator's explicit inline run.
  const workers = session.port<WorkersPort>(WORKERS_PORT);
  // Whether a worker took this task at all: one that did and left it `queued` re-enqueued it with a
  // delay (a budget reservation, a backoff), and running it inline here would skip that delay.
  let workerTouched = false;
  if (workers && resume === undefined) {
    for (let round = 0; round < MAX_WORK_ROUNDS; round++) {
      await fireDueTimers(session);
      deliveryFailures.push(...((await session.flushEvents()).failures ?? []));
      const report = await workers.runPending();
      const mine = report.outcomes.filter((o) => o.taskId === taskId);
      if (mine.length > 0) workerTouched = true;
      error = mine.find((o) => o.error !== undefined)?.error ?? error;
      const status = (await tasks.getTask(ctx, taskId))?.status;
      // Done, parked or stopped; interrupted (the worker retries it later); or not in the queue
      if ((status !== 'queued' && status !== 'running') || mine.some((o) => o.error !== undefined) || report.leased === 0) {
        break;
      }
    }
  }
  if (
    !workers ||
    resume !== undefined ||
    (!workerTouched && error === undefined && (await tasks.getTask(ctx, taskId))?.status === 'queued')
  ) {
    try {
      await tasks.runTask(ctx, taskId);
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
  }
  deliveryFailures.push(...((await session.flushEvents()).failures ?? []));

  const task = await tasks.getTask(ctx, taskId);
  if (!task) throw new Error(`Task "${taskId}" not found.`);
  const run = await tasks.getLatestRunForTask(ctx, taskId);
  const summary = run ? await session.port<DiagnosticsPort>(DIAGNOSTICS_PORT)?.getRun(ctx, run.id) : undefined;
  const spans = session.spans.filter((s) => s.traceId === ctx.traceId);
  const exitCode = task.status === 'completed' ? 0 : 1;
  if (args.switches.has('json')) {
    return {
      exitCode,
      stdout: JSON.stringify({ task, runId: run?.id, sessionId: task.sessionId, summary, error, spans, deliveryFailures }, null, 2),
    };
  }
  return {
    exitCode,
    stdout: [
      renderRun(task, run, summary, spans, {
        full: args.switches.has('full'),
        ...(error !== undefined ? { error } : {}),
      }),
      ...renderDeliveryFailures(deliveryFailures),
    ].join('\n'),
  };
}

const VALID_CLI_GOAL_STATUSES: ReadonlySet<GoalStatus> = new Set(['active', 'achieved', 'paused', 'cancelled']);
const VALID_CLI_PLAN_STATUSES: ReadonlySet<PlanStatus> = new Set(['active', 'paused', 'completed', 'cancelled']);

/** `--label key=value` options, as a label map (`undefined` when none are given). */
function labelArgs(args: ParsedArgs): Record<string, string> | undefined {
  const raw = args.values.get('label') ?? [];
  if (raw.length === 0) return undefined;
  const labels: Record<string, string> = {};
  for (const pair of raw) {
    const at = pair.indexOf('=');
    if (at <= 0) throw new Error(`--label takes key=value, got "${pair}".`);
    labels[pair.slice(0, at).trim()] = pair.slice(at + 1).trim();
  }
  return labels;
}

/** A goal's labels as `key=value` words, for the listing. */
const labelWords = (labels: Readonly<Record<string, string>> | undefined): string =>
  labels !== undefined && Object.keys(labels).length > 0 ? `  {${Object.entries(labels).map(([k, v]) => `${k}=${v}`).join(' ')}}` : '';

/** `neusym goals create|list|get <dir> ...` */
export async function goalsCommand(
  session: WorkspaceSession,
  sub: string | undefined,
  args: ParsedArgs
): Promise<CommandResult> {
  const goals = requirePort<GoalsPort>(session, GOALS_PORT);
  const actor = one(args, 'as')?.trim();
  const ctx = session.newContext(actor ? { actorId: actor } : {});
  if (sub === 'create') {
    const file = one(args, 'file');
    let input: CreateGoalInput;
    if (file !== undefined) {
      const parsed = readConfigFile<Record<string, unknown>>(resolve(file));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('--file must contain a goal object.');
      }
      const labels = labelArgs(args);
      input = { ...(parsed as unknown as CreateGoalInput), ...(labels !== undefined ? { labels } : {}) };
    } else {
      const title = (one(args, 'title') ?? args.positionals.join(' ')).trim();
      if (!title) {
        throw new Error('Usage: neusym goals create <dir> --title <text> [--kind finite|continuous] [--no-evidence] [--json]');
      }
      const kind = one(args, 'kind');
      if (kind !== undefined && kind !== 'finite' && kind !== 'continuous') {
        throw new Error('--kind must be "finite" or "continuous".');
      }
      const id = one(args, 'id')?.trim();
      const description = one(args, 'description');
      input = {
        ...(id ? { id } : {}),
        title,
        ...(kind !== undefined ? { kind: kind as GoalKind } : {}),
        ...(description !== undefined ? { description } : {}),
        ...(args.switches.has('no-evidence') ? { requireEvidence: false } : {}),
        ...(labelArgs(args) !== undefined ? { labels: labelArgs(args)! } : {}),
      };
    }
    const goal = await goals.createGoal(ctx, input);
    await session.flushEvents();
    if (args.switches.has('json')) return json(goal);
    return { exitCode: 0, stdout: `goal ${goal.id} [${goal.status}/${goal.kind}] "${goal.title}"${labelWords(goal.labels)}` };
  }
  if (sub === 'list') {
    const status = one(args, 'status');
    if (status !== undefined && !VALID_CLI_GOAL_STATUSES.has(status as GoalStatus)) {
      throw new Error(`--status must be one of ${[...VALID_CLI_GOAL_STATUSES].join(', ')}.`);
    }
    const limit = positiveInt(args, 'limit');
    const labels = labelArgs(args);
    const list = await goals.listGoals(ctx, {
      ...(status !== undefined ? { status: status as GoalStatus } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(labels !== undefined ? { labels } : {}),
    });
    if (args.switches.has('json')) return json(list);
    return {
      exitCode: 0,
      stdout:
        list.length === 0
          ? 'No goals recorded.'
          : list.map((g) => `${g.id}  [${g.status}/${g.kind}]  ${g.title}${labelWords(g.labels)}`).join('\n'),
    };
  }
  if (sub === 'get') {
    const [goalId, ...extra] = args.positionals;
    if (!goalId || extra.length > 0) throw new Error('Usage: neusym goals get <dir> <goalId> [--json]');
    const goal = await goals.getGoal(ctx, goalId);
    if (!goal) return { exitCode: 1, stdout: `No goal "${goalId}".` };
    if (args.switches.has('json')) return json(goal);
    return { exitCode: 0, stdout: `goal ${goal.id} [${goal.status}/${goal.kind}] rev=${goal.revision} "${goal.title}"${labelWords(goal.labels)}` };
  }
  throw new Error('Usage: neusym goals create|list|get <dir> ...');
}

/** `neusym plans create|list|get|status <dir> ...` */
export async function plansCommand(
  session: WorkspaceSession,
  sub: string | undefined,
  args: ParsedArgs
): Promise<CommandResult> {
  const planner = requirePort<PlannerPort>(session, PLANNER_PORT);
  const actor = one(args, 'as')?.trim();
  const ctx = session.newContext(actor ? { actorId: actor } : {});
  if (sub === 'create') {
    const file = one(args, 'file');
    let input: CreatePlanInput;
    if (file !== undefined) {
      const parsed = readConfigFile<Record<string, unknown>>(resolve(file));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('--file must contain a plan object.');
      }
      const goalOverride = one(args, 'goal')?.trim();
      input = {
        ...(parsed as unknown as CreatePlanInput),
        ...(goalOverride ? { goalId: goalOverride } : {}),
        ...(args.switches.has('continue-on-step-failure') ? { continueOnStepFailure: true } : {}),
      };
    } else {
      const goalId = one(args, 'goal')?.trim();
      if (!goalId) {
        throw new Error('Usage: neusym plans create <dir> (--file <plan.json|yaml> | --goal <goalId> [--check-interval-ms n]) [--json]');
      }
      // Subtask and parallelism limits are planner kit config (maxSubtasksPerGoal, maxParallelSteps),
      // and a plan's id is derived from its goal, so neither is a per-plan flag.
      const checkIntervalMs = positiveInt(args, 'check-interval-ms');
      const checkPrompt = one(args, 'check-prompt');
      input = {
        goalId,
        ...(checkIntervalMs !== undefined ? { checkIntervalMs } : {}),
        ...(checkPrompt !== undefined ? { checkPrompt } : {}),
        ...(args.switches.has('continue-on-step-failure') ? { continueOnStepFailure: true } : {}),
      };
    }
    const plan = await planner.createPlan(ctx, input);
    await session.flushEvents();
    if (args.switches.has('json')) return json(plan);
    return { exitCode: 0, stdout: `plan ${plan.id} [${plan.status}] goal=${plan.goalId} steps=${plan.steps.length}` };
  }
  if (sub === 'list') {
    const status = one(args, 'status');
    if (status !== undefined && !VALID_CLI_PLAN_STATUSES.has(status as PlanStatus)) {
      throw new Error(`--status must be one of ${[...VALID_CLI_PLAN_STATUSES].join(', ')}.`);
    }
    const goalId = one(args, 'goal')?.trim();
    const list = await planner.listPlans(ctx, {
      ...(status !== undefined ? { status: status as PlanStatus } : {}),
    });
    const filtered = goalId ? list.filter((p) => p.goalId === goalId) : list;
    if (args.switches.has('json')) return json(filtered);
    return {
      exitCode: 0,
      stdout:
        filtered.length === 0
          ? 'No plans recorded.'
          : filtered.map((p) => `${p.id}  [${p.status}]  goal=${p.goalId}  steps=${p.steps.length}`).join('\n'),
    };
  }
  if (sub === 'get') {
    const [planId, ...extra] = args.positionals;
    if (!planId || extra.length > 0) throw new Error('Usage: neusym plans get <dir> <planId> [--json]');
    const plan = await planner.getPlan(ctx, planId);
    if (!plan) return { exitCode: 1, stdout: `No plan "${planId}".` };
    if (args.switches.has('json')) return json(plan);
    return {
      exitCode: 0,
      stdout: [
        `plan ${plan.id} [${plan.status}] goal=${plan.goalId} subtasks=${plan.subtasksCreated}`,
        ...plan.steps.map((s) => `  ${s.id} [${s.status}] ${s.title}${s.taskId ? ` task=${s.taskId}` : ''}`),
      ].join('\n'),
    };
  }
  if (sub === 'status') {
    const [planId, nextStatus, ...extra] = args.positionals;
    if (
      !planId ||
      (nextStatus !== 'active' && nextStatus !== 'paused' && nextStatus !== 'cancelled') ||
      extra.length > 0
    ) {
      throw new Error('Usage: neusym plans status <dir> <planId> <active|paused|cancelled> [--as actorId] [--json]');
    }
    const plan = await planner.setPlanStatus(ctx, planId, nextStatus);
    await session.flushEvents();
    if (args.switches.has('json')) return json(plan);
    return { exitCode: 0, stdout: `plan ${plan.id}: ${plan.status}` };
  }
  throw new Error('Usage: neusym plans create|list|get|status <dir> ...');
}

export async function cancelTask(session: WorkspaceSession, args: ParsedArgs): Promise<CommandResult> {
  const tasks = requirePort<TasksPort>(session, TASKS_PORT);
  const [taskId, ...extra] = args.positionals;
  if (!taskId || extra.length > 0) {
    throw new Error('Usage: neusym cancel <dir> <taskId> [--reason text] [--as actorId] [--json]');
  }
  const actorId = one(args, 'as')?.trim() || undefined;
  const reason = one(args, 'reason')?.trim() || undefined;
  const ctx = session.newContext(actorId ? { actorId } : {});
  const existing = await tasks.getTask(ctx, taskId);
  if (!existing) return { exitCode: 1, stdout: `No task "${taskId}".` };
  if (isTerminalTaskStatus(existing.status)) {
    throw new Error(`Task "${taskId}" is already in terminal status "${existing.status}".`);
  }
  const task = await tasks.transitionTask(ctx, taskId, 'halted', {
    haltCode: 'TASK_CANCELLED',
    haltReason: reason ?? `Cancelled by ${ctx.actorId ?? 'cli'}.`,
  });
  await session.flushEvents();
  if (args.switches.has('json')) return json(task);
  return { exitCode: 0, stdout: `task ${task.id}: ${task.status} (${task.haltCode})` };
}

export async function listTasksCommand(session: WorkspaceSession, args: ParsedArgs): Promise<CommandResult> {
  const tasks = requirePort<TasksPort>(session, TASKS_PORT);
  if (!tasks.listTasks) throw new Error(`This workspace's ${TASKS_PORT} provider does not support listing tasks.`);
  if (args.positionals.length > 0) {
    throw new Error('Usage: neusym tasks <dir> [--status s] [--goal id] [--role r] [--limit n] [--include-trials] [--json]');
  }
  const status = one(args, 'status')?.trim();
  if (status !== undefined && !isTaskStatus(status)) {
    throw new Error(`Invalid --status "${status}".`);
  }
  const goalId = one(args, 'goal')?.trim() || undefined;
  const workerRole = one(args, 'role')?.trim() || undefined;
  if (workerRole !== undefined && !WORKER_ROLE_RE.test(workerRole)) {
    throw new Error(`Invalid --role "${workerRole}".`);
  }
  const limit = positiveInt(args, 'limit');
  const list = await tasks.listTasks(session.newContext(), {
    ...(status !== undefined ? { status } : {}),
    ...(goalId !== undefined ? { goalId } : {}),
    ...(workerRole !== undefined ? { workerRole } : {}),
    ...(args.switches.has('include-trials') ? { includeTrials: true } : {}),
    ...(limit !== undefined ? { limit } : {}),
  });
  if (args.switches.has('json')) return json(list);
  return {
    exitCode: 0,
    stdout:
      list.length === 0
        ? 'No tasks recorded.'
        : list
            .map(
              (t) =>
                `${t.id}  [${t.status}]${t.workerRole ? `  role=${t.workerRole}` : ''}${t.goalId ? `  goal=${t.goalId}` : ''}  ${t.prompt.slice(0, 60)}`
            )
            .join('\n'),
  };
}
