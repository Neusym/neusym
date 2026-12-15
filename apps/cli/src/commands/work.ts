// `neusym work`, the CLI's worker loop, and `neusym status`, the depth of the queues it works.

import type { ResumeStalledSagasResult } from '@neusym/contract-saga';
import type { SweepUnknownResult } from '@neusym/contract-operations';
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
import { TASKS_PORT } from '@neusym/contract-tasks';
import type { BusDeliveryFailure } from '@neusym/sdk';
import {
  compareDomainSeeds,
  hasDomainSeeds,
  runWorkerSweepTick,
  summarizeSeedDrift,
  WorkerSweepState,
  type TenantSweep,
  type WorkerSweepReport,
} from '@neusym/operator';
import { renderDeliveryFailures, renderJobOutcomes, renderWorkOutcomes } from '../render.js';
import type { WorkspaceSession } from '../session.js';
import { type CommandResult, type ParsedArgs, all, positiveInt, requirePort, json } from './common.js';

/** Rounds of "deliver events, run queued tasks" one command makes before it stops looping. */
export const MAX_WORK_ROUNDS = 50;

/** Rolling cap for retained outcomes/failures in long-running `neusym work --watch` mode. */
const MAX_WATCH_HISTORY = 500;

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
export async function work(session: WorkspaceSession, args: ParsedArgs): Promise<CommandResult> {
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
      const queues = new Set([TASK_QUEUE, ...configuredRoles(session).map((role) => taskQueueForRole(role))]);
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
  // Seeds only add at start: one line says when the store holds something other than the seed files.
  if (session.seeds !== undefined && hasDomainSeeds(session.seeds)) {
    try {
      const drift = summarizeSeedDrift(await compareDomainSeeds(session.kernel, session.newContext(), session.seeds));
      if (drift !== undefined) report(`${drift} (neusym seeds status shows them)`);
    } catch (err) {
      report(`comparing the seeds with the store failed: ${errorMessage(err)}`);
    }
  }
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
 * The roles a workspace's own configuration names: those the kit providing workers@1 serves
 * (`allowedRoles`) and those the kit providing tasks@1 may create (`allowedCreateRoles`). The kits are
 * found by the ports they provide, not by id, so a workspace whose providers have other ids still
 * shows (and wakes on) their queues; a provider without those settings names none.
 */
function configuredRoles(session: WorkspaceSession): string[] {
  const names = (value: unknown): string[] =>
    Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string' && v !== '*') : [];
  const providerConfig = (port: string): Readonly<Record<string, unknown>> | undefined => {
    const provider = session.kernel.plan?.portProviders.get(port);
    return provider?.startsWith('kit:') ? session.kitConfigs[provider.slice('kit:'.length)] : undefined;
  };
  return [...names(providerConfig(WORKERS_PORT)?.allowedRoles), ...names(providerConfig(TASKS_PORT)?.allowedCreateRoles)];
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
export async function showStatus(session: WorkspaceSession, args: ParsedArgs): Promise<CommandResult> {
  const queue = session.port<QueueDriver>(QUEUE_PORT);
  if (!queue) {
    throw new Error('This workspace binds no queue@1 (no loaded kit uses it), so it has no task queues to report.');
  }
  const depths = await readTaskQueueDepths(queue, session.tenantId, [
    ...configuredRoles(session),
    ...all(args, 'role'),
  ]);
  return args.switches.has('json')
    ? json({ tenantId: session.tenantId, queues: depths })
    : { exitCode: 0, stdout: renderQueueDepths(session.tenantId, depths) };
}
