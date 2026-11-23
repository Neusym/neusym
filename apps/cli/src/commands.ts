import {
  DIAGNOSTICS_PORT,
  FEEDBACK_SOURCES,
  REPORT_GROUPINGS,
  RUN_CATEGORIES,
  type DiagnosticsPort,
  type FeedbackSource,
  type ReportGrouping,
  type RunCategory,
} from '@nsym/contract-diagnostics';
import { APPROVALS_PORT, type ApprovalRecord, type ApprovalsPort } from '@nsym/contract-approvals';
import { AUDIT_PORT, type AuditAnchor, type AuditPort } from '@nsym/contract-audit';
import { EVALS_PORT, type EvalExpectation, type EvalsPort } from '@nsym/contract-evals';
import { INTAKE_PORT, type IntakePort } from '@nsym/contract-intake';
import { OPERATIONS_PORT, type OperationRecord, type OperationsPort } from '@nsym/contract-operations';
import { TASKS_PORT, type TaskRecord, type TasksPort } from '@nsym/contract-tasks';
import { TIMERS_PORT, type FireReport, type TimersPort } from '@nsym/contract-timers';
import { WORKERS_PORT, type WorkersPort, type WorkOutcome } from '@nsym/contract-workers';
import type { EventQuery } from '@nsym/kernel';
import type { BusDeliveryFailure, RuntimeContext } from '@nsym/sdk';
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
const SWITCHES = new Set(['json', 'full', 'shadow', 'failures', 'redeliver', 'watch', 'held-out']);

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
  run: { values: ['session', 'resume'], switches: ['full', 'json'] },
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
  approve: { values: ['as', 'reason', 'target-state'], switches: ['json'] },
  reject: { values: ['as', 'reason'], switches: ['json'] },
  reconcile: { values: ['as', 'note', 'error-code'], switches: ['json'] },
  'audit:anchor': { values: [], switches: ['json'] },
  'audit:verify': { values: ['anchor'], switches: ['json'] },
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
async function createTask(session: WorkspaceSession, ctx: RuntimeContext, prompt: string): Promise<TaskRecord> {
  const tasks = requirePort<TasksPort>(session, TASKS_PORT);
  const intake = session.port<IntakePort>(INTAKE_PORT);
  if (!intake) return tasks.createTask(ctx, { prompt });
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
  });
  if (decision.status !== 'accepted' || decision.taskId === undefined) {
    throw new Error(`Intake did not admit the prompt: ${decision.status}${decision.code ? ` (${decision.code})` : ''}.`);
  }
  const task = await tasks.getTask(ctx, decision.taskId);
  if (!task) throw new Error(`Admitted task "${decision.taskId}" is missing.`);
  return task;
}

/** `nsym run <dir> <prompt...> [--resume <taskId>] [--full] [--json]` */
async function runTask(session: WorkspaceSession, args: ParsedArgs): Promise<CommandResult> {
  const tasks = requirePort<TasksPort>(session, TASKS_PORT);
  const resume = one(args, 'resume');
  const prompt = args.positionals.join(' ').trim();
  if (resume === undefined && prompt === '') throw new Error('Give a prompt to run, or --resume <taskId>.');

  // A new task starts a session (or joins `--session`); a resumed task stays in the session it started in.
  const sessionId = one(args, 'session') ?? (resume === undefined ? session.newSessionId() : undefined);
  const ctx = session.newContext(sessionId !== undefined ? { sessionId } : {});
  const created = resume === undefined ? await createTask(session, ctx, prompt) : undefined;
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

/** `nsym report <dir> [--by category|haltCode|tool|refusal|manifest|model] [--shadow] [--json]` */
async function report(session: WorkspaceSession, args: ParsedArgs): Promise<CommandResult> {
  const diagnostics = requirePort<DiagnosticsPort>(session, DIAGNOSTICS_PORT);
  const by = one(args, 'by') ?? 'category';
  if (!REPORT_GROUPINGS.includes(by as ReportGrouping)) throw new Error(`--by must be one of ${REPORT_GROUPINGS.join(', ')}.`);
  const result = await diagnostics.report(session.newContext(), by as ReportGrouping, { includeShadow: args.switches.has('shadow') });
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

/** Commands that open a workspace session. `eval` takes a subcommand before the directory. */
export const SESSION_COMMANDS: ReadonlySet<string> = new Set([
  'run',
  'runs',
  'report',
  'feedback',
  'eval',
  'events',
  'work',
  'waiting',
  'approve',
  'reject',
  'reconcile',
  'audit',
  'session',
  'sessions',
]);

/**
 * Runs one command against an open session. `args` excludes the workspace directory (and, for
 * `eval`, the subcommand, passed as `sub`).
 */
export async function executeCommand(
  session: WorkspaceSession,
  command: string,
  argv: readonly string[],
  sub?: string
): Promise<CommandResult> {
  const args = parseArgs(argv);
  const flagKey = (command === 'eval' || command === 'audit') && sub !== undefined ? `${command}:${sub}` : command;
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
    case 'approve':
      return decideApproval(session, 'approved', args);
    case 'reject':
      return decideApproval(session, 'rejected', args);
    case 'reconcile':
      return reconcileOperation(session, args);
    case 'audit':
      return auditCommand(session, sub, args);
    case 'session':
      return showSession(session, args);
    case 'sessions':
      return listSessions(session, args);
    default:
      throw new Error(`Unknown command "${command}".`);
  }
}
