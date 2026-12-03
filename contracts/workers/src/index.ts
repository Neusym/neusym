import type { CaptureLevel, PortContract } from '@neusym/sdk';
import type { TaskStatus } from '@neusym/contract-tasks';
import contractJson from '../contract.json' with { type: 'json' };

export const WORKERS_PORT = 'workers@1' as const;

/**
 * Host-only: composition refuses any kit that lists this port in `requires` or `optional`. The host
 * (a CLI command, a server loop) reaches it through `kernel.getPort` to run queued work. A host that
 * wants everything done loops: let events deliver (`kernel.settleEvents` / `drainEvents`, which is
 * how new tasks reach the queue), call `runPending`, and stop when a call leases nothing.
 */
export const WORKERS_CONTRACT: PortContract = {
  port: WORKERS_PORT,
  kind: 'kit',
  audience: 'host',
  capabilities: contractJson.capabilities,
  description: contractJson.description,
};

/** The `queue@1` queue that holds tasks waiting for a worker. */
export const TASK_QUEUE = 'tasks' as const;

/** Returns the queue name for a task's optional `workerRole`. */
export function taskQueueForRole(workerRole?: string): string {
  return workerRole ? `${TASK_QUEUE}:${workerRole}` : TASK_QUEUE;
}

/** How many of one tenant's jobs sit on a task queue, by state. */
export interface TaskQueueDepth {
  readonly queue: string;
  /** The role whose tasks the queue holds; absent for the plain `tasks` queue. */
  readonly workerRole?: string;
  /** Jobs waiting for a worker. A queue whose `ready` count only grows has no pool serving it. */
  readonly ready: number;
  /** Jobs a worker holds now. */
  readonly leased: number;
  /** Jobs that used up their attempts. */
  readonly dead: number;
}

/** The part of `queue@1` (host `QueueDriver`, or a kit's tenant-bound port) the depth read needs. */
export interface TaskQueueJobLister {
  listJobs(
    queue: string,
    filter?: { readonly tenantId?: string; readonly status?: 'ready' | 'leased' | 'done' | 'dead' }
  ): Promise<readonly unknown[]>;
}

/**
 * Reads the depth of the plain `tasks` queue and of each role's queue for one tenant (per-role
 * queues, Step 1.3). A task whose role no workspace serves waits on its queue for good; hosts show
 * these depths (`neusym status`, the server's status route) so that is seen. Roles are read in the
 * order given, duplicates once.
 */
export async function readTaskQueueDepths(
  queue: TaskQueueJobLister,
  tenantId: string,
  workerRoles: readonly string[]
): Promise<readonly TaskQueueDepth[]> {
  const roles = [...new Set(workerRoles.filter((role) => role.length > 0))];
  const out: TaskQueueDepth[] = [];
  for (const workerRole of [undefined, ...roles]) {
    const name = taskQueueForRole(workerRole);
    const [ready, leased, dead] = await Promise.all(
      (['ready', 'leased', 'dead'] as const).map(
        async (status) => (await queue.listJobs(name, { tenantId, status })).length
      )
    );
    out.push({ queue: name, ...(workerRole !== undefined ? { workerRole } : {}), ready: ready!, leased: leased!, dead: dead! });
  }
  return out;
}

export const CODE_WORKER_ROLE_NOT_ALLOWED = 'WORKER_ROLE_NOT_ALLOWED' as const;
export const CODE_WORKER_ROLE_MISMATCH = 'WORKER_ROLE_MISMATCH' as const;

/**
 * Where a queued task came from, taken from the envelope of its `task.changed` (`queued`) event, which
 * the kernel stamped: the run continues that trace, and its events carry that cause and depth, so a
 * chain of event-started agents stays under the kernel's `maxEventDepth`. The run acts for the
 * task's own actor (`TaskRecord.actorId`), not the envelope's: a task woken by someone else's
 * `signal.resolved` was queued in the resolver's delivery, and the resolver's rights must never reach
 * it (contract review #22, as `tasks@1` `runTask` requires).
 */
export interface TaskOrigin {
  readonly traceId: string;
  readonly actorId?: string;
  readonly causationId?: string;
  readonly depth: number;
  /** The session and capture the work was queued under (the workspace's and tenant's ceilings still apply). */
  readonly sessionId?: string;
  readonly capture?: CaptureLevel;
}

/** The payload of a job on `TASK_QUEUE` (the job's key is the task id). */
export interface TaskJobPayload {
  readonly taskId: string;
  readonly origin: TaskOrigin;
}

export interface RunPendingOptions {
  /** Jobs to take in this call at most (default the worker pool's `concurrency`). */
  readonly limit?: number;
  /** Names the worker on its leases (default a new id per call). */
  readonly workerId?: string;
  /** Optional tenant scope: when set, leases and runs only queued jobs belonging to this tenant. */
  readonly tenantId?: string;
  /** Lease only this role's queue. Refused when the pool does not serve it. */
  readonly role?: string;
  /**
   * Keep the pool full until the queue runs dry: whenever a job ends (or a requeued job's backoff
   * runs out while others still run), lease the next ready job, with at most `limit` running at
   * once. Returns when no job runs and none is ready. Without it, one call runs one batch of up to
   * `limit` jobs and returns when the slowest one ends, so a task requeued mid-batch waits for it.
   */
  readonly refill?: boolean;
  /**
   * Run only queued tasks, or only deferred kit jobs (`jobs@1`); both by default. A host that delivers
   * events between commands (the CLI's final flush) runs `jobs` there, never tasks. `role` leases a
   * task queue, so it cannot be combined with `jobs`.
   */
  readonly only?: 'tasks' | 'jobs';
}

/**
 * - a task status: the run ended (or stopped) in that status and the job is done;
 * - `skipped`: nothing to run (the task is finished, waiting, or gone) and the job is done;
 * - `retry`: the run threw (for example a failed model call); the task keeps its checkpoint and the
 *   job is leased again after the retry delay;
 * - `gave_up`: the run threw on its last attempt; the task is marked `failed` (`RETRIES_EXHAUSTED`);
 * - `lease_lost`: another worker took the job over (this one was too slow), so this one stops.
 */
export type WorkOutcomeKind = TaskStatus | 'skipped' | 'retry' | 'gave_up' | 'lease_lost';

export interface WorkOutcome {
  readonly tenantId: string;
  readonly taskId: string;
  readonly jobId: string;
  readonly attempt: number;
  readonly outcome: WorkOutcomeKind;
  readonly error?: string;
}

/**
 * How one run of a deferred kit job (`jobs@1`) ended:
 * - `done`: the runner returned and the job is done;
 * - `retry`: the runner threw, and the job is leased again after its backoff;
 * - `skipped`: not run, and done: the `jobs@1` provider holds no record of it (it was put on the
 *   queue some other way), so there is nothing it could ever run with;
 * - `gave_up`: the job is dead and stays listed as a dead job of its kind's queue (`jobs:<kind>`):
 *   its runner threw on its last attempt, or it died without a worker answering (one that crashed on
 *   its last attempt), which the next call that runs jobs reports once;
 * - `requeued`: not run, given back without counting an attempt: the other job of its key was
 *   running, its defer was still recording it, or this process no longer has the kind's runner;
 * - `lease_lost`: another worker took the job over (this one was too slow), so this one stopped.
 */
export type JobOutcomeKind = 'done' | 'retry' | 'gave_up' | 'requeued' | 'skipped' | 'lease_lost';

export interface JobOutcome {
  readonly tenantId: string;
  /** The job's kind (`<kit id>/<name>`). */
  readonly kind: string;
  /** The key the kit deferred it under: an id or digest, never content. */
  readonly key: string;
  readonly jobId: string;
  readonly attempt: number;
  readonly outcome: JobOutcomeKind;
  /** Why the runner failed, redacted through `secrets@1` when it is bound. */
  readonly error?: string;
}

export interface WorkReport {
  /** Jobs leased by this call: tasks and deferred kit jobs. */
  readonly leased: number;
  readonly outcomes: readonly WorkOutcome[];
  /** How each deferred kit job this call leased ended (absent when it leased none). */
  readonly jobOutcomes?: readonly JobOutcome[];
}

export interface DrainWorkersOptions {
  /** Maximum milliseconds to wait for active in-flight runs to finish before returning (default 10_000). */
  readonly timeoutMs?: number;
}

export interface DrainWorkersResult {
  readonly drained: boolean;
  readonly remainingInFlight: number;
}

export interface WorkersPort {
  /**
   * Leases up to `limit` queued tasks and runs them concurrently, each through `tasks@1` `runTask`
   * under a context the kernel issues from the task's origin (trace, cause, depth) for the task's
   * own actor. Returns once they all ended; with `refill`, keeps leasing into free slots until the
   * queue has nothing ready (`leased` then counts every job taken). Deferred kit jobs (`jobs@1`)
   * are leased from their kinds' queues in the same turns and run with their kinds' runners, under
   * contexts issued from their origins (see `only`).
   *
   * @platformScope Acts for no single caller: every job runs under a context issued for its own
   * tenant and its task's actor.
   */
  runPending(options?: RunPendingOptions): Promise<WorkReport>;
  /**
   * Stops leasing new jobs and waits up to `timeoutMs` for all currently leased runs (and their
   * lease heartbeats) to finish cleanly.
   *
   * @platformScope Drains the host's worker pool across all tenants.
   */
  drain?(options?: DrainWorkersOptions): Promise<DrainWorkersResult>;
}
