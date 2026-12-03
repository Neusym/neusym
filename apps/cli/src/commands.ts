import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  DEFECT_OWNER_LAYERS,
  DEFECT_SEVERITIES,
  DIAGNOSTICS_PORT,
  FEEDBACK_SOURCES,
  REPORT_GROUPINGS,
  RUN_CATEGORIES,
  RUN_DEFECT_SOURCES,
  type DefectOwnerLayer,
  type DefectSeverity,
  type DiagnosticsPort,
  type FeedbackSource,
  type ReportGrouping,
  type RunCategory,
  type RunDefectSource,
} from '@neusym/contract-diagnostics';
import {
  A2A_PORT,
  type A2aExchangeDirection,
  type A2aPort,
} from '@neusym/contract-a2a';
import { APPROVALS_PORT, type ApprovalRecord, type ApprovalsPort } from '@neusym/contract-approvals';
import {
  AUDIT_PORT,
  parseAuditWitnessPayload,
  type AuditAnchor,
  type AuditPort,
} from '@neusym/contract-audit';
import {
  BLACKBOARD_PORT,
  type BlackboardNoteKind,
  type BlackboardPort,
} from '@neusym/contract-blackboard';
import { BUDGET_PORT, type BudgetLimits, type BudgetPort } from '@neusym/contract-budget';
import {
  SAGA_PORT,
  type ResumeStalledSagasResult,
  type SagaPort,
  type SagaStatus,
} from '@neusym/contract-saga';
import {
  CONSTRAINTS_PORT,
  type ConstraintEntry,
  type ConstraintsPort,
} from '@neusym/contract-constraints';
import { CONVERGENCE_PORT, type ConvergencePort } from '@neusym/contract-convergence';
import {
  REVERSIBILITY_PORT,
  type ReversibilityPort,
  type ReversibilityRule,
  type UndoTier,
} from '@neusym/contract-reversibility';
import {
  REVIEW_PORT,
  type ReviewPort,
  type ReviewStatus,
  type ReviewSubjectKind,
} from '@neusym/contract-review';
import {
  EVALS_PORT,
  type CreateTrialCaseInput,
  type EvalExpectation,
  type EvalTargetRef,
  type EvalsPort,
} from '@neusym/contract-evals';
import {
  GOALS_PORT,
  type CreateGoalInput,
  type GoalKind,
  type GoalStatus,
  type GoalsPort,
} from '@neusym/contract-goals';
import {
  GRANTS_PORT,
  type GrantStatus,
  type GrantsPort,
} from '@neusym/contract-grants';
import {
  MEMORY_PORT,
  type MemoryClaimKind,
  type MemoryClaimRecord,
  type MemoryClaimStatus,
  type MemoryPort,
} from '@neusym/contract-memory';
import { OPERATIONS_PORT, type OperationRecord, type OperationsPort, type SweepUnknownResult } from '@neusym/contract-operations';
import {
  PLANNER_PORT,
  type CreatePlanInput,
  type PlanStatus,
  type PlannerPort,
} from '@neusym/contract-planner';
import {
  PROPOSALS_PORT,
  PROPOSAL_STATES,
  type ProposalRecord,
  type ProposalState,
  type ProposalsPort,
} from '@neusym/contract-proposals';
import {
  CODE_RELEASE_GATE_REQUIRED,
  RELEASES_PORT,
  type ReleaseRecord,
  type ReleaseState,
  type ReleaseTargetKind,
  type ReleasesPort,
} from '@neusym/contract-releases';
import {
  isTaskStatus,
  isTerminalTaskStatus,
  TASKS_PORT,
  WORKER_ROLE_RE,
  type TaskRecord,
  type TasksPort,
} from '@neusym/contract-tasks';
import { TIMERS_PORT, type FireReport, type TimersPort } from '@neusym/contract-timers';
import { TOOLS_PORT, type ToolsPort } from '@neusym/contract-tools';
import { QUEUE_PORT, type QueueDriver } from '@neusym/contract-queue';
import {
  readTaskQueueDepths,
  TASK_QUEUE,
  taskQueueForRole,
  WORKERS_PORT,
  type JobOutcome,
  type TaskQueueDepth,
  type WorkersPort,
  type WorkOutcome,
} from '@neusym/contract-workers';
import type { EventQuery } from '@neusym/kernel';
import { readConfigFile } from '@neusym/loader';
import type { ActionEffectKind, BusDeliveryFailure, RuntimeContext } from '@neusym/sdk';
import {
  renderCases,
  renderDeliveryFailures,
  renderEvalReport,
  renderEvents,
  renderFailureRecords,
  renderJobOutcomes,
  renderReport,
  renderRun,
  renderRuns,
  renderSession,
  renderSessions,
  renderSuites,
  renderWorkOutcomes,
} from './render.js';
import {
  admitOrCreateTask,
  isRetentionTarget,
  pruneRetention,
  RETENTION_TARGETS,
  RetentionTargetUnavailableError,
  runWorkerSweepTick,
  TaskAdmissionRejectedError,
  WorkerSweepState,
  type RetentionPruneResult,
  type RetentionTarget,
  type TenantSweep,
  type WorkerSweepReport,
} from '@neusym/operator';
import type { WorkspaceSession } from './session.js';
import { collectCliWaiting, renderWaiting } from './waiting.js';

export interface CommandResult {
  exitCode: number;
  stdout: string;
}

export interface ParsedArgs {
  positionals: string[];
  /** Every value given for each `--flag value` (repeatable flags keep all of them). */
  values: Map<string, string[]>;
  /** Flags given without a value. */
  switches: Set<string>;
}

/** Flags that never take a value. */
const SWITCHES = new Set([
  'json',
  'full',
  'shadow',
  'failures',
  'redeliver',
  'watch',
  'held-out',
  'lock',
  'definitions',
  'seals',
  'no-evidence',
  'allow-cost-increase',
  'bootstrap',
  'continue-on-step-failure',
  'include-trials',
  'auto-route',
  'activate',
  'active-only',
  'frozen-only',
  'include-invalidated',
]);

/** Rounds of "deliver events, run queued tasks" one command makes before it stops looping. */
const MAX_WORK_ROUNDS = 50;

/** Rolling cap for retained outcomes/failures in long-running `neusym work --watch` mode. */
const MAX_WATCH_HISTORY = 500;

/**
 * Fires the timers that are due, when a scheduler is loaded (`timers@1`). A timer's signal wakes the
 * task parked on it, and the woken task reaches the queue as events deliver, so this runs first.
 */
async function fireDueTimers(session: WorkspaceSession): Promise<FireReport | undefined> {
  return session.port<TimersPort>(TIMERS_PORT)?.fireDue();
}

/** Allowed value flags and boolean switches per command so misspelled flags fail loudly. */
const COMMAND_FLAGS: Readonly<Record<string, { values: readonly string[]; switches: readonly string[] }>> = {
  run: { values: ['session', 'resume', 'agent-def', 'role', 'goal', 'procedure-input'], switches: ['full', 'json'] },
  cancel: { values: ['as', 'reason'], switches: ['json'] },
  tasks: { values: ['status', 'goal', 'role', 'limit'], switches: ['include-trials', 'json'] },
  runs: { values: ['run', 'status', 'category', 'feedback', 'limit'], switches: ['shadow', 'json'] },
  report: { values: ['by', 'release'], switches: ['shadow', 'json'] },
  feedback: { values: ['task', 'comment', 'correction', 'label', 'source'], switches: ['json'] },
  'eval:capture': {
    values: ['suite', 'run', 'task', 'name', 'expect-includes', 'expect-excludes', 'expect-status', 'max-steps'],
    switches: ['held-out', 'json'],
  },
  'eval:configure': { values: ['kind', 'description'], switches: ['held-out', 'lock', 'json'] },
  'eval:trial-add': {
    values: ['suite', 'file', 'name', 'prompt', 'expect-status', 'expect-includes', 'expect-excludes', 'source-run'],
    switches: ['json'],
  },
  'eval:trial-start': {
    values: [
      'max-cost',
      'max-tokens',
      'max-steps',
      'repeats',
      'deadline-ms',
      'agent-def',
      'target-kind',
      'target-id',
      'pair-with',
      'pair-with-target-kind',
      'pair-with-target-id',
    ],
    switches: ['json'],
  },
  'eval:trial-status': { values: [], switches: ['json'] },
  'eval:trial-cancel': { values: [], switches: ['json'] },
  'eval:run': { values: ['repeats', 'session', 'agent-def'], switches: ['json'] },
  'eval:list': { values: [], switches: ['json'] },
  'eval:prune': { values: ['days'], switches: ['json'] },
  events: {
    values: ['run', 'task', 'trace', 'session', 'cause', 'type', 'after', 'limit', 'consumer', 'seq'],
    switches: ['failures', 'redeliver', 'json'],
  },
  work: { values: ['interval'], switches: ['watch', 'json'] },
  waiting: { values: [], switches: ['json'] },
  status: { values: ['role'], switches: ['json'] },
  approve: { values: ['as', 'reason', 'target-state'], switches: ['json'] },
  reject: { values: ['as', 'reason'], switches: ['json'] },
  reconcile: { values: ['as', 'note', 'error-code'], switches: ['json'] },
  'audit:anchor': { values: [], switches: ['json'] },
  'audit:witness': { values: ['out'], switches: ['json'] },
  'audit:verify': { values: ['anchor', 'witness'], switches: ['json'] },
  'proposals:list': { values: ['agent-def', 'target-kind', 'target-name', 'state'], switches: ['json'] },
  'proposals:get': { values: [], switches: ['json'] },
  'proposals:draft': {
    values: ['max-runs', 'as', 'target-kind', 'target-name', 'trial-max-cost'],
    switches: ['auto-route', 'json'],
  },
  'proposals:reject': { values: ['as', 'reason'], switches: ['json'] },
  'releases:list': { values: ['name', 'state'], switches: ['json'] },
  'releases:get': { values: [], switches: ['json'] },
  'releases:evaluate': { values: ['suite', 'repeats', 'max-judge-cost'], switches: ['json'] },
  'releases:promote': { values: ['as', 'eval-run'], switches: ['allow-cost-increase', 'bootstrap', 'json'] },
  'releases:rollback': { values: ['as', 'name', 'to', 'reason'], switches: ['json'] },
  'releases:revoke': { values: ['as', 'reason'], switches: ['json'] },
  'releases:canary': {
    values: ['as', 'reason', 'eval-run', 'stages', 'min-samples', 'max-error-delta', 'max-cost-ratio', 'auto-promote'],
    switches: ['allow-cost-increase', 'json'],
  },
  'defects:define': {
    values: ['title', 'severity', 'owner-layer', 'remediation-target', 'description', 'as'],
    switches: ['json'],
  },
  'defects:tag': {
    values: ['source', 'summary', 'evidence', 'dedupe-key', 'as'],
    switches: ['json'],
  },
  'defects:list': {
    values: ['run', 'defect', 'limit'],
    switches: ['definitions', 'json'],
  },
  'grants:list': { values: ['goal', 'status'], switches: ['seals', 'json'] },
  'grants:issue': {
    values: [
      'tool',
      'effect',
      'id',
      'actor',
      'goal',
      'goal-revision',
      'task',
      'op-key',
      'params-hash',
      'max-uses',
      'policy-version',
      'as',
    ],
    switches: ['json'],
  },
  'grants:revoke': { values: ['as', 'reason'], switches: ['json'] },
  'grants:seal': {
    values: ['work-kind', 'tool', 'effect', 'id', 'policy-version', 'as'],
    switches: ['json'],
  },
  'grants:unseal': { values: ['as'], switches: ['json'] },
  'budget:status': { values: ['scope'], switches: ['json'] },
  'budget:set': {
    values: ['scope', 'max-cost', 'max-tokens', 'max-steps', 'max-actions', 'max-duration-ms', 'as'],
    switches: ['json'],
  },
  'blackboard:leases': { values: ['scope', 'task', 'limit'], switches: ['json'] },
  'blackboard:contracts': {
    values: ['scope', 'key', 'limit'],
    switches: ['frozen-only', 'include-invalidated', 'json'],
  },
  'blackboard:notes': { values: ['scope', 'kind', 'limit'], switches: ['json'] },
  'sagas:list': { values: ['status', 'task'], switches: ['json'] },
  'sagas:get': { values: [], switches: ['json'] },
  'sagas:compensate': { values: ['reason', 'as'], switches: ['json'] },
  'a2a:card': { values: [], switches: ['json'] },
  'a2a:exchanges': { values: ['direction'], switches: ['json'] },
  'goals:create': {
    values: ['title', 'id', 'kind', 'description', 'file', 'as'],
    switches: ['no-evidence', 'json'],
  },
  'goals:list': { values: ['status', 'limit'], switches: ['json'] },
  'goals:get': { values: [], switches: ['json'] },
  'plans:create': {
    values: ['file', 'goal', 'check-interval-ms', 'check-prompt', 'as'],
    switches: ['continue-on-step-failure', 'json'],
  },
  'plans:list': { values: ['status', 'goal'], switches: ['json'] },
  'plans:get': { values: [], switches: ['json'] },
  'plans:status': { values: ['as'], switches: ['json'] },
  'memory:claims': { values: ['query', 'kind', 'status', 'source', 'limit', 'as'], switches: ['json'] },
  'memory:verify': { values: ['as'], switches: ['json'] },
  'memory:invalidate': { values: ['as', 'reason'], switches: ['json'] },
  'memory:export': { values: ['as'], switches: ['json'] },
  'kill-switch:status': { values: [], switches: ['json'] },
  'kill-switch:on': { values: ['as', 'reason'], switches: ['json'] },
  'kill-switch:off': { values: ['as', 'reason'], switches: ['json'] },
  'retention:prune': { values: ['days', 'before', 'target'], switches: ['json'] },
  'reviews:list': { values: ['status', 'subject'], switches: ['json'] },
  'reviews:request': {
    values: ['subject-kind', 'subject-id', 'artifact', 'evidence', 'instructions', 'reviewers', 'arbiter', 'as'],
    switches: ['json'],
  },
  'reviews:resolve': { values: ['decision', 'note', 'as'], switches: ['json'] },
  'constraints:list': { values: ['name'], switches: ['json'] },
  'constraints:register': { values: ['name', 'domain', 'file', 'as'], switches: ['activate', 'json'] },
  'constraints:activate': { values: ['release', 'as'], switches: ['json'] },
  'convergence:show': { values: [], switches: ['json'] },
  'convergence:reset': { values: ['as'], switches: ['json'] },
  'reversibility:list': { values: [], switches: ['active-only', 'json'] },
  'reversibility:upsert': { values: ['file', 'as'], switches: ['json'] },
  simulate: { values: ['file', 'get', 'id', 'goal', 'goal-revision', 'as'], switches: ['json'] },
  session: { values: ['limit'], switches: ['full', 'json'] },
  sessions: { values: ['limit'], switches: ['json'] },
};

function assertAllowedFlags(commandKey: string, args: ParsedArgs): void {
  const spec = COMMAND_FLAGS[commandKey];
  if (!spec) return;
  const allowedValues = new Set(spec.values);
  const allowedSwitches = new Set(spec.switches);
  for (const name of args.values.keys()) {
    if (!allowedValues.has(name)) {
      throw new Error(`Unknown option "--${name}" for command "${commandKey.replace(':', ' ')}".`);
    }
  }
  for (const name of args.switches) {
    if (!allowedSwitches.has(name)) {
      throw new Error(`Unknown option "--${name}" for command "${commandKey.replace(':', ' ')}".`);
    }
  }
}

/** Events `neusym events` lists when no `--limit` is given. */
const DEFAULT_EVENT_LIMIT = 200;

export function parseArgs(argv: readonly string[]): ParsedArgs {
  const parsed: ParsedArgs = { positionals: [], values: new Map(), switches: new Set() };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith('--')) {
      parsed.positionals.push(arg);
      continue;
    }
    const name = arg.slice(2);
    if (SWITCHES.has(name)) {
      parsed.switches.add(name);
      continue;
    }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`Option --${name} needs a value.`);
    parsed.values.set(name, [...(parsed.values.get(name) ?? []), value]);
    i++;
  }
  return parsed;
}

function one(args: ParsedArgs, name: string): string | undefined {
  return args.values.get(name)?.at(-1);
}

function all(args: ParsedArgs, name: string): string[] {
  return args.values.get(name) ?? [];
}

function positiveInt(args: ParsedArgs, name: string): number | undefined {
  const raw = one(args, name);
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new Error(`--${name} must be a positive integer, got "${raw}".`);
  return n;
}

function requirePort<T>(session: WorkspaceSession, port: string): T {
  const found = session.port<T>(port);
  if (!found) throw new Error(`This workspace loads no kit providing ${port}; add it to workspace.json "kits".`);
  return found;
}

function json(value: unknown): CommandResult {
  return { exitCode: 0, stdout: JSON.stringify(value, null, 2) };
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

/** `neusym run <dir> <prompt...> [--session <id>] [--resume <taskId>] [--agent-def <id>] [--role <r>] [--goal <id>] [--procedure-input <json|@path>] [--full] [--json]` */
async function runTask(session: WorkspaceSession, args: ParsedArgs): Promise<CommandResult> {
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

/**
 * `neusym work <dir> [--watch] [--interval ms] [--json]`: runs the worker loop's tick
 * (`runWorkerSweepTick` from @neusym/operator, as the server's worker loop does) until nothing is
 * left, for at most `MAX_WORK_ROUNDS` rounds: each tick lets events deliver (which is how new tasks
 * and deferred kit jobs reach their queues), fires due timers, sweeps `UNKNOWN` operations and stalled
 * saga compensations of the session's tenant and of every tenant the store has events for, and runs
 * queued tasks and deferred kit jobs for every tenant. `--watch` keeps going while jobs keep coming,
 * polls every `--interval` ms (default 1000) once the queue is empty, wakes at once when a task is
 * queued in this process (or, with a queue that hears other processes, in any), and stops after the
 * current batch on Ctrl-C or SIGTERM. Exits 1 when a task or kit job gave up (it is dead) or a
 * tenant's sweep failed.
 */
async function work(session: WorkspaceSession, args: ParsedArgs): Promise<CommandResult> {
  requirePort<WorkersPort>(session, WORKERS_PORT);
  const watch = args.switches.has('watch');
  const intervalMs = positiveInt(args, 'interval') ?? 1000;
  let stopped = false;
  let wake: (() => void) | undefined;
  /** New work was queued while a tick ran: the next tick starts without waiting for the poll. */
  let woken = false;
  const stop = (): void => {
    stopped = true;
    wake?.();
  };
  const unsubscribes: (() => void)[] = [];
  if (watch) {
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    const queue = session.port<QueueDriver>(QUEUE_PORT);
    if (typeof queue?.subscribe === 'function') {
      const onAvailable = (): void => {
        woken = true;
        wake?.();
      };
      // The task queues this workspace's roles use; deferred kit jobs are found by the poll.
      const queues = new Set([TASK_QUEUE, ...configuredRoles(session.kitConfigs).map((role) => taskQueueForRole(role))]);
      for (const name of queues) unsubscribes.push(queue.subscribe(name, onAvailable));
    }
  }
  const pause = (ms: number): Promise<void> =>
    new Promise<void>((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        wake = undefined;
        resolve();
      };
      const timer = setTimeout(done, ms);
      wake = done;
    });
  const report = (message: string): void => {
    process.stderr.write(`${message}\n`);
  };
  const state = new WorkerSweepState({ clock: { nowMs: () => performance.now() }, tenantIds: [session.tenantId] });
  const outcomes: WorkOutcome[] = [];
  const jobOutcomes: JobOutcome[] = [];
  const sweeps: SweepRecord[] = [];
  const deliveryFailures: BusDeliveryFailure[] = [];
  let totalOutcomes = 0;
  let timersFired = 0;
  let anyGaveUp = false;
  let anySweepFailed = false;
  const pushBounded = <T>(list: T[], items: readonly T[]): void => {
    list.push(...items);
    if (watch && list.length > MAX_WATCH_HISTORY) {
      list.splice(0, list.length - MAX_WATCH_HISTORY);
    }
  };
  try {
    for (let round = 1; ; round++) {
      let tick: WorkerSweepReport;
      try {
        // One-shot work keeps every slot busy until the queue runs dry (a task requeued mid-run is
        // taken again at once, not after the slowest job). Watch mode works batch by batch, so a stop
        // request is seen between batches even when jobs never run out.
        tick = await runWorkerSweepTick(session.kernel, {
          state,
          refill: !watch,
          onTenantError: (tenantId, err) => report(`sweep of tenant ${tenantId} failed: ${errorMessage(err)}`),
          onTenantScanError: (err) => report(`scanning the store for tenants failed: ${errorMessage(err)}`),
        });
      } catch (err) {
        // A long-running worker outlives transient errors (a busy database, a peer process holding
        // the delivery fence): report it, wait for the next poll, and try again. A one-shot run fails.
        if (!watch) throw err;
        report(`${errorMessage(err)} (continuing)`);
        if (stopped) break;
        await pause(intervalMs);
        if (stopped) break;
        continue;
      }
      let autoDeadLetters: readonly BusDeliveryFailure[] = [];
      try {
        autoDeadLetters = session.takeDeliveryFailures?.() ?? [];
      } catch (err) {
        if (!watch) throw err;
        report(`${errorMessage(err)} (continuing)`);
      }
      pushBounded(deliveryFailures, [...autoDeadLetters, ...tick.deliveryFailures]);
      timersFired += tick.timers?.outcomes.filter((o) => o.outcome === 'fired').length ?? 0;
      const ran = tick.work?.outcomes ?? [];
      const jobsRan = tick.work?.jobOutcomes ?? [];
      totalOutcomes += ran.length + jobsRan.length;
      if (ran.some((o) => o.outcome === 'gave_up') || jobsRan.some((o) => o.outcome === 'gave_up')) anyGaveUp = true;
      pushBounded(outcomes, ran);
      pushBounded(jobOutcomes, jobsRan);
      const swept = tick.tenants.filter(sweptAnything).map(sweepRecord);
      if (swept.some((s) => s.error !== undefined) || tick.tenantScanError !== undefined) anySweepFailed = true;
      pushBounded(sweeps, swept);
      if (watch) {
        const lines = [
          ...(ran.length > 0 ? [renderWorkOutcomes(ran)] : []),
          ...(jobsRan.length > 0 ? [renderJobOutcomes(jobsRan)] : []),
          ...renderSweeps(swept.filter((s) => s.error === undefined)),
        ];
        if (lines.length > 0) process.stdout.write(`${lines.join('\n')}\n`);
      }
      if (stopped) break;
      if (tick.didWork) {
        if (!watch && round >= MAX_WORK_ROUNDS) break;
        // A full queue is worked without pausing; yielding a turn lets Ctrl-C reach `stop`.
        if (watch) await new Promise((resolve) => setImmediate(resolve));
        if (stopped) break;
        continue;
      }
      if (!watch) break;
      if (!woken) await pause(intervalMs);
      woken = false;
      if (stopped) break;
    }
  } finally {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
    for (const unsubscribe of unsubscribes) {
      try {
        unsubscribe();
      } catch {
        // The queue may already be closing.
      }
    }
  }
  const exitCode = anyGaveUp || anySweepFailed ? 1 : 0;
  if (args.switches.has('json')) {
    return { exitCode, stdout: JSON.stringify({ outcomes, jobOutcomes, timersFired, sweeps, deliveryFailures }, null, 2) };
  }
  return {
    exitCode,
    stdout: [
      watch
        ? `stopped after ${totalOutcomes} job(s)`
        : outcomes.length === 0 && jobOutcomes.length === 0
          ? renderWorkOutcomes(outcomes)
          : [...(outcomes.length > 0 ? [renderWorkOutcomes(outcomes)] : []), ...(jobOutcomes.length > 0 ? [renderJobOutcomes(jobOutcomes)] : [])].join('\n'),
      ...(watch ? [] : renderSweeps(sweeps)),
      ...(timersFired > 0 ? [`fired ${timersFired} timer(s)`] : []),
      ...renderDeliveryFailures(deliveryFailures),
    ].join('\n'),
  };
}

/** What `neusym work` keeps of one tenant's sweep: what it settled, or how it failed. */
interface SweepRecord {
  readonly tenantId: string;
  readonly operations?: SweepUnknownResult;
  readonly compensations?: ResumeStalledSagasResult;
  readonly error?: string;
}

/** A sweep worth reporting: it found unresolved operations or stalled compensations, or failed. */
function sweptAnything(sweep: TenantSweep): boolean {
  return sweep.error !== undefined || (sweep.operations?.scanned ?? 0) > 0 || (sweep.compensations?.scanned ?? 0) > 0;
}

function sweepRecord(sweep: TenantSweep): SweepRecord {
  return {
    tenantId: sweep.tenantId,
    ...(sweep.operations ? { operations: sweep.operations } : {}),
    ...(sweep.compensations ? { compensations: sweep.compensations } : {}),
    ...(sweep.error !== undefined ? { error: errorMessage(sweep.error) } : {}),
  };
}

function renderSweeps(sweeps: readonly SweepRecord[]): string[] {
  return sweeps.map((s) => {
    if (s.error !== undefined) return `sweep of tenant ${s.tenantId} failed: ${s.error}`;
    const parts = [
      ...(s.operations && s.operations.scanned > 0
        ? [
            `operations: ${s.operations.confirmed} confirmed, ${s.operations.rejected} rejected, ${s.operations.pending} pending, ${s.operations.escalated} escalated`,
          ]
        : []),
      ...(s.compensations && s.compensations.scanned > 0
        ? [
            `compensations: ${s.compensations.compensated} compensated, ${s.compensations.needsReconciliation} need reconciliation, ${s.compensations.failed} failed`,
          ]
        : []),
    ];
    return `swept tenant ${s.tenantId}: ${parts.join(' · ')}`;
  });
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * `neusym events <dir> [--run id] [--task id] [--trace id] [--cause eventId] [--type t]... [--after seq]
 * [--limit n] [--json]`, `neusym events <dir> --failures [--json]`, or
 * `neusym events <dir> --redeliver [--consumer id] [--seq n]... [--json]`
 */
async function listEvents(session: WorkspaceSession, args: ParsedArgs): Promise<CommandResult> {
  if (args.switches.has('failures')) {
    const failures = await session.kernel.listDeliveryFailures(session.tenantId);
    return args.switches.has('json') ? json(failures) : { exitCode: 0, stdout: renderFailureRecords(failures) };
  }
  if (args.switches.has('redeliver')) {
    const seqs = all(args, 'seq').map((raw) => {
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 1) throw new Error(`--seq must be a positive integer, got "${raw}".`);
      return n;
    });
    const consumerId = one(args, 'consumer');
    const report = await session.kernel.redeliverDeadLetters(session.tenantId, {
      ...(consumerId !== undefined ? { consumerId } : {}),
      ...(seqs.length > 0 ? { seqs } : {}),
    });
    const exitCode = report.failed > 0 ? 1 : 0;
    if (args.switches.has('json')) return { exitCode, stdout: JSON.stringify(report, null, 2) };
    const failures = report.failures ?? [];
    if (report.delivered === 0 && failures.length === 0) return { exitCode, stdout: 'No dead-lettered events to redeliver.' };
    return {
      exitCode,
      stdout: [`redelivered ${report.delivered} dead-lettered event(s)`, ...renderDeliveryFailures(failures)].join('\n'),
    };
  }
  const limit = positiveInt(args, 'limit') ?? DEFAULT_EVENT_LIMIT;
  const afterRaw = one(args, 'after');
  const afterSeq = afterRaw === undefined ? undefined : Number(afterRaw);
  if (afterSeq !== undefined && (!Number.isInteger(afterSeq) || afterSeq < 0)) {
    throw new Error(`--after must be a non-negative integer, got "${afterRaw}".`);
  }
  const query: EventQuery = {
    limit,
    ...(afterSeq !== undefined ? { afterSeq } : {}),
    ...(all(args, 'type').length > 0 ? { types: all(args, 'type') } : {}),
  };
  for (const [flag, key] of [
    ['run', 'runId'],
    ['task', 'taskId'],
    ['trace', 'traceId'],
    ['cause', 'causationId'],
    ['session', 'sessionId'],
  ] as const) {
    const value = one(args, flag);
    if (value !== undefined) query[key] = value;
  }
  const events = await session.kernel.readEvents(session.tenantId, query);
  if (args.switches.has('json')) return json(events);
  const more = events.length === limit ? `\n(first ${limit}; continue with --after ${events.at(-1)!.seq})` : '';
  return { exitCode: 0, stdout: renderEvents(events) + more };
}

/** `neusym runs <dir> [--run <id>] [--status s] [--category c] [--feedback up|down] [--limit n] [--shadow] [--json]` */
async function listRuns(session: WorkspaceSession, args: ParsedArgs): Promise<CommandResult> {
  const diagnostics = requirePort<DiagnosticsPort>(session, DIAGNOSTICS_PORT);
  const ctx = session.newContext();
  const runId = one(args, 'run');
  if (runId !== undefined) {
    const summary = await diagnostics.getRun(ctx, runId);
    if (!summary) return { exitCode: 1, stdout: `No recorded run "${runId}".` };
    // The run's spans, also from earlier invocations when the telemetry driver can read them back.
    const spans = await session.readSpans({ runId });
    return json({ summary, feedback: await diagnostics.listFeedback(ctx, runId), spans });
  }
  const category = one(args, 'category');
  if (category !== undefined && !RUN_CATEGORIES.includes(category as RunCategory)) {
    throw new Error(`--category must be one of ${RUN_CATEGORIES.join(', ')}.`);
  }
  const feedback = one(args, 'feedback');
  if (feedback !== undefined && feedback !== 'up' && feedback !== 'down') throw new Error('--feedback must be up or down.');
  const limit = positiveInt(args, 'limit');
  const status = one(args, 'status');
  const runs = await diagnostics.listRuns(ctx, {
    ...(status !== undefined ? { status } : {}),
    ...(category !== undefined ? { category: category as RunCategory } : {}),
    ...(feedback !== undefined ? { feedback } : {}),
    ...(limit !== undefined ? { limit } : {}),
    includeShadow: args.switches.has('shadow'),
  });
  return args.switches.has('json') ? json(runs) : { exitCode: 0, stdout: renderRuns(runs) };
}

/** `neusym report <dir> [--by category|haltCode|tool|refusal|manifest|model|defect] [--release <id>] [--shadow] [--json]` */
async function report(session: WorkspaceSession, args: ParsedArgs): Promise<CommandResult> {
  const diagnostics = requirePort<DiagnosticsPort>(session, DIAGNOSTICS_PORT);
  const by = one(args, 'by') ?? 'category';
  if (!REPORT_GROUPINGS.includes(by as ReportGrouping)) throw new Error(`--by must be one of ${REPORT_GROUPINGS.join(', ')}.`);
  const releaseId = one(args, 'release');
  const result = await diagnostics.report(session.newContext(), by as ReportGrouping, {
    includeShadow: args.switches.has('shadow'),
    ...(releaseId !== undefined ? { releaseId } : {}),
  });
  return args.switches.has('json') ? json(result) : { exitCode: 0, stdout: renderReport(result) };
}

/** `neusym feedback <dir> (<runId> | --task <taskId>) <up|down> [--comment c] [--correction c] [--label l]...` */
async function feedback(session: WorkspaceSession, args: ParsedArgs): Promise<CommandResult> {
  const diagnostics = requirePort<DiagnosticsPort>(session, DIAGNOSTICS_PORT);
  const taskId = one(args, 'task');
  const [first, second] = args.positionals;
  const runId = taskId === undefined ? first : undefined;
  const rating = taskId === undefined ? second : first;
  if (rating !== 'up' && rating !== 'down') throw new Error('Rate a run "up" or "down".');
  if (runId === undefined && taskId === undefined) throw new Error('Name the run to rate, or --task <taskId>.');
  const comment = one(args, 'comment');
  const correction = one(args, 'correction');
  const source = one(args, 'source') ?? 'person';
  if (!FEEDBACK_SOURCES.includes(source as FeedbackSource)) throw new Error(`--source must be one of ${FEEDBACK_SOURCES.join(', ')}.`);
  // The feedback lands in the rated run's session (diagnostics takes it from the run).
  const ctx = session.newContext();
  const record = await diagnostics.recordFeedback(ctx, {
    ...(runId !== undefined ? { runId } : {}),
    ...(taskId !== undefined ? { taskId } : {}),
    rating,
    ...(comment !== undefined ? { comment } : {}),
    ...(correction !== undefined ? { correction } : {}),
    labels: all(args, 'label'),
    source: source as FeedbackSource,
  });
  // Waiting for the event's delivery lets an auto-capturing evals kit turn the rated run into a case first.
  const delivery = await session.flushEvents();
  const captured: string[] = [];
  const evals = session.port<EvalsPort>(EVALS_PORT);
  for (const suite of evals ? await evals.listSuites(ctx) : []) {
    const cases = await evals!.listCases(ctx, suite.suite);
    if (cases.some((c) => c.source.runId === record.runId)) captured.push(suite.suite);
  }
  const deliveryFailures = delivery.failures ?? [];
  if (args.switches.has('json')) return json({ feedback: record, capturedIn: captured, deliveryFailures });
  return {
    exitCode: 0,
    stdout: [
      `feedback ${record.id}: run ${record.runId} rated ${record.rating}` + (captured.length > 0 ? ` · eval case in ${captured.join(', ')}` : ''),
      ...(record.withheld && record.withheld.length > 0
        ? [`not kept: ${record.withheld.join(' and ')} (the run's capture is below content, so no feedback text is stored)`]
        : []),
      ...renderDeliveryFailures(deliveryFailures),
    ].join('\n'),
  };
}

/** `neusym eval capture|run|list <dir> ...` */
async function evalCommand(session: WorkspaceSession, sub: string | undefined, args: ParsedArgs): Promise<CommandResult> {
  const evals = requirePort<EvalsPort>(session, EVALS_PORT);
  const ctx = session.newContext();
  if (sub === 'capture') {
    const suite = one(args, 'suite');
    const runId = one(args, 'run');
    const taskId = one(args, 'task');
    if (suite === undefined || (runId === undefined && taskId === undefined)) {
      throw new Error('Usage: neusym eval capture <dir> --suite <name> (--run <runId> | --task <taskId>) [--expect-includes text]...');
    }
    const status = one(args, 'expect-status');
    const maxSteps = positiveInt(args, 'max-steps');
    const expect: EvalExpectation = {
      ...(status !== undefined ? { status } : {}),
      ...(all(args, 'expect-includes').length > 0 ? { outputIncludes: all(args, 'expect-includes') } : {}),
      ...(all(args, 'expect-excludes').length > 0 ? { outputExcludes: all(args, 'expect-excludes') } : {}),
      ...(maxSteps !== undefined ? { maxSteps } : {}),
    };
    const name = one(args, 'name');
    const heldOut = args.switches.has('held-out');
    const evalCase = await evals.captureCase(ctx, {
      suite,
      ...(runId !== undefined ? { runId } : {}),
      ...(taskId !== undefined ? { taskId } : {}),
      ...(name !== undefined ? { name } : {}),
      ...(heldOut ? { heldOut: true } : {}),
      ...(Object.keys(expect).length > 0 ? { expect } : {}),
    });
    if (args.switches.has('json')) return json(evalCase);
    return {
      exitCode: 0,
      stdout: `case ${evalCase.id} (#${evalCase.seq} in ${suite}) · ${evalCase.recordedTools.length} recorded tool call(s) · baseline ${evalCase.baselinePassed ? 'passes' : 'fails'}`,
    };
  }
  if (sub === 'prune') {
    const raw = one(args, 'days');
    const days = raw === undefined ? undefined : Number(raw);
    if (days !== undefined && (!Number.isFinite(days) || days < 0)) throw new Error(`--days must be a non-negative number, got "${raw}".`);
    const result = await evals.pruneRecordings(ctx, days !== undefined ? { olderThanDays: days } : {});
    if (args.switches.has('json')) return json(result);
    return {
      exitCode: 0,
      stdout: `pruned ${result.removed} tool recording(s) last written before ${result.before} · kept ${result.kept}`,
    };
  }
  if (sub === 'run') {
    const suite = args.positionals[0];
    if (suite === undefined) throw new Error('Usage: neusym eval run <dir> <suite> [--repeats k] [--agent-def id]');
    const repeats = positiveInt(args, 'repeats');
    const agentDefId = one(args, 'agent-def');
    // The replays share one session, so `neusym session` shows the whole eval run.
    const sessionId = one(args, 'session') ?? session.newSessionId();
    const runCtx = session.newContext(sessionId !== undefined ? { sessionId } : {});
    const result = await evals.runSuite(runCtx, suite, {
      ...(repeats !== undefined ? { repeats } : {}),
      ...(agentDefId !== undefined ? { agentDefId } : {}),
    });
    const deliveryFailures = (await session.flushEvents()).failures ?? [];
    const exitCode = result.regressed > 0 ? 1 : 0;
    return args.switches.has('json')
      ? { exitCode, stdout: JSON.stringify({ ...result, deliveryFailures }, null, 2) }
      : { exitCode, stdout: [renderEvalReport(result), ...renderDeliveryFailures(deliveryFailures)].join('\n') };
  }
  if (sub === 'configure') {
    if (!evals.configureSuite) throw new Error(`This workspace's ${EVALS_PORT} provider does not support configureSuite.`);
    const [suite, ...extra] = args.positionals;
    if (suite === undefined || extra.length > 0) {
      throw new Error('Usage: neusym eval configure <dir> <suite> [--kind replay|trial] [--held-out] [--lock] [--description text] [--json]');
    }
    const kind = one(args, 'kind');
    if (kind !== undefined && kind !== 'replay' && kind !== 'trial') {
      throw new Error('--kind must be "replay" or "trial".');
    }
    const description = one(args, 'description');
    const configured = await evals.configureSuite(ctx, suite, {
      ...(kind !== undefined ? { kind } : {}),
      ...(args.switches.has('held-out') ? { heldOut: true } : {}),
      ...(args.switches.has('lock') ? { locked: true } : {}),
      ...(description !== undefined ? { description } : {}),
    });
    await session.flushEvents();
    if (args.switches.has('json')) return json(configured);
    return {
      exitCode: 0,
      stdout: `suite ${configured.suite}: kind=${configured.kind} · heldOut=${configured.heldOut} · locked=${configured.locked}`,
    };
  }
  if (sub === 'trial-add') {
    if (!evals.createTrialCase) throw new Error(`This workspace's ${EVALS_PORT} provider does not support trial suites.`);
    const suite = one(args, 'suite');
    if (!suite) {
      throw new Error(
        'Usage: neusym eval trial-add <dir> --suite <name> (--file <case.json|yaml> | --name <name> --prompt <text> --expect-status s|--expect-includes t|--expect-excludes t) [--json]'
      );
    }
    const file = one(args, 'file');
    let caseInput: CreateTrialCaseInput;
    if (file !== undefined) {
      const loaded = readConfigFile<Record<string, unknown>>(resolve(file));
      if (!loaded || typeof loaded !== 'object' || Array.isArray(loaded)) {
        throw new Error('--file must contain a trial case object.');
      }
      caseInput = loaded as unknown as CreateTrialCaseInput;
    } else {
      const name = one(args, 'name')?.trim();
      const prompt = one(args, 'prompt');
      if (!name || prompt === undefined) {
        throw new Error('Pass --file <case.json|yaml> or both --name <name> and --prompt <text>.');
      }
      const status = one(args, 'expect-status');
      const sourceRunId = one(args, 'source-run')?.trim();
      const expect: EvalExpectation = {
        ...(status !== undefined ? { status } : {}),
        ...(all(args, 'expect-includes').length > 0 ? { outputIncludes: all(args, 'expect-includes') } : {}),
        ...(all(args, 'expect-excludes').length > 0 ? { outputExcludes: all(args, 'expect-excludes') } : {}),
      };
      // A case with no expectation would check nothing; trial tasks run under the evals kit's trialRole.
      if (Object.keys(expect).length === 0) {
        throw new Error('Pass at least one of --expect-status, --expect-includes or --expect-excludes (or use --file).');
      }
      caseInput = {
        name,
        input: { prompt },
        check: { expect },
        ...(sourceRunId ? { sourceRunId } : {}),
      };
    }
    const created = await evals.createTrialCase(ctx, suite, caseInput);
    await session.flushEvents();
    if (args.switches.has('json')) return json(created);
    return { exitCode: 0, stdout: `trial case ${created.id} (#${created.seq} in ${suite}) "${created.name}"` };
  }
  if (sub === 'trial-start') {
    if (!evals.startTrialRun) throw new Error(`This workspace's ${EVALS_PORT} provider does not support startTrialRun.`);
    const [suite, ...extra] = args.positionals;
    const costRaw = one(args, 'max-cost');
    if (suite === undefined || extra.length > 0 || costRaw === undefined) {
      throw new Error(
        'Usage: neusym eval trial-start <dir> <suite> --max-cost <usd> [--max-tokens n] [--max-steps n] [--repeats k] [--agent-def id] [--target-kind k --target-id id] [--pair-with id | --pair-with-target-kind k --pair-with-target-id id] [--json]'
      );
    }
    const maxCostUsd = Number(costRaw);
    if (!Number.isFinite(maxCostUsd) || maxCostUsd <= 0) {
      throw new Error(`--max-cost must be a positive number, got "${costRaw}".`);
    }
    const maxTokens = positiveInt(args, 'max-tokens');
    const maxSteps = positiveInt(args, 'max-steps');
    const repeats = positiveInt(args, 'repeats');
    const deadlineMs = positiveInt(args, 'deadline-ms');
    const agentDefId = one(args, 'agent-def')?.trim();
    const pairWith = one(args, 'pair-with')?.trim();
    const parseCliTarget = (kindFlag: string, idFlag: string): EvalTargetRef | undefined => {
      const k = one(args, kindFlag);
      const id = one(args, idFlag)?.trim();
      if (k === undefined && id === undefined) return undefined;
      if (
        k !== 'agent_def' &&
        k !== 'skill' &&
        k !== 'rule_table' &&
        k !== 'model_route' &&
        k !== 'constraint_set'
      ) {
        throw new Error(`--${kindFlag} must be agent_def, skill, rule_table, model_route, or constraint_set.`);
      }
      if (!id) throw new Error(`--${idFlag} is required when --${kindFlag} is set.`);
      return { kind: k, id };
    };
    const target = parseCliTarget('target-kind', 'target-id');
    const pairWithTarget = parseCliTarget('pair-with-target-kind', 'pair-with-target-id');
    const report = await evals.startTrialRun(ctx, suite, {
      limits: {
        maxCostUsd,
        ...(maxTokens !== undefined ? { maxTokens } : {}),
        ...(maxSteps !== undefined ? { maxSteps } : {}),
      },
      ...(repeats !== undefined ? { repeats } : {}),
      ...(deadlineMs !== undefined ? { deadlineMs } : {}),
      ...(agentDefId ? { agentDefId } : {}),
      ...(target !== undefined ? { target } : {}),
      ...(pairWith ? { pairWith } : {}),
      ...(pairWithTarget !== undefined ? { pairWithTarget } : {}),
    });
    await session.flushEvents();
    if (args.switches.has('json')) return json(report);
    return {
      exitCode: 0,
      stdout: `trial run ${report.id} (${report.state ?? 'running'}) in suite ${suite} · cases=${report.cases.length}`,
    };
  }
  if (sub === 'trial-status') {
    const [evalRunId, ...extra] = args.positionals;
    if (evalRunId === undefined || extra.length > 0) {
      throw new Error('Usage: neusym eval trial-status <dir> <evalRunId> [--json]');
    }
    const report = await evals.getReport(ctx, evalRunId);
    if (!report) return { exitCode: 1, stdout: `No eval run "${evalRunId}".` };
    if (args.switches.has('json')) return json(report);
    return { exitCode: 0, stdout: renderEvalReport(report) };
  }
  if (sub === 'trial-cancel') {
    if (!evals.cancelTrialRun) throw new Error(`This workspace's ${EVALS_PORT} provider does not support cancelTrialRun.`);
    const [evalRunId, ...extra] = args.positionals;
    if (evalRunId === undefined || extra.length > 0) {
      throw new Error('Usage: neusym eval trial-cancel <dir> <evalRunId> [--json]');
    }
    const report = await evals.cancelTrialRun(ctx, evalRunId);
    await session.flushEvents();
    if (args.switches.has('json')) return json(report);
    return { exitCode: 0, stdout: `trial run ${report.id}: ${report.state ?? 'cancelled'}` };
  }
  if (sub === 'list') {
    const suite = args.positionals[0];
    if (suite !== undefined) {
      const suites = await evals.listSuites(ctx);
      const found = suites.find((s) => s.suite === suite);
      if (found?.kind === 'trial' && evals.listTrialCases) {
        const trialCases = await evals.listTrialCases(ctx, suite);
        return args.switches.has('json')
          ? json(trialCases)
          : {
              exitCode: 0,
              stdout:
                trialCases.length === 0
                  ? `No trial cases in ${suite}.`
                  : trialCases.map((c) => `${c.id}  #${c.seq}  ${c.name}`).join('\n'),
            };
      }
      const cases = await evals.listCases(ctx, suite);
      return args.switches.has('json') ? json(cases) : { exitCode: 0, stdout: renderCases(cases) };
    }
    const suites = await evals.listSuites(ctx);
    return args.switches.has('json') ? json(suites) : { exitCode: 0, stdout: renderSuites(suites) };
  }
  throw new Error(
    'Usage: neusym eval capture|configure|trial-add|trial-start|trial-status|trial-cancel|run|list|prune <dir> ...'
  );
}

/**
 * `neusym session <dir> <sessionId> [--limit n] [--full] [--json]`: one session from start to end, its
 * summary (with `diagnostics`), its event timeline and the span tree of every trace it made.
 */
async function showSession(session: WorkspaceSession, args: ParsedArgs): Promise<CommandResult> {
  const sessionId = args.positionals[0];
  if (sessionId === undefined) throw new Error('Usage: neusym session <dir> <sessionId> [--limit n] [--full] [--json]');
  const limit = positiveInt(args, 'limit') ?? DEFAULT_EVENT_LIMIT;
  const summary = await session.port<DiagnosticsPort>(DIAGNOSTICS_PORT)?.getSession(session.newContext(), sessionId);
  const events = await session.kernel.readEvents(session.tenantId, { sessionId, limit });
  const spans = await session.readSpans({ sessionId });
  if (!summary && events.length === 0 && spans.length === 0) return { exitCode: 1, stdout: `No recorded session "${sessionId}".` };
  if (args.switches.has('json')) return json({ sessionId, summary, events, spans });
  const more = events.length === limit ? `\n(first ${limit} events; see the rest with neusym events --session ${sessionId} --after ${events.at(-1)!.seq})` : '';
  return { exitCode: 0, stdout: renderSession(sessionId, summary, events, spans, { full: args.switches.has('full') }) + more };
}

/** `neusym sessions <dir> [--limit n] [--json]`: recorded sessions, most recent first. */
async function listSessions(session: WorkspaceSession, args: ParsedArgs): Promise<CommandResult> {
  const diagnostics = requirePort<DiagnosticsPort>(session, DIAGNOSTICS_PORT);
  const limit = positiveInt(args, 'limit');
  const sessions = await diagnostics.listSessions(session.newContext(), limit !== undefined ? { limit } : {});
  return args.switches.has('json') ? json(sessions) : { exitCode: 0, stdout: renderSessions(sessions) };
}

/** `neusym waiting <dir> [--json]`: unified view of pending approvals, unresolved operations, and delivery failures. */
/** The roles a workspace's own configuration names: those its worker-pool serves and its tasks kit may create. */
function configuredRoles(kitConfigs: WorkspaceSession['kitConfigs']): string[] {
  const names = (value: unknown): string[] =>
    Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string' && v !== '*') : [];
  return [...names(kitConfigs['worker-pool']?.allowedRoles), ...names(kitConfigs.tasks?.allowedCreateRoles)];
}

function renderQueueDepths(tenantId: string, depths: readonly TaskQueueDepth[]): string {
  const width = Math.max(5, ...depths.map((d) => d.queue.length));
  return [
    `task queues of tenant ${tenantId}:`,
    `  ${'queue'.padEnd(width)}  ready  leased  dead`,
    ...depths.map(
      (d) => `  ${d.queue.padEnd(width)}  ${String(d.ready).padStart(5)}  ${String(d.leased).padStart(6)}  ${String(d.dead).padStart(4)}`
    ),
    'A queue whose ready count only grows has no worker serving its role.',
  ].join('\n');
}

/**
 * `neusym status <dir> [--role r]... [--json]`: the depth of the tenant's task queues (Step 1.3): the
 * plain `tasks` queue and the queue of each role this workspace's worker-pool serves or its tasks kit
 * may create, plus each `--role`. A task whose role no workspace serves waits for good; its queue's
 * `ready` count is where that shows.
 */
async function showStatus(session: WorkspaceSession, args: ParsedArgs): Promise<CommandResult> {
  const queue = session.port<QueueDriver>(QUEUE_PORT);
  if (!queue) {
    throw new Error('This workspace binds no queue@1 (no loaded kit uses it), so it has no task queues to report.');
  }
  const depths = await readTaskQueueDepths(queue, session.tenantId, [
    ...configuredRoles(session.kitConfigs),
    ...all(args, 'role'),
  ]);
  return args.switches.has('json')
    ? json({ tenantId: session.tenantId, queues: depths })
    : { exitCode: 0, stdout: renderQueueDepths(session.tenantId, depths) };
}

async function showWaiting(session: WorkspaceSession, args: ParsedArgs): Promise<CommandResult> {
  const snapshot = await collectCliWaiting(session);
  return args.switches.has('json') ? json(snapshot) : { exitCode: 0, stdout: renderWaiting(snapshot) };
}

/**
 * The person a decision is recorded for (`--as`). The CLI trusts whoever runs it with the workspace,
 * so it never decides as itself: separation of duties compares this name with the requester's, and
 * the record keeps it as `decidedBy` / `reconciledBy`. (`@neusym/server` takes it from the caller's token.)
 */
function decider(args: ParsedArgs, usage: string): string {
  const actorId = one(args, 'as')?.trim();
  if (!actorId) throw new Error(`Name who decides with --as <actorId>.\n${usage}`);
  return actorId;
}

function renderApproval(approval: ApprovalRecord): string {
  return [
    `approval ${approval.id}: ${approval.status} by ${approval.decidedBy ?? '?'} · tool=${approval.toolName}` +
      (approval.taskId !== undefined ? ` · task=${approval.taskId}` : ''),
    ...(approval.grantId !== undefined ? [`grant ${approval.grantId} (single use, for exactly the approved call)`] : []),
    ...(approval.taskId !== undefined
      ? [`the task waiting on it is woken; neusym work <dir> runs it on`]
      : []),
  ].join('\n');
}

/**
 * `neusym approve <dir> <approvalId> --as <actorId> [--reason text] [--target-state hash] [--json]` and
 * `neusym reject <dir> <approvalId> --as <actorId> [--reason text] [--json]`: decides a pending request.
 * The decision wakes the task waiting on it (its events are delivered before this returns).
 */
async function decideApproval(
  session: WorkspaceSession,
  decision: 'approved' | 'rejected',
  args: ParsedArgs
): Promise<CommandResult> {
  const verb = decision === 'approved' ? 'approve' : 'reject';
  const usage = `Usage: neusym ${verb} <dir> <approvalId> --as <actorId> [--reason text]${decision === 'approved' ? ' [--target-state hash]' : ''} [--json]`;
  const approvals = requirePort<ApprovalsPort>(session, APPROVALS_PORT);
  const [approvalId, ...extra] = args.positionals;
  if (approvalId === undefined || extra.length > 0) throw new Error(usage);
  const ctx = session.newContext({ actorId: decider(args, usage) });
  const reason = one(args, 'reason');
  const targetState = one(args, 'target-state');
  // An approval bound to the state of what its call would change is approved for a state the
  // person saw: show the current one and its hash, and let them pass the hash back. A hash passed
  // back must still be the current state's (when it can be read here): a state that moved since
  // the person checked it is shown again instead of being approved unseen.
  const pending = decision === 'approved' ? await approvals.getApproval(ctx, approvalId) : undefined;
  if (pending?.status === 'pending' && pending.targetStateHash !== undefined && targetState !== undefined) {
    const reading = await session.port<ToolsPort>(TOOLS_PORT)?.readTargetState?.(ctx, pending.toolName, { ...pending.args });
    if (reading !== undefined && reading.hash !== targetState) {
      throw new Error(
        `The state you checked (${targetState.slice(0, 12)}) is not the current state of what ${pending.toolName} would change (${reading.hash.slice(0, 12)}). ` +
          `Run neusym approve <dir> ${approvalId} --as <actorId> without --target-state to see it.`
      );
    }
  }
  if (decision === 'approved' && targetState === undefined) {
    if (pending?.targetStateHash !== undefined) {
      const reading = await session.port<ToolsPort>(TOOLS_PORT)?.readTargetState?.(ctx, pending.toolName, { ...pending.args });
      throw new Error(
        reading
          ? `Approval ${approvalId} is bound to the state of what ${pending.toolName} would change. Its current state is:\n` +
              `${JSON.stringify(reading.state, null, 2)}\n` +
              (reading.hash !== pending.targetStateHash ? 'It changed since the request was made, so this request can no longer be approved.\n' : '') +
              `To approve this state: neusym approve <dir> ${approvalId} --as <actorId> --target-state ${reading.hash}`
          : `Approval ${approvalId} is bound to the state of what ${pending.toolName} would change, which cannot be read here: pass --target-state with the hash of the state you checked.`
      );
    }
  }
  const approval = await approvals.decideApproval(ctx, approvalId, {
    decision,
    ...(reason !== undefined ? { reason } : {}),
    ...(targetState !== undefined ? { currentTargetStateHash: targetState } : {}),
  });
  const deliveryFailures = (await session.flushEvents()).failures ?? [];
  if (args.switches.has('json')) return json({ approval, deliveryFailures });
  return { exitCode: 0, stdout: [renderApproval(approval), ...renderDeliveryFailures(deliveryFailures)].join('\n') };
}

function renderOperation(operation: OperationRecord): string {
  return [
    `operation ${operation.opKey}: ${operation.status} by ${operation.reconciledBy ?? '?'} · tool=${operation.toolName}` +
      (operation.taskId !== undefined ? ` · task=${operation.taskId}` : ''),
    ...(operation.reconciledNote !== undefined ? [`note: ${operation.reconciledNote}`] : []),
  ].join('\n');
}

/**
 * `neusym reconcile <dir> <opKey> <confirmed|rejected> --as <actorId> [--note text] [--error-code c] [--json]`:
 * records what happened to an operation whose outcome is unknown (or that never got past PREPARED),
 * after someone checked the external system. A task held in `reconciling` goes back to the queue once
 * none of its operations is unresolved.
 */
async function reconcileOperation(session: WorkspaceSession, args: ParsedArgs): Promise<CommandResult> {
  const usage =
    'Usage: neusym reconcile <dir> (<opKey> <confirmed|rejected> | --sweep [--limit N]) --as <actorId> [--note text] [--error-code c] [--json]';
  const operations = requirePort<OperationsPort>(session, OPERATIONS_PORT);
  if (args.switches.has('sweep')) {
    if (!operations.sweepUnknown) throw new Error(`Port "${OPERATIONS_PORT}" does not support sweepUnknown.`);
    const ctx = session.newContext({ actorId: decider(args, usage) });
    const rawLimit = one(args, 'limit');
    const limit = rawLimit !== undefined ? Number(rawLimit) : undefined;
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
      throw new Error('--limit must be a positive integer.');
    }
    const summary = await operations.sweepUnknown(ctx, limit !== undefined ? { limit } : undefined);
    const deliveryFailures = (await session.flushEvents()).failures ?? [];
    if (args.switches.has('json')) return json({ ...summary, deliveryFailures });
    return {
      exitCode: 0,
      stdout: [
        `sweepUnknown: scanned=${summary.scanned} confirmed=${summary.confirmed} rejected=${summary.rejected} pending=${summary.pending} escalated=${summary.escalated}`,
        ...renderDeliveryFailures(deliveryFailures),
      ].join('\n'),
    };
  }
  const [opKey, outcome, ...extra] = args.positionals;
  if (opKey === undefined || (outcome !== 'confirmed' && outcome !== 'rejected') || extra.length > 0) throw new Error(usage);
  const ctx = session.newContext({ actorId: decider(args, usage) });
  const note = one(args, 'note');
  const errorCode = one(args, 'error-code');
  if (errorCode !== undefined && outcome !== 'rejected') throw new Error('--error-code describes a rejected operation only.');
  const operation = await operations.reconcileOperation(ctx, opKey, {
    status: outcome === 'confirmed' ? 'CONFIRMED' : 'REJECTED',
    ...(note !== undefined ? { note } : {}),
    ...(errorCode !== undefined ? { errorCode } : {}),
  });
  const deliveryFailures = (await session.flushEvents()).failures ?? [];
  if (args.switches.has('json')) return json({ operation, deliveryFailures });
  return { exitCode: 0, stdout: [renderOperation(operation), ...renderDeliveryFailures(deliveryFailures)].join('\n') };
}

/**
 * `neusym audit anchor <dir> [--json]` prints the head of the tenant's audit chain as an anchor to keep
 * somewhere the store's writers cannot reach. `neusym audit verify <dir> [--anchor <seq>:<hash>]...
 * [--json]` verifies the chain, and that it still holds every anchor given (review #95): a rewrite
 * that recomputed every hash and the head inside the store still fails against an anchor kept outside.
 * Exit code 1 when the chain does not verify.
 */
async function auditCommand(session: WorkspaceSession, sub: string | undefined, args: ParsedArgs): Promise<CommandResult> {
  const audit = requirePort<AuditPort>(session, AUDIT_PORT);
  const ctx = session.newContext();
  if (sub === 'anchor') {
    const anchor = await audit.getAnchor(ctx);
    if (args.switches.has('json')) return json({ anchor: anchor ?? null });
    return {
      exitCode: 0,
      stdout: anchor
        ? `anchor ${anchor.seq}:${anchor.hash} (tenant ${anchor.tenantId})\nkeep it outside this workspace; neusym audit verify <dir> --anchor ${anchor.seq}:${anchor.hash} checks the chain still holds it`
        : `The audit chain of tenant ${ctx.tenantId} is empty: nothing to anchor yet.`,
    };
  }
  if (sub === 'witness') {
    if (!audit.anchorWitness) throw new Error(`Port "${AUDIT_PORT}" does not support anchorWitness.`);
    const witness = await audit.anchorWitness(ctx);
    const outPath = one(args, 'out');
    if (witness && outPath) {
      writeFileSync(resolve(outPath), witness.payload + '\n', 'utf8');
    }
    if (args.switches.has('json')) return json({ witness: witness ?? null });
    return {
      exitCode: 0,
      stdout: witness
        ? `witness ${witness.payload}` + (witness.blobSha256 ? ` (blob sha256:${witness.blobSha256})` : '')
        : `The audit chain of tenant ${ctx.tenantId} is empty: nothing to witness yet.`,
    };
  }
  if (sub === 'verify') {
    const anchors: AuditAnchor[] = all(args, 'anchor').map((raw) => {
      const match = /^([1-9]\d{0,15}):([0-9a-f]{64})$/.exec(raw);
      if (!match) throw new Error(`--anchor is "<seq>:<64 hex digits>", got "${raw}".`);
      return { tenantId: ctx.tenantId, seq: Number(match[1]), hash: match[2]! };
    });
    for (const witnessPath of all(args, 'witness')) {
      const rawText = readFileSync(resolve(witnessPath), 'utf8');
      anchors.push(parseAuditWitnessPayload(rawText));
    }
    const verification = await audit.verifyChain(ctx, anchors.length > 0 ? { anchors } : undefined);
    const exitCode = verification.valid ? 0 : 1;
    if (args.switches.has('json')) return { ...json({ verification, auditChainVerified: verification.valid }), exitCode };
    return {
      exitCode,
      stdout: verification.valid
        ? `audit chain ok: ${verification.count} entr${verification.count === 1 ? 'y' : 'ies'}` +
          (anchors.length > 0 ? `, holds ${anchors.length} anchor(s)` : ' (no anchor given: a rewrite of the whole chain would not show)')
        : `audit chain BROKEN at seq ${verification.brokenAtSeq ?? '?'}: ${verification.reason ?? 'invalid'}`,
    };
  }
  throw new Error('Usage: neusym audit anchor|witness <dir> [--out <file>] [--json] | neusym audit verify <dir> [--anchor <seq>:<hash>]... [--witness <file>]... [--json]');
}

const RELEASE_STATES: readonly ReleaseState[] = [
  'candidate',
  'evaluating',
  'canary',
  'active',
  'blocked',
  'superseded',
  'rolled_back',
  'revoked',
];

const MEMORY_KINDS: readonly MemoryClaimKind[] = ['fact', 'episode', 'preference'];
const MEMORY_STATUSES: readonly MemoryClaimStatus[] = ['candidate', 'verified', 'invalidated'];

function renderProposalLine(p: ProposalRecord): string {
  const verdict = p.verdict ? ` · gate=${p.verdict.passed ? 'PASS' : 'FAIL'} (${p.verdict.suite})` : '';
  const rel = p.releaseId ? ` · release=${p.releaseId}` : '';
  const taint = p.tainted ? ' · tainted' : '';
  return `${p.id}  ${p.state.padEnd(10)}  def=${p.agentDefName}@v${p.baseVersion}${rel}${verdict}${taint}`;
}

function renderReleaseLine(r: ReleaseRecord): string {
  const gate = r.gate ? ` · gate=${r.gate.passed ? 'PASS' : 'FAIL'} (${r.gate.suite})` : '';
  return `${r.id}  ${r.state.padEnd(11)}  ${r.name}@v${r.version}  def=${r.agentDefId}${gate}`;
}

function renderMemoryClaimLine(c: MemoryClaimRecord): string {
  const title = c.title ? ` "${c.title}"` : '';
  return `${c.id}  [${c.status}]  ${c.kind}/${c.scope}${title}  source=${c.source}`;
}

/** `neusym proposals list|get|draft|reject <dir> ...` */
async function proposalsCommand(
  session: WorkspaceSession,
  sub: string | undefined,
  args: ParsedArgs
): Promise<CommandResult> {
  const proposals = requirePort<ProposalsPort>(session, PROPOSALS_PORT);
  if (sub === 'list') {
    const agentDefName = one(args, 'agent-def');
    const targetKind = one(args, 'target-kind');
    if (
      targetKind !== undefined &&
      targetKind !== 'agent_def' &&
      targetKind !== 'skill' &&
      targetKind !== 'rule_table' &&
      targetKind !== 'model_route' &&
      targetKind !== 'constraint_set'
    ) {
      throw new Error('--target-kind must be agent_def, skill, rule_table, model_route, or constraint_set.');
    }
    const targetName = one(args, 'target-name');
    const state = one(args, 'state');
    if (state !== undefined && !PROPOSAL_STATES.includes(state as ProposalState)) {
      throw new Error(`--state must be one of ${PROPOSAL_STATES.join(', ')}, got "${state}".`);
    }
    const list = await proposals.listProposals(session.newContext(), {
      ...(agentDefName !== undefined ? { agentDefName } : {}),
      ...(targetKind !== undefined ? { targetKind: targetKind as ReleaseTargetKind } : {}),
      ...(targetName !== undefined ? { targetName } : {}),
      ...(state !== undefined ? { state: state as ProposalState } : {}),
    });
    if (args.switches.has('json')) return json(list);
    return {
      exitCode: 0,
      stdout: list.length === 0 ? 'No proposals recorded.' : list.map(renderProposalLine).join('\n'),
    };
  }
  if (sub === 'get') {
    const [proposalId, ...extra] = args.positionals;
    if (proposalId === undefined || extra.length > 0) {
      throw new Error('Usage: neusym proposals get <dir> <proposalId> [--json]');
    }
    const proposal = await proposals.getProposal(session.newContext(), proposalId);
    if (!proposal) return { exitCode: 1, stdout: `No proposal "${proposalId}".` };
    if (args.switches.has('json')) return json(proposal);
    const lines = [renderProposalLine(proposal)];
    if (proposal.reason) lines.push(`reason: ${proposal.reason}`);
    if (proposal.diff) {
      lines.push(`diff (${proposal.diff.lines.length} line(s)):`);
      for (const l of proposal.diff.lines) {
        const prefix = l.op === 'added' ? '+' : l.op === 'removed' ? '-' : ' ';
        lines.push(`  ${prefix} ${l.text}`);
      }
    }
    return { exitCode: 0, stdout: lines.join('\n') };
  }
  if (sub === 'draft') {
    const [agentDefName, ...extra] = args.positionals;
    if (agentDefName === undefined || extra.length > 0) {
      throw new Error(
        'Usage: neusym proposals draft <dir> <agentDefName> [--target-kind agent_def|skill|rule_table|model_route|constraint_set] [--target-name name] [--auto-route] [--trial-max-cost usd] [--max-runs n] [--as actorId] [--json]'
      );
    }
    const maxRuns = positiveInt(args, 'max-runs');
    let targetKind = one(args, 'target-kind');
    if (
      targetKind !== undefined &&
      targetKind !== 'agent_def' &&
      targetKind !== 'skill' &&
      targetKind !== 'rule_table' &&
      targetKind !== 'model_route' &&
      targetKind !== 'constraint_set'
    ) {
      throw new Error('--target-kind must be agent_def, skill, rule_table, model_route, or constraint_set.');
    }
    const targetName = one(args, 'target-name')?.trim();
    const trialCostRaw = one(args, 'trial-max-cost');
    let trialMaxCost: number | undefined;
    if (trialCostRaw !== undefined) {
      trialMaxCost = Number(trialCostRaw);
      if (!Number.isFinite(trialMaxCost) || trialMaxCost <= 0) {
        throw new Error(`--trial-max-cost must be a positive number, got "${trialCostRaw}".`);
      }
    }
    const actorId = one(args, 'as')?.trim();
    const ctx = session.newContext(actorId ? { actorId } : {});
    if (args.switches.has('auto-route') && targetKind === undefined && proposals.routeDefectsToTargets) {
      const recommendations = await proposals.routeDefectsToTargets(ctx, { limit: 1 });
      const top = recommendations.find((r) => r.targetKind !== undefined);
      if (top?.targetKind) targetKind = top.targetKind;
    }
    const proposal = await proposals.draftProposal(ctx, {
      agentDefName,
      ...(targetKind !== undefined ? { targetKind: targetKind as ReleaseTargetKind } : {}),
      ...(targetName ? { targetName } : {}),
      ...(maxRuns !== undefined ? { maxRuns } : {}),
      ...(trialMaxCost !== undefined ? { trialLimits: { maxCostUsd: trialMaxCost } } : {}),
    });
    const deliveryFailures = (await session.flushEvents()).failures ?? [];
    if (args.switches.has('json')) return json({ proposal, deliveryFailures });
    return {
      exitCode: 0,
      stdout: [renderProposalLine(proposal), ...renderDeliveryFailures(deliveryFailures)].join('\n'),
    };
  }
  if (sub === 'reject') {
    const usage = 'Usage: neusym proposals reject <dir> <proposalId> --as <actorId> --reason <text> [--json]';
    const [proposalId, ...extra] = args.positionals;
    const reason = one(args, 'reason')?.trim();
    if (proposalId === undefined || extra.length > 0 || !reason) throw new Error(usage);
    const ctx = session.newContext({ actorId: decider(args, usage) });
    const proposal = await proposals.rejectProposal(ctx, { proposalId, reason });
    const deliveryFailures = (await session.flushEvents()).failures ?? [];
    if (args.switches.has('json')) return json({ proposal, deliveryFailures });
    return {
      exitCode: 0,
      stdout: [renderProposalLine(proposal), ...renderDeliveryFailures(deliveryFailures)].join('\n'),
    };
  }
  throw new Error('Usage: neusym proposals list|get|draft|reject <dir> ...');
}

/** `neusym releases list|get|evaluate|promote|rollback|revoke|canary <dir> ...` */
async function releasesCommand(
  session: WorkspaceSession,
  sub: string | undefined,
  args: ParsedArgs
): Promise<CommandResult> {
  const releases = requirePort<ReleasesPort>(session, RELEASES_PORT);
  if (sub === 'list') {
    const name = one(args, 'name');
    const state = one(args, 'state');
    if (state !== undefined && !RELEASE_STATES.includes(state as ReleaseState)) {
      throw new Error(`--state must be one of ${RELEASE_STATES.join(', ')}, got "${state}".`);
    }
    const list = await releases.listReleases(session.newContext(), {
      ...(name !== undefined ? { name } : {}),
      ...(state !== undefined ? { state: state as ReleaseState } : {}),
    });
    if (args.switches.has('json')) return json(list);
    return {
      exitCode: 0,
      stdout: list.length === 0 ? 'No releases recorded.' : list.map(renderReleaseLine).join('\n'),
    };
  }
  if (sub === 'get') {
    const [releaseId, ...extra] = args.positionals;
    if (releaseId === undefined || extra.length > 0) {
      throw new Error('Usage: neusym releases get <dir> <releaseId> [--json]');
    }
    const release = await releases.getRelease(session.newContext(), releaseId);
    if (!release) return { exitCode: 1, stdout: `No release "${releaseId}".` };
    if (args.switches.has('json')) return json(release);
    return { exitCode: 0, stdout: renderReleaseLine(release) };
  }
  if (sub === 'evaluate') {
    const usage =
      'Usage: neusym releases evaluate <dir> <releaseId> --suite <suite> [--repeats n] [--max-judge-cost usd] [--json]';
    const [releaseId, ...extra] = args.positionals;
    const suite = one(args, 'suite')?.trim();
    if (releaseId === undefined || extra.length > 0 || !suite) throw new Error(usage);
    const repeats = positiveInt(args, 'repeats');
    const costRaw = one(args, 'max-judge-cost');
    const maxJudgeCostUsd = costRaw === undefined ? undefined : Number(costRaw);
    if (maxJudgeCostUsd !== undefined && (!Number.isFinite(maxJudgeCostUsd) || maxJudgeCostUsd < 0)) {
      throw new Error(`--max-judge-cost must be a non-negative number, got "${costRaw}".`);
    }
    const release = await releases.evaluateRelease(session.newContext(), {
      releaseId,
      suite,
      ...(repeats !== undefined ? { repeats } : {}),
      ...(maxJudgeCostUsd !== undefined ? { maxJudgeCostUsd } : {}),
    });
    const deliveryFailures = (await session.flushEvents()).failures ?? [];
    const exitCode = release.gate?.passed === false ? 1 : 0;
    if (args.switches.has('json')) return { exitCode, stdout: JSON.stringify({ release, deliveryFailures }, null, 2) };
    const reasons = release.gate && release.gate.reasons.length > 0 ? [`reasons: ${release.gate.reasons.join('; ')}`] : [];
    return {
      exitCode,
      stdout: [renderReleaseLine(release), ...reasons, ...renderDeliveryFailures(deliveryFailures)].join('\n'),
    };
  }
  if (sub === 'promote') {
    const usage =
      'Usage: neusym releases promote <dir> <releaseId> --as <actorId> [--eval-run id] [--allow-cost-increase] [--bootstrap] [--json]';
    const [releaseId, ...extra] = args.positionals;
    if (releaseId === undefined || extra.length > 0) throw new Error(usage);
    const ctx = session.newContext({ actorId: decider(args, usage) });
    const evalRunId = one(args, 'eval-run');
    const release = await releases.promote(ctx, {
      releaseId,
      ...(evalRunId !== undefined ? { evalRunId } : {}),
      ...(args.switches.has('allow-cost-increase') ? { allowCostIncrease: true } : {}),
      ...(args.switches.has('bootstrap') ? { bootstrap: true } : {}),
    });
    const deliveryFailures = (await session.flushEvents()).failures ?? [];
    if (args.switches.has('json')) return json({ release, deliveryFailures });
    return {
      exitCode: 0,
      stdout: [renderReleaseLine(release), ...renderDeliveryFailures(deliveryFailures)].join('\n'),
    };
  }
  if (sub === 'rollback') {
    const usage = 'Usage: neusym releases rollback <dir> --as <actorId> [--name name] [--to releaseId] [--reason text] [--json]';
    if (args.positionals.length > 0) throw new Error(usage);
    const ctx = session.newContext({ actorId: decider(args, usage) });
    const name = one(args, 'name');
    const toReleaseId = one(args, 'to');
    const reason = one(args, 'reason');
    const release = await releases.rollback(ctx, {
      ...(name !== undefined ? { name } : {}),
      ...(toReleaseId !== undefined ? { toReleaseId } : {}),
      ...(reason !== undefined ? { reason } : {}),
    });
    const deliveryFailures = (await session.flushEvents()).failures ?? [];
    if (args.switches.has('json')) return json({ release, deliveryFailures });
    return {
      exitCode: 0,
      stdout: [renderReleaseLine(release), ...renderDeliveryFailures(deliveryFailures)].join('\n'),
    };
  }
  if (sub === 'revoke') {
    const usage = 'Usage: neusym releases revoke <dir> <releaseId> --as <actorId> --reason <text> [--json]';
    const [releaseId, ...extra] = args.positionals;
    const reason = one(args, 'reason')?.trim();
    if (releaseId === undefined || extra.length > 0 || !reason) throw new Error(usage);
    const ctx = session.newContext({ actorId: decider(args, usage) });
    const release = await releases.revokeRelease(ctx, { releaseId, reason });
    const deliveryFailures = (await session.flushEvents()).failures ?? [];
    if (args.switches.has('json')) return json({ release, deliveryFailures });
    return {
      exitCode: 0,
      stdout: [renderReleaseLine(release), ...renderDeliveryFailures(deliveryFailures)].join('\n'),
    };
  }
  if (sub === 'canary') return releasesCanary(session, releases, args);
  throw new Error('Usage: neusym releases list|get|evaluate|promote|rollback|revoke|canary <dir> ...');
}

/**
 * `neusym releases canary <dir> start <releaseId> --as <actorId> [--eval-run id] [--stages 5,25,100]
 * [--min-samples n] [--max-error-delta x] [--max-cost-ratio x] [--auto-promote kinds] [--allow-cost-increase] [--json]`,
 * `neusym releases canary <dir> status <name> [--json]` and
 * `neusym releases canary <dir> abort <name> --as <actorId> --reason <text> [--json]`.
 */
async function releasesCanary(session: WorkspaceSession, releases: ReleasesPort, args: ParsedArgs): Promise<CommandResult> {
  const usage =
    'Usage: neusym releases canary <dir> start <releaseId> --as <actorId> [--eval-run id] [--stages 5,25,100] [--min-samples n] [--max-error-delta x] [--max-cost-ratio x] [--auto-promote kinds] [--allow-cost-increase] [--json]\n' +
    '       neusym releases canary <dir> status <name> [--json]\n' +
    '       neusym releases canary <dir> abort <name> --as <actorId> --reason <text> [--json]';
  const [action, target, ...extra] = args.positionals;
  if (target === undefined || extra.length > 0) throw new Error(usage);
  const number = (flag: string): number | undefined => {
    const raw = one(args, flag);
    if (raw === undefined) return undefined;
    const n = Number(raw);
    if (!Number.isFinite(n)) throw new Error(`--${flag} must be a number.\n${usage}`);
    return n;
  };
  if (action === 'status') {
    const [release] = await releases.listReleases(session.newContext({}), { name: target, state: 'canary' });
    if (!release) throw new Error(`Release name "${target}" has no release in canary.`);
    if (args.switches.has('json')) return json(release);
    const c = release.canary;
    return {
      exitCode: 0,
      stdout: [
        renderReleaseLine(release),
        ...(c !== undefined
          ? [`canary stage ${c.stageIndex + 1}: ${c.currentStagePercent}% · ${c.stageSamples} sample(s), ${c.stageFailures} failed · ${c.totalSamples} in total`]
          : []),
      ].join('\n'),
    };
  }
  if (action === 'start') {
    if (!releases.startCanary) throw new Error(`${RELEASES_PORT} provider does not support canaries.`);
    const ctx = session.newContext({ actorId: decider(args, usage) });
    const stages = one(args, 'stages');
    const minSamples = number('min-samples');
    const maxErrorRateDelta = number('max-error-delta');
    const maxCostRatioDelta = number('max-cost-ratio');
    const autoPromote = one(args, 'auto-promote');
    const policy = {
      ...(stages !== undefined ? { stagesPercent: stages.split(',').map((p) => Number(p.trim())) } : {}),
      ...(minSamples !== undefined ? { minSamplesPerStage: minSamples } : {}),
      ...(maxErrorRateDelta !== undefined ? { maxErrorRateDelta } : {}),
      ...(maxCostRatioDelta !== undefined ? { maxCostRatioDelta } : {}),
      ...(autoPromote !== undefined
        ? { autoPromoteTargets: autoPromote.split(',').map((k) => k.trim()).filter((k) => k.length > 0) as ReleaseTargetKind[] }
        : {}),
    };
    const evalRunId = one(args, 'eval-run');
    const release = await releases.startCanary(ctx, {
      releaseId: target,
      ...(evalRunId !== undefined ? { evalRunId } : {}),
      ...(args.switches.has('allow-cost-increase') ? { allowCostIncrease: true } : {}),
      ...(Object.keys(policy).length > 0 ? { policy } : {}),
    });
    const deliveryFailures = (await session.flushEvents()).failures ?? [];
    if (args.switches.has('json')) return json({ release, deliveryFailures });
    return { exitCode: 0, stdout: [renderReleaseLine(release), ...renderDeliveryFailures(deliveryFailures)].join('\n') };
  }
  if (action === 'abort') {
    if (!releases.abortCanary) throw new Error(`${RELEASES_PORT} provider does not support aborting canaries.`);
    const reason = one(args, 'reason')?.trim();
    if (!reason) throw new Error(usage);
    const ctx = session.newContext({ actorId: decider(args, usage) });
    const release = await releases.abortCanary(ctx, { name: target, reason });
    const deliveryFailures = (await session.flushEvents()).failures ?? [];
    if (args.switches.has('json')) return json({ release, deliveryFailures });
    return { exitCode: 0, stdout: [renderReleaseLine(release), ...renderDeliveryFailures(deliveryFailures)].join('\n') };
  }
  throw new Error(usage);
}

/** `neusym memory claims|verify|invalidate|export <dir> ...` */
async function memoryCommand(
  session: WorkspaceSession,
  sub: string | undefined,
  args: ParsedArgs
): Promise<CommandResult> {
  const memory = requirePort<MemoryPort>(session, MEMORY_PORT);
  if (sub === 'claims') {
    const query = one(args, 'query');
    const sourceId = one(args, 'source');
    const limit = positiveInt(args, 'limit');
    const kinds = all(args, 'kind');
    for (const k of kinds) {
      if (!MEMORY_KINDS.includes(k as MemoryClaimKind)) {
        throw new Error(`--kind must be one of ${MEMORY_KINDS.join(', ')}, got "${k}".`);
      }
    }
    const statuses = all(args, 'status');
    for (const s of statuses) {
      if (!MEMORY_STATUSES.includes(s as MemoryClaimStatus)) {
        throw new Error(`--status must be one of ${MEMORY_STATUSES.join(', ')}, got "${s}".`);
      }
    }
    const actorId = one(args, 'as')?.trim();
    const ctx = session.newContext(actorId ? { actorId } : {});
    const claims = await memory.queryClaims(ctx, {
      ...(query !== undefined ? { query } : {}),
      ...(kinds.length > 0 ? { kinds: kinds as MemoryClaimKind[] } : {}),
      ...(statuses.length > 0 ? { statuses: statuses as MemoryClaimStatus[] } : {}),
      ...(sourceId !== undefined ? { sourceId } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    if (args.switches.has('json')) return json(claims);
    return {
      exitCode: 0,
      stdout: claims.length === 0 ? 'No memory claims found.' : claims.map(renderMemoryClaimLine).join('\n'),
    };
  }
  if (sub === 'verify') {
    const usage = 'Usage: neusym memory verify <dir> <claimId> --as <actorId> [--json]';
    const [claimId, ...extra] = args.positionals;
    if (claimId === undefined || extra.length > 0) throw new Error(usage);
    const ctx = session.newContext({ actorId: decider(args, usage) });
    const claim = await memory.verifyClaim(ctx, claimId);
    const deliveryFailures = (await session.flushEvents()).failures ?? [];
    if (args.switches.has('json')) return json({ claim, deliveryFailures });
    return {
      exitCode: 0,
      stdout: [renderMemoryClaimLine(claim), ...renderDeliveryFailures(deliveryFailures)].join('\n'),
    };
  }
  if (sub === 'invalidate') {
    const usage = 'Usage: neusym memory invalidate <dir> <claimId> --as <actorId> [--reason text] [--json]';
    const [claimId, ...extra] = args.positionals;
    if (claimId === undefined || extra.length > 0) throw new Error(usage);
    const ctx = session.newContext({ actorId: decider(args, usage) });
    const reason = one(args, 'reason');
    const claim = await memory.invalidateClaim(ctx, claimId, reason);
    const deliveryFailures = (await session.flushEvents()).failures ?? [];
    if (args.switches.has('json')) return json({ claim, deliveryFailures });
    return {
      exitCode: 0,
      stdout: [renderMemoryClaimLine(claim), ...renderDeliveryFailures(deliveryFailures)].join('\n'),
    };
  }
  if (sub === 'export') {
    const actorId = one(args, 'as')?.trim();
    const ctx = session.newContext(actorId ? { actorId } : {});
    const markdown = await memory.exportAuditMarkdown(ctx);
    return args.switches.has('json') ? json({ markdown }) : { exitCode: 0, stdout: markdown };
  }
  throw new Error('Usage: neusym memory claims|verify|invalidate|export <dir> ...');
}

/** `neusym kill-switch status|on|off <dir> ...` */
async function killSwitchCommand(
  session: WorkspaceSession,
  sub: string | undefined,
  args: ParsedArgs
): Promise<CommandResult> {
  const budget = requirePort<BudgetPort>(session, BUDGET_PORT);
  if (sub === 'status') {
    const enabled = await budget.isKillSwitchEnabled(session.newContext());
    if (args.switches.has('json')) return json({ tenantId: session.tenantId, enabled });
    return {
      exitCode: 0,
      stdout: `kill-switch (${session.tenantId}): ${enabled ? 'ENABLED' : 'disabled'}`,
    };
  }
  if (sub === 'on' || sub === 'off') {
    const usage = `Usage: neusym kill-switch ${sub} <dir> --as <actorId> [--reason text] [--json]`;
    if (args.positionals.length > 0) throw new Error(usage);
    const ctx = session.newContext({ actorId: decider(args, usage) });
    const enabled = sub === 'on';
    const reason = one(args, 'reason');
    await budget.setKillSwitch(ctx, enabled, reason);
    const deliveryFailures = (await session.flushEvents()).failures ?? [];
    if (args.switches.has('json')) return json({ tenantId: session.tenantId, enabled, ...(reason ? { reason } : {}), deliveryFailures });
    return {
      exitCode: 0,
      stdout: [
        `kill-switch (${session.tenantId}): ${enabled ? 'ENABLED' : 'disabled'}${reason ? ` · reason=${reason}` : ''}`,
        ...renderDeliveryFailures(deliveryFailures),
      ].join('\n'),
    };
  }
  throw new Error('Usage: neusym kill-switch status|on|off <dir> ...');
}

/** `neusym simulate <dir> --file <candidates.json> [--id simId] [--goal goalId] [--goal-revision n] [--as actorId] [--json]` */
async function simulateCommand(session: WorkspaceSession, args: ParsedArgs): Promise<CommandResult> {
  const usage =
    'Usage: neusym simulate <dir> (--file <candidates.json> [--id simId] [--goal goalId] [--goal-revision n] | --get <simId>) [--as actorId] [--json]';
  const tools = requirePort<ToolsPort>(session, TOOLS_PORT);
  const getId = one(args, 'get');
  const file = one(args, 'file');
  if ((getId === undefined && file === undefined) || (getId !== undefined && file !== undefined)) {
    throw new Error(usage);
  }
  const actorId = one(args, 'as')?.trim();
  const ctx = session.newContext(actorId ? { actorId } : {});

  if (getId !== undefined) {
    if (!tools.getTool('simulation.get_run')) {
      throw new Error('This workspace loads no simulation kit providing tool "simulation.get_run".');
    }
    const res = await tools.invoke(ctx, { toolName: 'simulation.get_run', args: { id: getId } });
    if (res.status !== 'ok') {
      throw new Error(`simulation.get_run failed (${res.status}): ${res.reason ?? 'unknown error'}`);
    }
    const data = res.data as { found?: boolean; simulation?: Record<string, unknown> } | undefined;
    if (!data?.found || !data.simulation) return { exitCode: 1, stdout: `No simulation "${getId}".` };
    return args.switches.has('json')
      ? json(data.simulation)
      : { exitCode: 0, stdout: JSON.stringify(data.simulation, null, 2) };
  }

  if (!tools.getTool('simulation.search_candidates')) {
    throw new Error('This workspace loads no simulation kit providing tool "simulation.search_candidates".');
  }
  const parsed = JSON.parse(readFileSync(resolve(file!), 'utf8')) as unknown;
  let simArgs: Record<string, unknown>;
  if (Array.isArray(parsed)) {
    simArgs = { candidates: parsed };
  } else if (parsed && typeof parsed === 'object' && Array.isArray((parsed as { candidates?: unknown }).candidates)) {
    simArgs = { ...(parsed as Record<string, unknown>) };
  } else {
    throw new Error('--file must contain a JSON array of candidates or an object with a "candidates" array.');
  }
  const id = one(args, 'id');
  const goalId = one(args, 'goal');
  const goalRevision = positiveInt(args, 'goal-revision');
  if (id !== undefined) simArgs.id = id;
  if (goalId !== undefined) simArgs.goalId = goalId;
  if (goalRevision !== undefined) simArgs.goalRevision = goalRevision;

  const res = await tools.invoke(ctx, { toolName: 'simulation.search_candidates', args: simArgs });
  const deliveryFailures = (await session.flushEvents()).failures ?? [];
  if (res.status !== 'ok') {
    throw new Error(`simulation.search_candidates did not complete (${res.status}): ${res.reason ?? 'refused'}`);
  }
  const simulation = (res.data as { simulation?: Record<string, unknown> } | undefined)?.simulation;
  if (args.switches.has('json')) return json({ simulation, deliveryFailures });
  const sim = simulation as
    | {
        id: string;
        recommendedCandidateId?: string;
        reportBlobDigest: string;
        candidates: readonly {
          candidateId: string;
          feasible: boolean;
          score: number;
          deniedCount: number;
          requiresApprovalCount: number;
          dryRunSideEffectCount: number;
        }[];
      }
    | undefined;
  const lines = [
    `simulation ${sim?.id ?? '?'}: recommended=${sim?.recommendedCandidateId ?? 'none'} · digest=${sim?.reportBlobDigest ?? '?'}`,
    ...(sim?.candidates ?? []).map(
      (c) =>
        `  ${c.candidateId}  ${c.feasible ? 'feasible  ' : 'infeasible'}  score=${c.score}  sideEffects=${c.dryRunSideEffectCount}  approvals=${c.requiresApprovalCount}  denied=${c.deniedCount}`
    ),
    ...renderDeliveryFailures(deliveryFailures),
  ];
  return { exitCode: 0, stdout: lines.join('\n') };
}

const DAY_MS = 24 * 60 * 60 * 1000;

async function retentionCommand(
  session: WorkspaceSession,
  sub: string | undefined,
  args: ParsedArgs
): Promise<CommandResult> {
  if (sub !== 'prune') {
    throw new Error(`Unknown retention subcommand "${sub ?? ''}". Expected: prune.`);
  }
  const daysRaw = one(args, 'days');
  const beforeRaw = one(args, 'before');
  if (daysRaw !== undefined && beforeRaw !== undefined) {
    throw new Error('Pass either --days or --before, not both.');
  }
  if (daysRaw === undefined && beforeRaw === undefined) {
    throw new Error('retention prune requires --days <n> or --before <iso>.');
  }
  const ctx = session.newContext();
  let beforeIso: string;
  if (beforeRaw !== undefined) {
    const parsed = Date.parse(beforeRaw);
    if (!Number.isFinite(parsed)) {
      throw new Error(`Invalid --before timestamp "${beforeRaw}".`);
    }
    beforeIso = new Date(parsed).toISOString();
  } else {
    const days = Number(daysRaw);
    if (!Number.isFinite(days) || days < 0) {
      throw new Error(`--days must be a non-negative finite number, got "${daysRaw}".`);
    }
    beforeIso = new Date(ctx.nowMs() - days * DAY_MS).toISOString();
  }

  const rawTargets = all(args, 'target')
    .flatMap((t) => t.split(','))
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
  const targets: RetentionTarget[] = [];
  for (const t of rawTargets) {
    if (!isRetentionTarget(t)) {
      throw new Error(`--target must be one of ${RETENTION_TARGETS.join(', ')}, got "${t}".`);
    }
    targets.push(t);
  }
  let summary: RetentionPruneResult;
  try {
    summary = await pruneRetention(session.kernel, ctx, { beforeIso, ...(targets.length > 0 ? { targets } : {}) });
  } catch (err) {
    if (err instanceof RetentionTargetUnavailableError) {
      throw new Error(`This workspace cannot prune ${err.target}: ${err.message} Nothing was pruned.`);
    }
    throw err;
  }
  if (args.switches.has('json')) return json(summary);
  const lines = [`retention prune (${session.tenantId}) before ${beforeIso}:`];
  const { tasks, activity, feedback, evals, events } = summary;
  if (tasks) lines.push(`  tasks: removed=${tasks.removedTasks} runs=${tasks.removedRuns} kept=${tasks.keptTasks}`);
  if (activity) lines.push(`  activity: removed=${activity.removed} kept=${activity.kept}`);
  if (feedback) lines.push(`  feedback: removed=${feedback.removed} kept=${feedback.kept}`);
  if (evals) lines.push(`  evals: removed=${evals.removed} kept=${evals.kept}`);
  if (events) {
    lines.push(
      `  events: removed=${events.removed} kept=${events.kept}${events.upToSeq !== undefined ? ` upToSeq=${events.upToSeq}` : ''}`
    );
  }
  return { exitCode: 0, stdout: lines.join('\n') };
}

const VALID_CLI_EFFECTS: ReadonlySet<ActionEffectKind> = new Set(['read', 'draft', 'execute', 'commit']);
const VALID_CLI_GOAL_STATUSES: ReadonlySet<GoalStatus> = new Set(['active', 'achieved', 'paused', 'cancelled']);
const VALID_CLI_PLAN_STATUSES: ReadonlySet<PlanStatus> = new Set(['active', 'paused', 'completed', 'cancelled']);

/** `neusym defects define|tag|list <dir> ...` */
async function defectsCommand(
  session: WorkspaceSession,
  sub: string | undefined,
  args: ParsedArgs
): Promise<CommandResult> {
  const diagnostics = requirePort<DiagnosticsPort>(session, DIAGNOSTICS_PORT);
  const actorId = one(args, 'as')?.trim();
  const ctx = session.newContext(actorId ? { actorId } : {});
  if (sub === 'define') {
    if (!diagnostics.registerDefectDefinition) {
      throw new Error(`This workspace's ${DIAGNOSTICS_PORT} provider does not support defect definitions.`);
    }
    const [id, ...extra] = args.positionals;
    const title = one(args, 'title')?.trim();
    const severity = one(args, 'severity');
    if (!id || extra.length > 0 || !title || !severity || !DEFECT_SEVERITIES.includes(severity as DefectSeverity)) {
      throw new Error(
        `Usage: neusym defects define <dir> <defectId> --title <text> --severity ${DEFECT_SEVERITIES.join('|')} [--remediation-target t] [--description text] [--as actorId] [--json]`
      );
    }
    const ownerLayer = one(args, 'owner-layer')?.trim();
    if (ownerLayer !== undefined && !DEFECT_OWNER_LAYERS.includes(ownerLayer as DefectOwnerLayer)) {
      throw new Error(`--owner-layer must be one of ${DEFECT_OWNER_LAYERS.join(', ')}.`);
    }
    const remediationTarget = one(args, 'remediation-target')?.trim();
    const description = one(args, 'description');
    const definition = await diagnostics.registerDefectDefinition(ctx, {
      id,
      title,
      severity: severity as DefectSeverity,
      ...(ownerLayer !== undefined ? { ownerLayer: ownerLayer as DefectOwnerLayer } : {}),
      ...(remediationTarget ? { remediationTarget } : {}),
      ...(description !== undefined ? { description } : {}),
    });
    await session.flushEvents();
    if (args.switches.has('json')) return json(definition);
    return { exitCode: 0, stdout: `defect ${definition.id} [${definition.severity}] "${definition.title}"` };
  }
  if (sub === 'tag') {
    if (!diagnostics.tagRunDefect) {
      throw new Error(`This workspace's ${DIAGNOSTICS_PORT} provider does not support run defects.`);
    }
    const [runId, defectId, ...extra] = args.positionals;
    if (!runId || !defectId || extra.length > 0) {
      throw new Error(
        'Usage: neusym defects tag <dir> <runId> <defectId> [--source validator|verifier|tool|person] [--summary text] [--evidence id] [--dedupe-key k] [--as actorId] [--json]'
      );
    }
    const source = one(args, 'source') ?? 'person';
    if (!RUN_DEFECT_SOURCES.includes(source as RunDefectSource)) {
      throw new Error(`--source must be one of ${RUN_DEFECT_SOURCES.join(', ')}.`);
    }
    const summary = one(args, 'summary');
    const evidenceArtifactId = one(args, 'evidence')?.trim();
    const dedupeKey = one(args, 'dedupe-key')?.trim();
    const record = await diagnostics.tagRunDefect(ctx, {
      runId,
      defectId,
      source: source as RunDefectSource,
      ...(summary !== undefined ? { summary } : {}),
      ...(evidenceArtifactId ? { evidenceArtifactId } : {}),
      ...(dedupeKey ? { dedupeKey } : {}),
    });
    await session.flushEvents();
    if (args.switches.has('json')) return json(record);
    return { exitCode: 0, stdout: `defect tag ${record.id}: run=${record.runId} defect=${record.defectId} (${record.source})` };
  }
  if (sub === 'list') {
    if (args.switches.has('definitions')) {
      if (!diagnostics.listDefectDefinitions) {
        throw new Error(`This workspace's ${DIAGNOSTICS_PORT} provider does not support defect definitions.`);
      }
      const defs = await diagnostics.listDefectDefinitions(ctx);
      if (args.switches.has('json')) return json(defs);
      return {
        exitCode: 0,
        stdout: defs.length === 0 ? 'No defect definitions.' : defs.map((d) => `${d.id}  [${d.severity}]  ${d.title}`).join('\n'),
      };
    }
    if (!diagnostics.listRunDefects) {
      throw new Error(`This workspace's ${DIAGNOSTICS_PORT} provider does not support run defects.`);
    }
    const runId = one(args, 'run')?.trim();
    const defectId = one(args, 'defect')?.trim();
    const limit = positiveInt(args, 'limit');
    const list = await diagnostics.listRunDefects(ctx, {
      ...(runId ? { runId } : {}),
      ...(defectId ? { defectId } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    if (args.switches.has('json')) return json(list);
    return {
      exitCode: 0,
      stdout:
        list.length === 0
          ? 'No run defects recorded.'
          : list.map((r) => `${r.id}  run=${r.runId}  defect=${r.defectId}  source=${r.source}`).join('\n'),
    };
  }
  throw new Error('Usage: neusym defects define|tag|list <dir> ...');
}

/** `neusym grants list|issue|revoke|seal|unseal <dir> ...` */
async function grantsCommand(
  session: WorkspaceSession,
  sub: string | undefined,
  args: ParsedArgs
): Promise<CommandResult> {
  const grants = requirePort<GrantsPort>(session, GRANTS_PORT);
  if (sub === 'list') {
    const goalId = one(args, 'goal')?.trim();
    const status = one(args, 'status');
    if (status !== undefined && status !== 'active' && status !== 'revoked') {
      throw new Error('--status must be "active" or "revoked".');
    }
    const ctx = session.newContext();
    const list = await grants.listGrants(ctx, {
      ...(goalId ? { goalId } : {}),
      ...(status !== undefined ? { status: status as GrantStatus } : {}),
    });
    const standingSeals = args.switches.has('seals') && grants.listStandingSeals ? await grants.listStandingSeals(ctx) : undefined;
    if (args.switches.has('json')) {
      return json(standingSeals !== undefined ? { grants: list, standingSeals } : list);
    }
    const lines = list.map((g) => `${g.id}  [${g.status}]  tools=${g.tools.join(',')}  effects=${g.effects.join(',')}`);
    if (standingSeals) {
      for (const s of standingSeals) {
        lines.push(`seal:${s.id}  [${s.active ? 'active' : 'revoked'}]  workKind=${s.workKind}  tools=${s.tools.join(',')}`);
      }
    }
    return { exitCode: 0, stdout: lines.length === 0 ? 'No grants recorded.' : lines.join('\n') };
  }
  if (sub === 'issue') {
    const tools = all(args, 'tool').map((t) => t.trim()).filter(Boolean);
    if (tools.length === 0) {
      throw new Error('Usage: neusym grants issue <dir> --tool <name>... [--effect read|draft|execute|commit]... [--as actorId] [--json]');
    }
    const effectsRaw = all(args, 'effect');
    for (const e of effectsRaw) {
      if (!VALID_CLI_EFFECTS.has(e as ActionEffectKind)) {
        throw new Error(`--effect must be read, draft, execute, or commit, got "${e}".`);
      }
    }
    const actor = one(args, 'as')?.trim();
    const ctx = session.newContext(actor ? { actorId: actor } : {});
    const id = one(args, 'id')?.trim();
    const targetActorId = one(args, 'actor')?.trim();
    const goalId = one(args, 'goal')?.trim();
    const goalRevision = positiveInt(args, 'goal-revision');
    const taskId = one(args, 'task')?.trim();
    const opKey = one(args, 'op-key')?.trim();
    const paramsHash = one(args, 'params-hash')?.trim();
    const maxUses = positiveInt(args, 'max-uses');
    const policyVersion = one(args, 'policy-version')?.trim();
    const grant = await grants.issueGrant(ctx, {
      ...(id ? { id } : {}),
      ...(policyVersion ? { policyVersion } : {}),
      ...(targetActorId ? { actorId: targetActorId } : {}),
      ...(goalId ? { goalId } : {}),
      ...(goalRevision !== undefined ? { goalRevision } : {}),
      ...(taskId ? { taskId } : {}),
      ...(opKey ? { opKey } : {}),
      ...(paramsHash ? { paramsHash } : {}),
      tools,
      ...(effectsRaw.length > 0 ? { effects: effectsRaw as ActionEffectKind[] } : {}),
      ...(maxUses !== undefined ? { maxUses } : {}),
    });
    await session.flushEvents();
    if (args.switches.has('json')) return json(grant);
    return { exitCode: 0, stdout: `grant ${grant.id}: active · tools=${grant.tools.join(',')} · effects=${grant.effects.join(',')}` };
  }
  if (sub === 'revoke') {
    const usage = 'Usage: neusym grants revoke <dir> <grantId> --as <actorId> [--reason text] [--json]';
    const [grantId, ...extra] = args.positionals;
    if (!grantId || extra.length > 0) throw new Error(usage);
    const ctx = session.newContext({ actorId: decider(args, usage) });
    const reason = one(args, 'reason');
    const grant = await grants.revokeGrant(ctx, grantId, reason);
    await session.flushEvents();
    if (args.switches.has('json')) return json(grant);
    return { exitCode: 0, stdout: `grant ${grant.id}: ${grant.status}` };
  }
  if (sub === 'seal') {
    const workKind = one(args, 'work-kind')?.trim();
    const tools = all(args, 'tool').map((t) => t.trim()).filter(Boolean);
    if (!workKind || tools.length === 0) {
      throw new Error('Usage: neusym grants seal <dir> --work-kind <label> --tool <name>... [--effect read|draft|execute]... [--id id] [--as actorId] [--json]');
    }
    const effectsRaw = all(args, 'effect');
    for (const e of effectsRaw) {
      if (!VALID_CLI_EFFECTS.has(e as ActionEffectKind)) {
        throw new Error(`--effect must be read, draft, or execute, got "${e}".`);
      }
    }
    const actor = one(args, 'as')?.trim();
    const ctx = session.newContext(actor ? { actorId: actor } : {});
    const id = one(args, 'id')?.trim();
    const policyVersion = one(args, 'policy-version')?.trim();
    const seal = await grants.issueStandingSeal(ctx, {
      ...(id ? { id } : {}),
      workKind,
      ...(policyVersion ? { policyVersion } : {}),
      tools,
      ...(effectsRaw.length > 0 ? { effects: effectsRaw as ActionEffectKind[] } : {}),
    });
    await session.flushEvents();
    if (args.switches.has('json')) return json(seal);
    return { exitCode: 0, stdout: `standing seal ${seal.id}: active · workKind=${seal.workKind} · tools=${seal.tools.join(',')}` };
  }
  if (sub === 'unseal') {
    const usage = 'Usage: neusym grants unseal <dir> <sealId> --as <actorId> [--json]';
    const [sealId, ...extra] = args.positionals;
    if (!sealId || extra.length > 0) throw new Error(usage);
    const ctx = session.newContext({ actorId: decider(args, usage) });
    const seal = await grants.revokeStandingSeal(ctx, sealId);
    await session.flushEvents();
    if (args.switches.has('json')) return json(seal);
    return { exitCode: 0, stdout: `standing seal ${seal.id}: revoked` };
  }
  throw new Error('Usage: neusym grants list|issue|revoke|seal|unseal <dir> ...');
}

/** `neusym budget status|set <dir> ...` */
async function budgetCommand(
  session: WorkspaceSession,
  sub: string | undefined,
  args: ParsedArgs
): Promise<CommandResult> {
  const budget = requirePort<BudgetPort>(session, BUDGET_PORT);
  const scopeId = one(args, 'scope')?.trim() || args.positionals[0]?.trim();
  if (sub === 'status') {
    if (!scopeId) throw new Error('Usage: neusym budget status <dir> --scope <scopeId> [--json]');
    const ledger = await budget.getScopeBudget(session.newContext(), scopeId);
    if (!ledger) return { exitCode: 1, stdout: `No budget scope "${scopeId}".` };
    if (args.switches.has('json')) return json(ledger);
    return {
      exitCode: 0,
      stdout: `budget ${ledger.scopeId}: usedSteps=${ledger.usedSteps} usedActions=${ledger.usedActions} usedTokens=${ledger.usedTokens} usedCostUsd=${ledger.usedCostUsd.toFixed(4)}`,
    };
  }
  if (sub === 'set') {
    if (!scopeId) {
      throw new Error(
        'Usage: neusym budget set <dir> --scope <scopeId> [--max-cost usd] [--max-tokens n] [--max-steps n] [--max-actions n] [--max-duration-ms ms] [--as actorId] [--json]'
      );
    }
    const limits: BudgetLimits = {};
    const costRaw = one(args, 'max-cost');
    if (costRaw !== undefined) {
      const n = Number(costRaw);
      if (!Number.isFinite(n) || n < 0) throw new Error(`--max-cost must be a non-negative number, got "${costRaw}".`);
      limits.maxCostUsd = n;
    }
    for (const [flag, key] of [
      ['max-tokens', 'maxTokens'],
      ['max-steps', 'maxSteps'],
      ['max-actions', 'maxActions'],
    ] as const) {
      const raw = one(args, flag);
      if (raw !== undefined) {
        const n = Number(raw);
        if (!Number.isInteger(n) || n < 0) throw new Error(`--${flag} must be a non-negative integer, got "${raw}".`);
        limits[key] = n;
      }
    }
    const durRaw = one(args, 'max-duration-ms');
    if (durRaw !== undefined) {
      const n = Number(durRaw);
      if (!Number.isInteger(n) || n < 1) throw new Error(`--max-duration-ms must be a positive integer, got "${durRaw}".`);
      limits.maxDurationMs = n;
    }
    // setScopeBudget replaces every limit: with none given the scope would become unlimited.
    if (Object.keys(limits).length === 0) {
      throw new Error(
        'neusym budget set needs at least one of --max-cost, --max-tokens, --max-steps, --max-actions or --max-duration-ms.'
      );
    }
    const actor = one(args, 'as')?.trim();
    const ctx = session.newContext(actor ? { actorId: actor } : {});
    const ledger = await budget.setScopeBudget(ctx, scopeId, limits);
    await session.flushEvents();
    if (args.switches.has('json')) return json(ledger);
    return { exitCode: 0, stdout: `budget ${ledger.scopeId}: limits=${JSON.stringify(ledger.limits)}` };
  }
  throw new Error('Usage: neusym budget status|set <dir> ...');
}

const BLACKBOARD_NOTE_KINDS: readonly BlackboardNoteKind[] = [
  'symbol_map',
  'constraint',
  'interface_spec',
  'discovery',
];

const SAGA_STATUSES: readonly SagaStatus[] = [
  'active',
  'completed',
  'compensating',
  'compensated',
  'needs_reconciliation',
  'compensation_failed',
];

const A2A_DIRECTIONS: readonly A2aExchangeDirection[] = ['inbound', 'outbound'];

/** `neusym blackboard leases|contracts|notes <dir> ...` */
async function blackboardCommand(
  session: WorkspaceSession,
  sub: string | undefined,
  args: ParsedArgs
): Promise<CommandResult> {
  const blackboard = requirePort<BlackboardPort>(session, BLACKBOARD_PORT);
  if (sub === 'leases') {
    const resourceScope = one(args, 'scope')?.trim();
    const holderTaskId = one(args, 'task')?.trim();
    const limit = positiveInt(args, 'limit');
    const leases = await blackboard.listLeases(session.newContext(), {
      ...(resourceScope ? { resourceScope } : {}),
      ...(holderTaskId ? { holderTaskId } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    if (args.switches.has('json')) return json(leases);
    return {
      exitCode: 0,
      stdout:
        leases.length === 0
          ? 'No active blackboard leases.'
          : leases
              .map(
                (l) =>
                  `${l.id}  scope=${l.resourceScope}  mode=${l.mode ?? 'exclusive'}  run=${l.holderRunId}  paths=${l.paths.join(',') || '*'}`
              )
              .join('\n'),
    };
  }
  if (sub === 'contracts') {
    const resourceScope = one(args, 'scope')?.trim();
    const contractKey = one(args, 'key')?.trim();
    const limit = positiveInt(args, 'limit');
    const frozenOnly = args.switches.has('frozen-only');
    const includeInvalidated = args.switches.has('include-invalidated');
    const contracts = await blackboard.listContracts(session.newContext(), {
      ...(resourceScope ? { resourceScope } : {}),
      ...(contractKey ? { contractKey } : {}),
      ...(frozenOnly ? { frozenOnly: true } : {}),
      ...(includeInvalidated ? { includeInvalidated: true } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    if (args.switches.has('json')) return json(contracts);
    return {
      exitCode: 0,
      stdout:
        contracts.length === 0
          ? 'No blackboard contracts.'
          : contracts
              .map(
                (c) =>
                  `${c.contractKey}  v${c.version}  [${c.status}${c.frozen ? ',frozen' : ''}]  scope=${c.resourceScope}  paths=${c.boundPaths.join(',') || '*'}  ${c.summary}`
              )
              .join('\n'),
    };
  }
  if (sub === 'notes') {
    const resourceScope = one(args, 'scope')?.trim();
    const rawKind = one(args, 'kind')?.trim();
    let kind: BlackboardNoteKind | undefined;
    if (rawKind !== undefined) {
      if (!BLACKBOARD_NOTE_KINDS.includes(rawKind as BlackboardNoteKind)) {
        throw new Error(`--kind must be one of ${BLACKBOARD_NOTE_KINDS.join(', ')}, got "${rawKind}".`);
      }
      kind = rawKind as BlackboardNoteKind;
    }
    const limit = positiveInt(args, 'limit');
    const notes = await blackboard.listNotes(session.newContext(), {
      ...(resourceScope ? { resourceScope } : {}),
      ...(kind !== undefined ? { kind } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    if (args.switches.has('json')) return json(notes);
    return {
      exitCode: 0,
      stdout:
        notes.length === 0
          ? 'No blackboard notes.'
          : notes.map((n) => `${n.key}  [${n.kind}]  scope=${n.resourceScope}`).join('\n'),
    };
  }
  throw new Error('Usage: neusym blackboard leases|contracts|notes <dir> ...');
}

/** `neusym sagas list|get|compensate <dir> ...` */
async function sagasCommand(
  session: WorkspaceSession,
  sub: string | undefined,
  args: ParsedArgs
): Promise<CommandResult> {
  const saga = requirePort<SagaPort>(session, SAGA_PORT);
  const actor = one(args, 'as')?.trim();
  const ctx = session.newContext(actor ? { actorId: actor } : {});
  if (sub === 'list') {
    const rawStatus = one(args, 'status')?.trim();
    let status: SagaStatus | undefined;
    if (rawStatus !== undefined) {
      if (!SAGA_STATUSES.includes(rawStatus as SagaStatus)) {
        throw new Error(`--status must be one of ${SAGA_STATUSES.join(', ')}, got "${rawStatus}".`);
      }
      status = rawStatus as SagaStatus;
    }
    const rootTaskId = one(args, 'task')?.trim();
    const sagas = await saga.listSagas(ctx, {
      ...(status !== undefined ? { status } : {}),
      ...(rootTaskId ? { rootTaskId } : {}),
    });
    if (args.switches.has('json')) return json(sagas);
    return {
      exitCode: 0,
      stdout:
        sagas.length === 0
          ? 'No sagas.'
          : sagas
              .map(
                (s) =>
                  `${s.id}  key=${s.sagaKey}  [${s.status}]  policy=${s.failurePolicy}${s.rootTaskId ? `  task=${s.rootTaskId}` : ''}`
              )
              .join('\n'),
    };
  }
  if (sub === 'get') {
    const [sagaId, ...extra] = args.positionals;
    if (!sagaId || extra.length > 0) throw new Error('Usage: neusym sagas get <dir> <sagaId> [--json]');
    const detail = await saga.getSaga(ctx, sagaId);
    if (!detail) return { exitCode: 1, stdout: `No saga "${sagaId}".` };
    if (args.switches.has('json')) return json(detail);
    const header = `saga ${detail.saga.id}  key=${detail.saga.sagaKey}  [${detail.saga.status}]  steps=${detail.steps.length}`;
    if (detail.steps.length === 0) return { exitCode: 0, stdout: header };
    return {
      exitCode: 0,
      stdout: [
        header,
        ...detail.steps.map(
          (st) => `  #${st.order} ${st.stepKey}  [${st.status}]  fwd=${st.forwardToolName}  comp=${st.compensateToolName}`
        ),
      ].join('\n'),
    };
  }
  if (sub === 'compensate') {
    const [sagaId, ...extra] = args.positionals;
    if (!sagaId || extra.length > 0) {
      throw new Error('Usage: neusym sagas compensate <dir> <sagaId> [--reason text] [--as actorId] [--json]');
    }
    const reason = one(args, 'reason')?.trim();
    const result = await saga.compensateSaga(ctx, sagaId, reason ? { reason } : {});
    await session.flushEvents();
    if (args.switches.has('json')) return json(result);
    return {
      exitCode: 0,
      stdout: `saga ${result.saga.id} [${result.saga.status}] compensated=${result.compensatedStepKeys.join(',') || 'none'} skipped=${result.skippedStepKeys.join(',') || 'none'}`,
    };
  }
  if (sub === 'resume-stalled') {
    if (!saga.resumeStalledCompensations) {
      throw new Error(`Port "${SAGA_PORT}" does not support resumeStalledCompensations.`);
    }
    const rawLimit = one(args, 'limit');
    const limit = rawLimit !== undefined ? Number(rawLimit) : undefined;
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
      throw new Error('--limit must be a positive integer.');
    }
    const result = await saga.resumeStalledCompensations(ctx, limit !== undefined ? { limit } : undefined);
    await session.flushEvents();
    if (args.switches.has('json')) return json(result);
    return {
      exitCode: 0,
      stdout: `resume-stalled: scanned=${result.scanned} compensated=${result.compensated} needsReconciliation=${result.needsReconciliation} failed=${result.failed}`,
    };
  }
  throw new Error('Usage: neusym sagas list|get|compensate|resume-stalled <dir> ...');
}

/** `neusym a2a card|exchanges <dir> ...` */
async function a2aCommand(
  session: WorkspaceSession,
  sub: string | undefined,
  args: ParsedArgs
): Promise<CommandResult> {
  const a2a = requirePort<A2aPort>(session, A2A_PORT);
  const ctx = session.newContext();
  if (sub === 'card') {
    if (args.positionals.length > 0) throw new Error('Usage: neusym a2a card <dir> [--json]');
    const card = await a2a.getAgentCard(ctx);
    if (args.switches.has('json')) return json(card);
    return {
      exitCode: 0,
      stdout: `agent-card "${card.name}" v${card.version} (a2a ${card.protocolVersion}) skills=${card.skills.length}`,
    };
  }
  if (sub === 'exchanges') {
    if (args.positionals.length > 0) {
      throw new Error('Usage: neusym a2a exchanges <dir> [--direction inbound|outbound] [--json]');
    }
    const rawDir = one(args, 'direction')?.trim();
    let direction: A2aExchangeDirection | undefined;
    if (rawDir !== undefined) {
      if (!A2A_DIRECTIONS.includes(rawDir as A2aExchangeDirection)) {
        throw new Error(`--direction must be one of ${A2A_DIRECTIONS.join(', ')}, got "${rawDir}".`);
      }
      direction = rawDir as A2aExchangeDirection;
    }
    const exchanges = await a2a.listExchanges(ctx, direction);
    if (args.switches.has('json')) return json(exchanges);
    return {
      exitCode: 0,
      stdout:
        exchanges.length === 0
          ? 'No A2A exchanges.'
          : exchanges
              .map(
                (ex) =>
                  `${ex.id}  [${ex.direction}/${ex.state}]  peer=${ex.peerId}  ext=${ex.externalTaskId}${ex.localTaskId ? `  task=${ex.localTaskId}` : ''}`
              )
              .join('\n'),
    };
  }
  throw new Error('Usage: neusym a2a card|exchanges <dir> ...');
}

/** `neusym goals create|list|get <dir> ...` */
async function goalsCommand(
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
      input = parsed as unknown as CreateGoalInput;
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
      };
    }
    const goal = await goals.createGoal(ctx, input);
    await session.flushEvents();
    if (args.switches.has('json')) return json(goal);
    return { exitCode: 0, stdout: `goal ${goal.id} [${goal.status}/${goal.kind}] "${goal.title}"` };
  }
  if (sub === 'list') {
    const status = one(args, 'status');
    if (status !== undefined && !VALID_CLI_GOAL_STATUSES.has(status as GoalStatus)) {
      throw new Error(`--status must be one of ${[...VALID_CLI_GOAL_STATUSES].join(', ')}.`);
    }
    const limit = positiveInt(args, 'limit');
    const list = await goals.listGoals(ctx, {
      ...(status !== undefined ? { status: status as GoalStatus } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    if (args.switches.has('json')) return json(list);
    return {
      exitCode: 0,
      stdout: list.length === 0 ? 'No goals recorded.' : list.map((g) => `${g.id}  [${g.status}/${g.kind}]  ${g.title}`).join('\n'),
    };
  }
  if (sub === 'get') {
    const [goalId, ...extra] = args.positionals;
    if (!goalId || extra.length > 0) throw new Error('Usage: neusym goals get <dir> <goalId> [--json]');
    const goal = await goals.getGoal(ctx, goalId);
    if (!goal) return { exitCode: 1, stdout: `No goal "${goalId}".` };
    if (args.switches.has('json')) return json(goal);
    return { exitCode: 0, stdout: `goal ${goal.id} [${goal.status}/${goal.kind}] rev=${goal.revision} "${goal.title}"` };
  }
  throw new Error('Usage: neusym goals create|list|get <dir> ...');
}

/** `neusym plans create|list|get|status <dir> ...` */
async function plansCommand(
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

async function cancelTask(session: WorkspaceSession, args: ParsedArgs): Promise<CommandResult> {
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

async function listTasksCommand(session: WorkspaceSession, args: ParsedArgs): Promise<CommandResult> {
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

/** `neusym reviews list|request|resolve <dir> ...` */
async function reviewsCommand(
  session: WorkspaceSession,
  sub: string | undefined,
  args: ParsedArgs
): Promise<CommandResult> {
  const review = requirePort<ReviewPort>(session, REVIEW_PORT);
  const actorId = one(args, 'as')?.trim();
  const ctx = session.newContext(actorId ? { actorId } : {});
  if (sub === 'list') {
    const status = one(args, 'status')?.trim();
    const subjectId = one(args, 'subject')?.trim();
    if (status !== undefined && status !== 'pending' && status !== 'approved' && status !== 'rejected' && status !== 'disagreed') {
      throw new Error('--status must be pending, approved, rejected, or disagreed.');
    }
    const list = await review.listReviews(ctx, {
      ...(status !== undefined ? { status: status as ReviewStatus } : {}),
      ...(subjectId ? { subjectId } : {}),
    });
    if (args.switches.has('json')) return json(list);
    return {
      exitCode: 0,
      stdout:
        list.length === 0
          ? 'No reviews recorded.'
          : list.map((r) => `${r.id}  [${r.status}]  ${r.subjectKind}:${r.subjectId}  reviewers=${r.reviewerCount}`).join('\n'),
    };
  }
  if (sub === 'request') {
    const subjectKind = one(args, 'subject-kind')?.trim();
    const subjectId = one(args, 'subject-id')?.trim();
    if (
      (subjectKind !== 'task' && subjectKind !== 'action' && subjectKind !== 'artifact') ||
      !subjectId
    ) {
      throw new Error(
        'Usage: neusym reviews request <dir> --subject-kind task|action|artifact --subject-id <id> [--artifact id]... [--evidence id]... [--instructions text] [--reviewers n] [--arbiter actorId] [--as actorId] [--json]'
      );
    }
    const artifactIds = args.values.get('artifact') ?? [];
    const evidenceArtifactIds = args.values.get('evidence') ?? [];
    const instructions = one(args, 'instructions');
    const reviewerCount = positiveInt(args, 'reviewers');
    const arbiterId = one(args, 'arbiter')?.trim();
    const created = await review.requestReview(ctx, {
      subjectKind: subjectKind as ReviewSubjectKind,
      subjectId,
      ...(artifactIds.length > 0 ? { artifactIds } : {}),
      ...(evidenceArtifactIds.length > 0 ? { evidenceArtifactIds } : {}),
      ...(instructions !== undefined ? { instructions } : {}),
      ...(reviewerCount !== undefined ? { reviewerCount } : {}),
      ...(arbiterId ? { arbiterId } : {}),
    });
    await session.flushEvents();
    if (args.switches.has('json')) return json(created);
    return { exitCode: 0, stdout: `review ${created.id} [${created.status}] ${created.subjectKind}:${created.subjectId}` };
  }
  if (sub === 'resolve') {
    const usage = 'Usage: neusym reviews resolve <dir> <reviewId> --decision approved|rejected --as <actorId> [--note text] [--json]';
    const [reviewId, ...extra] = args.positionals;
    const decision = one(args, 'decision')?.trim();
    if (!reviewId || extra.length > 0 || (decision !== 'approved' && decision !== 'rejected')) {
      throw new Error(usage);
    }
    const resolveCtx = session.newContext({ actorId: decider(args, usage) });
    const note = one(args, 'note');
    const resolved = await review.resolveDisagreement(resolveCtx, reviewId, {
      decision,
      ...(note !== undefined ? { note } : {}),
    });
    await session.flushEvents();
    if (args.switches.has('json')) return json(resolved);
    return { exitCode: 0, stdout: `review ${resolved.id} [${resolved.status}]` };
  }
  throw new Error('Usage: neusym reviews list|request|resolve <dir> ...');
}

/**
 * While a releases provider is loaded, a version goes live only by promoting a release (its eval
 * gate, canary and rollback apply), so switching one live directly is refused, as the server does.
 */
function refuseDirectActivation(session: WorkspaceSession): void {
  if (!session.port(RELEASES_PORT)) return;
  throw Object.assign(
    new Error(
      `${CODE_RELEASE_GATE_REQUIRED}: direct activation is blocked while ${RELEASES_PORT} is loaded; create a release candidate and promote it with \`neusym releases promote\`.`
    ),
    { code: CODE_RELEASE_GATE_REQUIRED }
  );
}

/** `neusym constraints list|register|activate <dir> ...` */
async function constraintsCommand(
  session: WorkspaceSession,
  sub: string | undefined,
  args: ParsedArgs
): Promise<CommandResult> {
  const constraints = requirePort<ConstraintsPort>(session, CONSTRAINTS_PORT);
  const actorId = one(args, 'as')?.trim();
  const ctx = session.newContext(actorId ? { actorId } : {});
  if (sub === 'list') {
    const name = one(args, 'name')?.trim();
    const list = await constraints.listConstraintSets(ctx, name);
    const active = name ? await constraints.getActiveConstraintSet(ctx, name) : await constraints.listActiveConstraintSets(ctx);
    if (args.switches.has('json')) return json({ constraintSets: list, active: active ?? null });
    return {
      exitCode: 0,
      stdout:
        list.length === 0
          ? 'No constraint sets recorded.'
          : list.map((c) => `${c.id}  name=${c.name}  v${c.version}  entries=${c.entries.length}`).join('\n'),
    };
  }
  if (sub === 'register') {
    const filePath = one(args, 'file')?.trim();
    if (!filePath) {
      throw new Error('Usage: neusym constraints register <dir> --file <spec.json|yaml> [--name n] [--domain d] [--activate] [--as actorId] [--json]');
    }
    const raw = readConfigFile<Record<string, unknown>>(resolve(filePath));
    const name = one(args, 'name')?.trim() ?? (typeof raw.name === 'string' ? raw.name.trim() : '');
    const domain = one(args, 'domain')?.trim() ?? (typeof raw.domain === 'string' ? raw.domain.trim() : undefined);
    const entries = Array.isArray(raw.entries) ? (raw.entries as readonly ConstraintEntry[]) : undefined;
    if (!name || !entries || entries.length === 0) {
      throw new Error('Constraint set registration requires a non-empty name and entries array.');
    }
    if (args.switches.has('activate')) refuseDirectActivation(session);
    const created = await constraints.registerConstraintSet(ctx, {
      name,
      ...(domain ? { domain } : {}),
      entries,
    });
    const active = args.switches.has('activate')
      ? await constraints.setActiveConstraintSet(ctx, { constraintSetVersionId: created.id })
      : undefined;
    await session.flushEvents();
    if (args.switches.has('json')) return json({ constraintSet: created, ...(active ? { active } : {}) });
    return { exitCode: 0, stdout: `constraint-set ${created.id} (${created.entries.length} entries)${active ? ' [active]' : ''}` };
  }
  if (sub === 'activate') {
    const [versionId, ...extra] = args.positionals;
    if (!versionId || extra.length > 0) {
      throw new Error('Usage: neusym constraints activate <dir> <constraintSetVersionId> [--release id] [--as actorId] [--json]');
    }
    refuseDirectActivation(session);
    const releaseId = one(args, 'release')?.trim();
    const active = await constraints.setActiveConstraintSet(ctx, {
      constraintSetVersionId: versionId,
      ...(releaseId ? { releaseId } : {}),
    });
    await session.flushEvents();
    if (args.switches.has('json')) return json(active);
    return { exitCode: 0, stdout: `active constraint-set ${active.name} -> ${active.constraintSetVersionId}` };
  }
  throw new Error('Usage: neusym constraints list|register|activate <dir> ...');
}

/** `neusym convergence show|reset <dir> <scopeId> ...` */
async function convergenceCommand(
  session: WorkspaceSession,
  sub: string | undefined,
  args: ParsedArgs
): Promise<CommandResult> {
  const convergence = requirePort<ConvergencePort>(session, CONVERGENCE_PORT);
  const [scopeId, ...extra] = args.positionals;
  if (!scopeId || extra.length > 0) {
    throw new Error('Usage: neusym convergence show|reset <dir> <scopeId> [--as actorId] [--json]');
  }
  const actorId = one(args, 'as')?.trim();
  const ctx = session.newContext(actorId ? { actorId } : {});
  if (sub === 'show') {
    const ledger = await convergence.getLedger(ctx, scopeId);
    if (!ledger) return { exitCode: 1, stdout: `No convergence ledger for scope "${scopeId}".` };
    if (args.switches.has('json')) return json(ledger);
    return {
      exitCode: 0,
      stdout: `convergence ${ledger.scopeId} [${ledger.status}] attempts=${ledger.attempts.length}`,
    };
  }
  if (sub === 'reset') {
    const ledger = await convergence.resetScope(ctx, scopeId);
    if (!ledger) return { exitCode: 1, stdout: `No convergence ledger for scope "${scopeId}".` };
    await session.flushEvents();
    if (args.switches.has('json')) return json(ledger);
    return {
      exitCode: 0,
      stdout: `convergence ${ledger.scopeId} reset [${ledger.status}]`,
    };
  }
  throw new Error('Usage: neusym convergence show|reset <dir> <scopeId> ...');
}

/** `neusym reversibility list|upsert <dir> ...` */
async function reversibilityCommand(
  session: WorkspaceSession,
  sub: string | undefined,
  args: ParsedArgs
): Promise<CommandResult> {
  const rev = requirePort<ReversibilityPort>(session, REVERSIBILITY_PORT);
  const actorId = one(args, 'as')?.trim();
  const ctx = session.newContext(actorId ? { actorId } : {});
  if (sub === 'list') {
    const policies = await rev.listPolicies(ctx, args.switches.has('active-only') ? { activeOnly: true } : {});
    if (args.switches.has('json')) return json(policies);
    return {
      exitCode: 0,
      stdout:
        policies.length === 0
          ? 'No reversibility policies recorded.'
          : policies.map((p) => `${p.name}  [${p.active ? 'active' : 'inactive'}]  rules=${p.rules.length}`).join('\n'),
    };
  }
  if (sub === 'upsert') {
    const filePath = one(args, 'file')?.trim();
    if (!filePath) {
      throw new Error('Usage: neusym reversibility upsert <dir> --file <policy.json|yaml> [--as actorId] [--json]');
    }
    const raw = readConfigFile<Record<string, unknown>>(resolve(filePath));
    if (typeof raw.name !== 'string' || raw.name.trim().length === 0 || !Array.isArray(raw.rules)) {
      throw new Error('Reversibility policy file requires non-empty "name" and "rules" array.');
    }
    const policy = await rev.upsertPolicy(ctx, {
      name: raw.name.trim(),
      ...(typeof raw.active === 'boolean' ? { active: raw.active } : {}),
      ...(raw.defaultTierByEffect !== undefined
        ? { defaultTierByEffect: raw.defaultTierByEffect as Readonly<Partial<Record<ActionEffectKind, UndoTier>>> }
        : {}),
      rules: raw.rules as readonly ReversibilityRule[],
      ...(raw.labelTierMap !== undefined
        ? { labelTierMap: raw.labelTierMap as Readonly<Record<string, UndoTier>> }
        : {}),
      ...(typeof raw.unknownLabelTier === 'string' ? { unknownLabelTier: raw.unknownLabelTier as UndoTier } : {}),
      ...(Array.isArray(raw.requireTrustedEvidenceTiers)
        ? { requireTrustedEvidenceTiers: raw.requireTrustedEvidenceTiers as readonly UndoTier[] }
        : {}),
      ...(Array.isArray(raw.requiredTraceToolsForCleanup)
        ? { requiredTraceToolsForCleanup: raw.requiredTraceToolsForCleanup as readonly string[] }
        : {}),
    });
    await session.flushEvents();
    if (args.switches.has('json')) return json(policy);
    return { exitCode: 0, stdout: `reversibility policy ${policy.name} [${policy.active ? 'active' : 'inactive'}] (${policy.rules.length} rules)` };
  }
  throw new Error('Usage: neusym reversibility list|upsert <dir> ...');
}

/** Commands that take a subcommand before `<dir>` (e.g. `neusym eval run <dir> ...`). */
export const SUBCOMMAND_COMMANDS: ReadonlySet<string> = new Set([
  'eval',
  'audit',
  'proposals',
  'releases',
  'defects',
  'grants',
  'budget',
  'blackboard',
  'sagas',
  'a2a',
  'goals',
  'plans',
  'memory',
  'kill-switch',
  'retention',
  'reviews',
  'constraints',
  'convergence',
  'reversibility',
]);

/** Commands that open a workspace session. */
export const SESSION_COMMANDS: ReadonlySet<string> = new Set([
  'run',
  'cancel',
  'tasks',
  'runs',
  'report',
  'feedback',
  'eval',
  'events',
  'work',
  'waiting',
  'status',
  'approve',
  'reject',
  'reconcile',
  'audit',
  'proposals',
  'releases',
  'defects',
  'grants',
  'budget',
  'blackboard',
  'sagas',
  'a2a',
  'goals',
  'plans',
  'memory',
  'kill-switch',
  'retention',
  'reviews',
  'constraints',
  'convergence',
  'reversibility',
  'simulate',
  'session',
  'sessions',
]);

/**
 * Runs one command against an open session. `args` excludes the workspace directory (and, for
 * subcommand commands, the subcommand, passed as `sub`).
 */
export async function executeCommand(
  session: WorkspaceSession,
  command: string,
  argv: readonly string[],
  sub?: string
): Promise<CommandResult> {
  const args = parseArgs(argv);
  const flagKey = SUBCOMMAND_COMMANDS.has(command) && sub !== undefined ? `${command}:${sub}` : command;
  assertAllowedFlags(flagKey, args);
  switch (command) {
    case 'run':
      return runTask(session, args);
    case 'cancel':
      return cancelTask(session, args);
    case 'tasks':
      return listTasksCommand(session, args);
    case 'runs':
      return listRuns(session, args);
    case 'report':
      return report(session, args);
    case 'feedback':
      return feedback(session, args);
    case 'eval':
      return evalCommand(session, sub, args);
    case 'events':
      return listEvents(session, args);
    case 'work':
      return work(session, args);
    case 'waiting':
      return showWaiting(session, args);
    case 'status':
      return showStatus(session, args);
    case 'approve':
      return decideApproval(session, 'approved', args);
    case 'reject':
      return decideApproval(session, 'rejected', args);
    case 'reconcile':
      return reconcileOperation(session, args);
    case 'audit':
      return auditCommand(session, sub, args);
    case 'proposals':
      return proposalsCommand(session, sub, args);
    case 'releases':
      return releasesCommand(session, sub, args);
    case 'defects':
      return defectsCommand(session, sub, args);
    case 'grants':
      return grantsCommand(session, sub, args);
    case 'budget':
      return budgetCommand(session, sub, args);
    case 'blackboard':
      return blackboardCommand(session, sub, args);
    case 'sagas':
      return sagasCommand(session, sub, args);
    case 'a2a':
      return a2aCommand(session, sub, args);
    case 'goals':
      return goalsCommand(session, sub, args);
    case 'plans':
      return plansCommand(session, sub, args);
    case 'memory':
      return memoryCommand(session, sub, args);
    case 'kill-switch':
      return killSwitchCommand(session, sub, args);
    case 'retention':
      return retentionCommand(session, sub, args);
    case 'reviews':
      return reviewsCommand(session, sub, args);
    case 'constraints':
      return constraintsCommand(session, sub, args);
    case 'convergence':
      return convergenceCommand(session, sub, args);
    case 'reversibility':
      return reversibilityCommand(session, sub, args);
    case 'simulate':
      return simulateCommand(session, args);
    case 'session':
      return showSession(session, args);
    case 'sessions':
      return listSessions(session, args);
    default:
      throw new Error(`Unknown command "${command}".`);
  }
}
