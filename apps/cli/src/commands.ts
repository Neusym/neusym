import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  DIAGNOSTICS_PORT,
  FEEDBACK_SOURCES,
  REPORT_GROUPINGS,
  RUN_CATEGORIES,
  type DiagnosticsPort,
  type FeedbackSource,
  type PruneFeedbackResult,
  type ReportGrouping,
  type RunCategory,
} from '@nsym/contract-diagnostics';
import { APPROVALS_PORT, type ApprovalRecord, type ApprovalsPort } from '@nsym/contract-approvals';
import { AUDIT_PORT, type AuditAnchor, type AuditPort } from '@nsym/contract-audit';
import { BUDGET_PORT, type BudgetPort } from '@nsym/contract-budget';
import { EVALS_PORT, type EvalExpectation, type EvalsPort, type PruneRecordingsResult } from '@nsym/contract-evals';
import { INTAKE_PORT, type IntakePort } from '@nsym/contract-intake';
import {
  MEMORY_PORT,
  type MemoryClaimKind,
  type MemoryClaimRecord,
  type MemoryClaimStatus,
  type MemoryPort,
} from '@nsym/contract-memory';
import { OPERATIONS_PORT, type OperationRecord, type OperationsPort } from '@nsym/contract-operations';
import {
  PROPOSALS_PORT,
  PROPOSAL_STATES,
  type ProposalRecord,
  type ProposalState,
  type ProposalsPort,
} from '@nsym/contract-proposals';
import {
  RELEASES_PORT,
  type ReleaseRecord,
  type ReleaseState,
  type ReleasesPort,
} from '@nsym/contract-releases';
import { TASKS_PORT, WORKER_ROLE_RE, type PruneTasksResult, type TaskRecord, type TasksPort } from '@nsym/contract-tasks';
import { TIMERS_PORT, type FireReport, type TimersPort } from '@nsym/contract-timers';
import { TOOLS_PORT, type ToolsPort } from '@nsym/contract-tools';
import { QUEUE_PORT, type QueueEngine } from '@nsym/contract-queue';
import { readTaskQueueDepths, WORKERS_PORT, type TaskQueueDepth, type WorkersPort, type WorkOutcome } from '@nsym/contract-workers';
import type { EventQuery } from '@nsym/kernel';
import type { BusDeliveryFailure, PruneEventsResult, RuntimeContext } from '@nsym/sdk';
import {
  renderCases,
  renderDeliveryFailures,
  renderEvalReport,
  renderEvents,
  renderFailureRecords,
  renderReport,
  renderRun,
  renderRuns,
  renderSession,
  renderSessions,
  renderSuites,
  renderWorkOutcomes,
} from './render.js';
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
  'allow-cost-increase',
  'bootstrap',
]);

/** Rounds of "deliver events, run queued tasks" one command makes before it stops looping. */
const MAX_WORK_ROUNDS = 50;

/** Rolling cap for retained outcomes/failures in long-running `nsym work --watch` mode. */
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
  run: { values: ['session', 'resume', 'agent-def', 'role', 'goal'], switches: ['full', 'json'] },
  runs: { values: ['run', 'status', 'category', 'feedback', 'limit'], switches: ['shadow', 'json'] },
  report: { values: ['by'], switches: ['shadow', 'json'] },
  feedback: { values: ['task', 'comment', 'correction', 'label', 'source'], switches: ['json'] },
  'eval:capture': {
    values: ['suite', 'run', 'task', 'name', 'expect-includes', 'expect-excludes', 'expect-status', 'max-steps'],
    switches: ['held-out', 'json'],
  },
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
  'audit:verify': { values: ['anchor'], switches: ['json'] },
  'proposals:list': { values: ['agent-def', 'state'], switches: ['json'] },
  'proposals:get': { values: [], switches: ['json'] },
  'proposals:draft': { values: ['max-runs', 'as'], switches: ['json'] },
  'proposals:reject': { values: ['as', 'reason'], switches: ['json'] },
  'releases:list': { values: ['name', 'state'], switches: ['json'] },
  'releases:get': { values: [], switches: ['json'] },
  'releases:evaluate': { values: ['suite', 'repeats', 'max-judge-cost'], switches: ['json'] },
  'releases:promote': { values: ['as', 'eval-run'], switches: ['allow-cost-increase', 'bootstrap', 'json'] },
  'releases:rollback': { values: ['as', 'name', 'to', 'reason'], switches: ['json'] },
  'releases:revoke': { values: ['as', 'reason'], switches: ['json'] },
  'memory:claims': { values: ['query', 'kind', 'status', 'source', 'limit', 'as'], switches: ['json'] },
  'memory:verify': { values: ['as'], switches: ['json'] },
  'memory:invalidate': { values: ['as', 'reason'], switches: ['json'] },
  'memory:export': { values: ['as'], switches: ['json'] },
  'kill-switch:status': { values: [], switches: ['json'] },
  'kill-switch:on': { values: ['as', 'reason'], switches: ['json'] },
  'kill-switch:off': { values: ['as', 'reason'], switches: ['json'] },
  'retention:prune': { values: ['days', 'before', 'target'], switches: ['json'] },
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

/** Events `nsym events` lists when no `--limit` is given. */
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
async function createTask(
  session: WorkspaceSession,
  ctx: RuntimeContext,
  prompt: string,
  opts: { readonly goalId?: string; readonly workerRole?: string; readonly agentDefId?: string } = {}
): Promise<TaskRecord> {
  const tasks = requirePort<TasksPort>(session, TASKS_PORT);
  const intake = session.port<IntakePort>(INTAKE_PORT);
  const routing = {
    ...(opts.goalId !== undefined ? { goalId: opts.goalId } : {}),
    ...(opts.workerRole !== undefined ? { workerRole: opts.workerRole } : {}),
    ...(opts.agentDefId !== undefined ? { agentDefId: opts.agentDefId } : {}),
  };
  if (!intake) return tasks.createTask(ctx, { prompt, ...routing });
  let token = session.cliProducerToken;
  if (!token) {
    token = `cli-${ctx.nextId('token')}`;
    intake.registerTrustedProducer('cli', token);
  }
  const decision = await intake.admit(ctx, {
    source: 'cli',
    producerToken: token,
    eventId: ctx.nextId('cli-event'),
    declaredTenantId: ctx.tenantId,
    prompt,
    ...routing,
  });
  if (decision.status !== 'accepted' || decision.taskId === undefined) {
    throw new Error(`Intake did not admit the prompt: ${decision.status}${decision.code ? ` (${decision.code})` : ''}.`);
  }
  const task = await tasks.getTask(ctx, decision.taskId);
  if (!task) throw new Error(`Admitted task "${decision.taskId}" is missing.`);
  return task;
}

/** `nsym run <dir> <prompt...> [--session <id>] [--resume <taskId>] [--agent-def <id>] [--role <r>] [--goal <id>] [--full] [--json]` */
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

  // A new task starts a session (or joins `--session`); a resumed task stays in the session it started in.
  const sessionId = one(args, 'session') ?? (resume === undefined ? session.newSessionId() : undefined);
  const ctx = session.newContext(sessionId !== undefined ? { sessionId } : {});
  const created =
    resume === undefined
      ? await createTask(session, ctx, prompt, {
          ...(goalId !== undefined ? { goalId: goalId.trim() } : {}),
          ...(workerRole !== undefined ? { workerRole } : {}),
          ...(agentDefId !== undefined ? { agentDefId: agentDefId.trim() } : {}),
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
 * `nsym work <dir> [--watch] [--interval ms] [--json]`: runs queued tasks for every tenant until none
 * is left (each round lets events deliver first, which is how new tasks reach the queue), for at most
 * `MAX_WORK_ROUNDS` rounds. `--watch` keeps going while jobs keep coming, polls every `--interval` ms
 * (default 1000) once the queue is empty, and stops after the current batch on Ctrl-C.
 */
async function work(session: WorkspaceSession, args: ParsedArgs): Promise<CommandResult> {
  const workers = requirePort<WorkersPort>(session, WORKERS_PORT);
  const watch = args.switches.has('watch');
  const intervalMs = positiveInt(args, 'interval') ?? 1000;
  let stopped = false;
  let wake: (() => void) | undefined;
  const stop = (): void => {
    stopped = true;
    wake?.();
  };
  if (watch) process.once('SIGINT', stop);
  const outcomes: WorkOutcome[] = [];
  const deliveryFailures: BusDeliveryFailure[] = [];
  let totalOutcomes = 0;
  let timersFired = 0;
  let anyGaveUp = false;
  const pushBounded = <T>(list: T[], items: readonly T[]): void => {
    list.push(...items);
    if (watch && list.length > MAX_WATCH_HISTORY) {
      list.splice(0, list.length - MAX_WATCH_HISTORY);
    }
  };
  try {
    for (let round = 1; ; round++) {
      const fired = await fireDueTimers(session);
      timersFired += fired?.outcomes.filter((o) => o.outcome === 'fired').length ?? 0;
      await session.kernel.settleEvents();
      let autoDeadLetters: readonly BusDeliveryFailure[] = [];
      try {
        autoDeadLetters = session.takeDeliveryFailures?.() ?? [];
      } catch (err) {
        // A long-running worker outlives transient delivery errors (a busy database, a peer process
        // holding the delivery fence): report it and keep working. A one-shot run still fails on it.
        if (!watch) throw err;
        process.stderr.write(`${err instanceof Error ? err.message : String(err)} (continuing)\n`);
      }
      const drained = (await session.kernel.drainEvents()).failures ?? [];
      pushBounded(deliveryFailures, [...autoDeadLetters, ...drained]);
      const report = await workers.runPending();
      totalOutcomes += report.outcomes.length;
      if (report.outcomes.some((o) => o.outcome === 'gave_up')) anyGaveUp = true;
      pushBounded(outcomes, report.outcomes);
      if (watch && report.outcomes.length > 0) process.stdout.write(`${renderWorkOutcomes(report.outcomes)}\n`);
      if (stopped) break;
      if (report.leased > 0 || (fired?.leased ?? 0) > 0) {
        if (!watch && round >= MAX_WORK_ROUNDS) break;
        // A full queue is worked without pausing; yielding a turn lets Ctrl-C reach `stop`.
        if (watch) await new Promise((resolve) => setImmediate(resolve));
        if (stopped) break;
        continue;
      }
      if (!watch) break;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, intervalMs);
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      wake = undefined;
      if (stopped) break;
    }
  } finally {
    process.removeListener('SIGINT', stop);
  }
  const exitCode = anyGaveUp ? 1 : 0;
  if (args.switches.has('json')) return { exitCode, stdout: JSON.stringify({ outcomes, timersFired, deliveryFailures }, null, 2) };
  return {
    exitCode,
    stdout: [
      watch ? `stopped after ${totalOutcomes} job(s)` : renderWorkOutcomes(outcomes),
      ...(timersFired > 0 ? [`fired ${timersFired} timer(s)`] : []),
      ...renderDeliveryFailures(deliveryFailures),
    ].join('\n'),
  };
}

/**
 * `nsym events <dir> [--run id] [--task id] [--trace id] [--cause eventId] [--type t]... [--after seq]
 * [--limit n] [--json]`, `nsym events <dir> --failures [--json]`, or
 * `nsym events <dir> --redeliver [--consumer id] [--seq n]... [--json]`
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

/** `nsym runs <dir> [--run <id>] [--status s] [--category c] [--feedback up|down] [--limit n] [--shadow] [--json]` */
async function listRuns(session: WorkspaceSession, args: ParsedArgs): Promise<CommandResult> {
  const diagnostics = requirePort<DiagnosticsPort>(session, DIAGNOSTICS_PORT);
  const ctx = session.newContext();
  const runId = one(args, 'run');
  if (runId !== undefined) {
    const summary = await diagnostics.getRun(ctx, runId);
    if (!summary) return { exitCode: 1, stdout: `No recorded run "${runId}".` };
    // The run's spans, also from earlier invocations when the telemetry engine can read them back.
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

/** `nsym report <dir> [--by category|haltCode|tool|refusal|manifest|model|defect] [--release <id>] [--shadow] [--json]` */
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

/** `nsym feedback <dir> (<runId> | --task <taskId>) <up|down> [--comment c] [--correction c] [--label l]...` */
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

/** `nsym eval capture|run|list <dir> ...` */
async function evalCommand(session: WorkspaceSession, sub: string | undefined, args: ParsedArgs): Promise<CommandResult> {
  const evals = requirePort<EvalsPort>(session, EVALS_PORT);
  const ctx = session.newContext();
  if (sub === 'capture') {
    const suite = one(args, 'suite');
    const runId = one(args, 'run');
    const taskId = one(args, 'task');
    if (suite === undefined || (runId === undefined && taskId === undefined)) {
      throw new Error('Usage: nsym eval capture <dir> --suite <name> (--run <runId> | --task <taskId>) [--expect-includes text]...');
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
    if (suite === undefined) throw new Error('Usage: nsym eval run <dir> <suite> [--repeats k] [--agent-def id]');
    const repeats = positiveInt(args, 'repeats');
    const agentDefId = one(args, 'agent-def');
    // The replays share one session, so `nsym session` shows the whole eval run.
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
  if (sub === 'list') {
    const suite = args.positionals[0];
    if (suite !== undefined) {
      const cases = await evals.listCases(ctx, suite);
      return args.switches.has('json') ? json(cases) : { exitCode: 0, stdout: renderCases(cases) };
    }
    const suites = await evals.listSuites(ctx);
    return args.switches.has('json') ? json(suites) : { exitCode: 0, stdout: renderSuites(suites) };
  }
  throw new Error('Usage: nsym eval capture|run|list|prune <dir> ...');
}

/**
 * `nsym session <dir> <sessionId> [--limit n] [--full] [--json]`: one session from start to end, its
 * summary (with `diagnostics`), its event timeline and the span tree of every trace it made.
 */
async function showSession(session: WorkspaceSession, args: ParsedArgs): Promise<CommandResult> {
  const sessionId = args.positionals[0];
  if (sessionId === undefined) throw new Error('Usage: nsym session <dir> <sessionId> [--limit n] [--full] [--json]');
  const limit = positiveInt(args, 'limit') ?? DEFAULT_EVENT_LIMIT;
  const summary = await session.port<DiagnosticsPort>(DIAGNOSTICS_PORT)?.getSession(session.newContext(), sessionId);
  const events = await session.kernel.readEvents(session.tenantId, { sessionId, limit });
  const spans = await session.readSpans({ sessionId });
  if (!summary && events.length === 0 && spans.length === 0) return { exitCode: 1, stdout: `No recorded session "${sessionId}".` };
  if (args.switches.has('json')) return json({ sessionId, summary, events, spans });
  const more = events.length === limit ? `\n(first ${limit} events; see the rest with nsym events --session ${sessionId} --after ${events.at(-1)!.seq})` : '';
  return { exitCode: 0, stdout: renderSession(sessionId, summary, events, spans, { full: args.switches.has('full') }) + more };
}

/** `nsym sessions <dir> [--limit n] [--json]`: recorded sessions, most recent first. */
async function listSessions(session: WorkspaceSession, args: ParsedArgs): Promise<CommandResult> {
  const diagnostics = requirePort<DiagnosticsPort>(session, DIAGNOSTICS_PORT);
  const limit = positiveInt(args, 'limit');
  const sessions = await diagnostics.listSessions(session.newContext(), limit !== undefined ? { limit } : {});
  return args.switches.has('json') ? json(sessions) : { exitCode: 0, stdout: renderSessions(sessions) };
}

/** `nsym waiting <dir> [--json]`: unified view of pending approvals, unresolved operations, and delivery failures. */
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
 * `nsym status <dir> [--role r]... [--json]`: the depth of the tenant's task queues (Step 1.3): the
 * plain `tasks` queue and the queue of each role this workspace's worker-pool serves or its tasks kit
 * may create, plus each `--role`. A task whose role no workspace serves waits for good; its queue's
 * `ready` count is where that shows.
 */
async function showStatus(session: WorkspaceSession, args: ParsedArgs): Promise<CommandResult> {
  const queue = session.port<QueueEngine>(QUEUE_PORT);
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
 * the record keeps it as `decidedBy` / `reconciledBy`. (`@nsym/server` takes it from the caller's token.)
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
      ? [`the task waiting on it is woken; nsym work <dir> runs it on`]
      : []),
  ].join('\n');
}

/**
 * `nsym approve <dir> <approvalId> --as <actorId> [--reason text] [--target-state hash] [--json]` and
 * `nsym reject <dir> <approvalId> --as <actorId> [--reason text] [--json]`: decides a pending request.
 * The decision wakes the task waiting on it (its events are delivered before this returns).
 */
async function decideApproval(
  session: WorkspaceSession,
  decision: 'approved' | 'rejected',
  args: ParsedArgs
): Promise<CommandResult> {
  const verb = decision === 'approved' ? 'approve' : 'reject';
  const usage = `Usage: nsym ${verb} <dir> <approvalId> --as <actorId> [--reason text]${decision === 'approved' ? ' [--target-state hash]' : ''} [--json]`;
  const approvals = requirePort<ApprovalsPort>(session, APPROVALS_PORT);
  const [approvalId, ...extra] = args.positionals;
  if (approvalId === undefined || extra.length > 0) throw new Error(usage);
  const ctx = session.newContext({ actorId: decider(args, usage) });
  const reason = one(args, 'reason');
  const targetState = one(args, 'target-state');
  // An approval bound to the state of what its call would change is approved for a state the
  // person saw: show the current one and its hash, and let them pass the hash back.
  if (decision === 'approved' && targetState === undefined) {
    const pending = await approvals.getApproval(ctx, approvalId);
    if (pending?.targetStateHash !== undefined) {
      const reading = await session.port<ToolsPort>(TOOLS_PORT)?.readTargetState?.(ctx, pending.toolName, { ...pending.args });
      throw new Error(
        reading
          ? `Approval ${approvalId} is bound to the state of what ${pending.toolName} would change. Its current state is:\n` +
              `${JSON.stringify(reading.state, null, 2)}\n` +
              (reading.hash !== pending.targetStateHash ? 'It changed since the request was made, so this request can no longer be approved.\n' : '') +
              `To approve this state: nsym approve <dir> ${approvalId} --as <actorId> --target-state ${reading.hash}`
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
 * `nsym reconcile <dir> <opKey> <confirmed|rejected> --as <actorId> [--note text] [--error-code c] [--json]`:
 * records what happened to an operation whose outcome is unknown (or that never got past PREPARED),
 * after someone checked the external system. A task held in `reconciling` goes back to the queue once
 * none of its operations is unresolved.
 */
async function reconcileOperation(session: WorkspaceSession, args: ParsedArgs): Promise<CommandResult> {
  const usage = 'Usage: nsym reconcile <dir> <opKey> <confirmed|rejected> --as <actorId> [--note text] [--error-code c] [--json]';
  const operations = requirePort<OperationsPort>(session, OPERATIONS_PORT);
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
 * `nsym audit anchor <dir> [--json]` prints the head of the tenant's audit chain as an anchor to keep
 * somewhere the store's writers cannot reach. `nsym audit verify <dir> [--anchor <seq>:<hash>]...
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
        ? `anchor ${anchor.seq}:${anchor.hash} (tenant ${anchor.tenantId})\nkeep it outside this workspace; nsym audit verify <dir> --anchor ${anchor.seq}:${anchor.hash} checks the chain still holds it`
        : `The audit chain of tenant ${ctx.tenantId} is empty: nothing to anchor yet.`,
    };
  }
  if (sub === 'verify') {
    const anchors: AuditAnchor[] = all(args, 'anchor').map((raw) => {
      const match = /^([1-9]\d{0,15}):([0-9a-f]{64})$/.exec(raw);
      if (!match) throw new Error(`--anchor is "<seq>:<64 hex digits>", got "${raw}".`);
      return { tenantId: ctx.tenantId, seq: Number(match[1]), hash: match[2]! };
    });
    const verification = await audit.verifyChain(ctx, anchors.length > 0 ? { anchors } : undefined);
    const exitCode = verification.valid ? 0 : 1;
    if (args.switches.has('json')) return { ...json({ verification }), exitCode };
    return {
      exitCode,
      stdout: verification.valid
        ? `audit chain ok: ${verification.count} entr${verification.count === 1 ? 'y' : 'ies'}` +
          (anchors.length > 0 ? `, holds ${anchors.length} anchor(s)` : ' (no anchor given: a rewrite of the whole chain would not show)')
        : `audit chain BROKEN at seq ${verification.brokenAtSeq ?? '?'}: ${verification.reason ?? 'invalid'}`,
    };
  }
  throw new Error('Usage: nsym audit anchor <dir> [--json] | nsym audit verify <dir> [--anchor <seq>:<hash>]... [--json]');
}

const RELEASE_STATES: readonly ReleaseState[] = [
  'candidate',
  'evaluating',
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

/** `nsym proposals list|get|draft|reject <dir> ...` */
async function proposalsCommand(
  session: WorkspaceSession,
  sub: string | undefined,
  args: ParsedArgs
): Promise<CommandResult> {
  const proposals = requirePort<ProposalsPort>(session, PROPOSALS_PORT);
  if (sub === 'list') {
    const agentDefName = one(args, 'agent-def');
    const state = one(args, 'state');
    if (state !== undefined && !PROPOSAL_STATES.includes(state as ProposalState)) {
      throw new Error(`--state must be one of ${PROPOSAL_STATES.join(', ')}, got "${state}".`);
    }
    const list = await proposals.listProposals(session.newContext(), {
      ...(agentDefName !== undefined ? { agentDefName } : {}),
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
      throw new Error('Usage: nsym proposals get <dir> <proposalId> [--json]');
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
      throw new Error('Usage: nsym proposals draft <dir> <agentDefName> [--max-runs n] [--as actorId] [--json]');
    }
    const maxRuns = positiveInt(args, 'max-runs');
    const actorId = one(args, 'as')?.trim();
    const ctx = session.newContext(actorId ? { actorId } : {});
    const proposal = await proposals.draftProposal(ctx, {
      agentDefName,
      ...(maxRuns !== undefined ? { maxRuns } : {}),
    });
    const deliveryFailures = (await session.flushEvents()).failures ?? [];
    if (args.switches.has('json')) return json({ proposal, deliveryFailures });
    return {
      exitCode: 0,
      stdout: [renderProposalLine(proposal), ...renderDeliveryFailures(deliveryFailures)].join('\n'),
    };
  }
  if (sub === 'reject') {
    const usage = 'Usage: nsym proposals reject <dir> <proposalId> --as <actorId> --reason <text> [--json]';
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
  throw new Error('Usage: nsym proposals list|get|draft|reject <dir> ...');
}

/** `nsym releases list|get|evaluate|promote|rollback|revoke <dir> ...` */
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
      throw new Error('Usage: nsym releases get <dir> <releaseId> [--json]');
    }
    const release = await releases.getRelease(session.newContext(), releaseId);
    if (!release) return { exitCode: 1, stdout: `No release "${releaseId}".` };
    if (args.switches.has('json')) return json(release);
    return { exitCode: 0, stdout: renderReleaseLine(release) };
  }
  if (sub === 'evaluate') {
    const usage =
      'Usage: nsym releases evaluate <dir> <releaseId> --suite <suite> [--repeats n] [--max-judge-cost usd] [--json]';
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
      'Usage: nsym releases promote <dir> <releaseId> --as <actorId> [--eval-run id] [--allow-cost-increase] [--bootstrap] [--json]';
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
    const usage = 'Usage: nsym releases rollback <dir> --as <actorId> [--name name] [--to releaseId] [--reason text] [--json]';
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
    const usage = 'Usage: nsym releases revoke <dir> <releaseId> --as <actorId> --reason <text> [--json]';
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
  throw new Error('Usage: nsym releases list|get|evaluate|promote|rollback|revoke <dir> ...');
}

/** `nsym memory claims|verify|invalidate|export <dir> ...` */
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
    const usage = 'Usage: nsym memory verify <dir> <claimId> --as <actorId> [--json]';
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
    const usage = 'Usage: nsym memory invalidate <dir> <claimId> --as <actorId> [--reason text] [--json]';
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
  throw new Error('Usage: nsym memory claims|verify|invalidate|export <dir> ...');
}

/** `nsym kill-switch status|on|off <dir> ...` */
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
    const usage = `Usage: nsym kill-switch ${sub} <dir> --as <actorId> [--reason text] [--json]`;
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
  throw new Error('Usage: nsym kill-switch status|on|off <dir> ...');
}

/** `nsym simulate <dir> --file <candidates.json> [--id simId] [--goal goalId] [--goal-revision n] [--as actorId] [--json]` */
async function simulateCommand(session: WorkspaceSession, args: ParsedArgs): Promise<CommandResult> {
  const usage =
    'Usage: nsym simulate <dir> (--file <candidates.json> [--id simId] [--goal goalId] [--goal-revision n] | --get <simId>) [--as actorId] [--json]';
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

type RetentionTarget = 'tasks' | 'feedback' | 'evals' | 'events';
const RETENTION_TARGETS: readonly RetentionTarget[] = ['tasks', 'feedback', 'evals', 'events'];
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
  for (const t of rawTargets) {
    if (!RETENTION_TARGETS.includes(t as RetentionTarget)) {
      throw new Error(`--target must be one of ${RETENTION_TARGETS.join(', ')}, got "${t}".`);
    }
  }
  const explicit = rawTargets.length > 0;
  const selected = new Set<RetentionTarget>(
    explicit ? (rawTargets as RetentionTarget[]) : RETENTION_TARGETS
  );

  let tasksResult: PruneTasksResult | undefined;
  let feedbackResult: PruneFeedbackResult | undefined;
  let evalsResult: PruneRecordingsResult | undefined;
  let eventsResult: PruneEventsResult | undefined;

  if (selected.has('tasks')) {
    const tasks = session.port<TasksPort>(TASKS_PORT);
    if (tasks?.pruneTasks) {
      tasksResult = await tasks.pruneTasks(ctx, { beforeIso });
    } else if (explicit) {
      throw new Error(`This workspace loads no kit supporting ${TASKS_PORT} pruneTasks.`);
    }
  }

  if (selected.has('feedback')) {
    const diagnostics = session.port<DiagnosticsPort>(DIAGNOSTICS_PORT);
    if (diagnostics?.pruneFeedback) {
      feedbackResult = await diagnostics.pruneFeedback(ctx, { beforeIso });
    } else if (explicit) {
      throw new Error(`This workspace loads no kit supporting ${DIAGNOSTICS_PORT} pruneFeedback.`);
    }
  }

  if (selected.has('evals')) {
    const evals = session.port<EvalsPort>(EVALS_PORT);
    if (evals) {
      evalsResult = await evals.pruneRecordings(ctx, { beforeIso });
    } else if (explicit) {
      throw new Error(`This workspace loads no kit providing ${EVALS_PORT}.`);
    }
  }

  if (selected.has('events')) {
    // Settle any pending deliveries first so active consumers advance their cursors before pruning.
    await session.flushEvents();
    eventsResult = await session.kernel.pruneEvents(session.tenantId, { beforeIso });
  }

  const summary = {
    tenantId: session.tenantId,
    before: beforeIso,
    ...(tasksResult ? { tasks: tasksResult } : {}),
    ...(feedbackResult ? { feedback: feedbackResult } : {}),
    ...(evalsResult ? { evals: evalsResult } : {}),
    ...(eventsResult ? { events: eventsResult } : {}),
  };
  if (args.switches.has('json')) return json(summary);
  const lines = [`retention prune (${session.tenantId}) before ${beforeIso}:`];
  if (tasksResult) {
    lines.push(
      `  tasks: removed=${tasksResult.removedTasks} runs=${tasksResult.removedRuns} kept=${tasksResult.keptTasks}`
    );
  }
  if (feedbackResult) {
    lines.push(`  feedback: removed=${feedbackResult.removed} kept=${feedbackResult.kept}`);
  }
  if (evalsResult) {
    lines.push(`  evals: removed=${evalsResult.removed} kept=${evalsResult.kept}`);
  }
  if (eventsResult) {
    lines.push(
      `  events: removed=${eventsResult.removed} kept=${eventsResult.kept}${eventsResult.upToSeq !== undefined ? ` upToSeq=${eventsResult.upToSeq}` : ''}`
    );
  }
  return { exitCode: 0, stdout: lines.join('\n') };
}

/** Commands that take a subcommand before `<dir>` (e.g. `nsym eval run <dir> ...`). */
export const SUBCOMMAND_COMMANDS: ReadonlySet<string> = new Set([
  'eval',
  'audit',
  'proposals',
  'releases',
  'memory',
  'kill-switch',
  'retention',
]);

/** Commands that open a workspace session. */
export const SESSION_COMMANDS: ReadonlySet<string> = new Set([
  'run',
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
  'memory',
  'kill-switch',
  'retention',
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
    case 'memory':
      return memoryCommand(session, sub, args);
    case 'kill-switch':
      return killSwitchCommand(session, sub, args);
    case 'retention':
      return retentionCommand(session, sub, args);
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
