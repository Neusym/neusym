import assert from 'node:assert/strict';
import type { Clock, PortContract, RuntimeContext, TenantBinding } from '@neusym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const QUEUE_PORT = 'queue@1' as const;

export const QUEUE_CONTRACT: PortContract = {
  port: QUEUE_PORT,
  kind: 'driver',
  capabilities: contractJson.capabilities,
  members: contractJson.members,
  readMembers: contractJson.readMembers,
  /**
   * review #2: kits call `queue@1` context-first, and the kernel binds the context's tenant:
   * - `enqueue` binds `input.tenantId` and `getJob` its tenant id: a kit enqueues and reads only its
   *   own tenant's jobs.
   * - `listJobs` binds `filter.tenantId` (filled when absent). Its kit caller, resilience's run-lease
   *   guard, holds no `contextIssuer` and lists only its own tenant's leased jobs.
   * - `lease`, `heartbeat`, `complete`, `fail` and `listAllJobs` are `"platform"`: a worker leases,
   *   answers and sweeps the jobs of every tenant. Only kits granted `contextIssuer` (worker-pool,
   *   scheduler) get them, and the context they pass is checked but binds no tenant.
   */
  tenantBinding: contractJson.tenantBinding as Readonly<Record<string, TenantBinding>>,
  description: contractJson.description,
};

/**
 * The tenant a worker issues the context of a cross-tenant call for (`lease` and `listAllJobs`, before
 * any job's tenant is known): such a call acts for no tenant. It is the platform's reserved tenant id,
 * which no real tenant may use (review #2).
 */
export const PLATFORM_CONTEXT_TENANT = '__platform__';

/** Failed attempts a job gets when `enqueue` names no `maxAttempts`. */
export const DEFAULT_MAX_JOB_ATTEMPTS = 3;

/** Default job priority when `enqueue` omits `priority` (`0..100`, higher leases first). */
export const DEFAULT_JOB_PRIORITY = 50;
export const MIN_JOB_PRIORITY = 0;
export const MAX_JOB_PRIORITY = 100;

export type QueueFairnessMode = 'fifo' | 'tenant_round_robin';

/**
 * Validates an optional priority value (`0..100` integer), returning `DEFAULT_JOB_PRIORITY` when omitted.
 */
export function resolveJobPriority(priority: number | undefined): number {
  const p = priority ?? DEFAULT_JOB_PRIORITY;
  if (!Number.isInteger(p) || p < MIN_JOB_PRIORITY || p > MAX_JOB_PRIORITY) {
    throw new Error(
      `Queue enqueue priority must be an integer in [${MIN_JOB_PRIORITY}, ${MAX_JOB_PRIORITY}], got ${String(priority)}.`
    );
  }
  return p;
}

/**
 * - `ready`: waiting for a worker (from `availableAtMs`).
 * - `leased`: a worker holds it until `leaseExpiresAtMs`; after that any worker may take it over.
 * - `done`: completed. `dead`: failed `maxAttempts` times. Neither changes again.
 */
export type QueueJobStatus = 'ready' | 'leased' | 'done' | 'dead';

export interface EnqueueInput<T = unknown> {
  readonly tenantId: string;
  readonly queue: string;
  /**
   * What the job is about (for example a task id). A tenant's queue holds at most one open job
   * (`ready` or `leased`) per key: enqueueing the key again returns that job. Once it is done or
   * dead, the key can be enqueued anew.
   */
  readonly key: string;
  /** Stored as JSON. */
  readonly payload: T;
  /** Scheduling priority in `0..100` (default `DEFAULT_JOB_PRIORITY` = 50; higher runs first). */
  readonly priority?: number;
  /** Not leased before this many milliseconds from now (default 0). */
  readonly delayMs?: number;
  /** Attempts before the job is dead (default `DEFAULT_MAX_JOB_ATTEMPTS`). */
  readonly maxAttempts?: number;
}

export interface QueueJob<T = unknown> {
  readonly id: string;
  readonly tenantId: string;
  readonly queue: string;
  readonly key: string;
  readonly payload: T;
  readonly priority: number;
  readonly status: QueueJobStatus;
  /** Leases taken so far, including ones whose worker stopped without answering. */
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly availableAtMs: number;
  /** Rises with every lease. A lease is only good while the job's epoch is still the lease's. */
  readonly epoch: number;
  readonly leasedBy?: string;
  readonly leaseExpiresAtMs?: number;
  readonly lastError?: string;
  readonly enqueuedAt: string;
  readonly updatedAt: string;
}

/** A worker's hold on one job. */
export interface JobLease<T = unknown> {
  readonly job: QueueJob<T>;
  readonly workerId: string;
  readonly epoch: number;
  readonly expiresAtMs: number;
}

export interface LeaseOptions {
  readonly workerId: string;
  /** Jobs to take at most (default 1). */
  readonly limit?: number;
  /** How long the lease lasts (default the driver's `leaseMs`). */
  readonly leaseMs?: number;
  /** Optional tenant filter: when set, leases only jobs belonging to this tenant. */
  readonly tenantId?: string;
  /**
   * Maximum concurrently held active leases per tenant in `queue` (counts already active leases
   * plus jobs leased in this call) so a noisy tenant cannot exhaust all worker slots.
   */
  readonly maxPerTenant?: number;
  /**
   * Ordering across tenants when leasing multiple jobs:
   * - `'fifo'` (default): strictly by `(priority DESC, availableAtMs ASC, enqueuedAt ASC)`.
   * - `'tenant_round_robin'`: interleaves one highest-priority due job per tenant per pass.
   */
  readonly fairness?: QueueFairnessMode;
}

export interface FailOptions {
  /** What went wrong; kept on the job as `lastError`. */
  readonly error: string;
  /** Not leased again before this many milliseconds from now (default 0). */
  readonly retryAfterMs?: number;
  /**
   * The job is given back for a reason that is not a failure (the work was requeued or woken while
   * the job was leased): this attempt is not counted, so the job is `ready` again and never `dead`
   * for it (review #47).
   */
  readonly requeue?: boolean;
}

export interface ListJobsFilter {
  readonly tenantId?: string;
  readonly status?: QueueJobStatus;
  /** Optional key filter (e.g. a task id) so callers check one key without scanning the entire queue. */
  readonly key?: string;
}

export interface ListAllJobsFilter {
  readonly status?: QueueJobStatus;
}

export type QueueErrorCode = 'LEASE_LOST' | 'JOB_NOT_FOUND';

export class QueueError extends Error {
  readonly code: QueueErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: QueueErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'QueueError';
    this.code = code;
    this.details = details;
  }
}

/**
 * `queue@1`: durable work for workers, across tenants. Jobs are leased, not popped: a worker that
 * stops without answering loses its lease when it expires, and the next worker takes the job over
 * with a higher epoch, which cuts the first one off (`LEASE_LOST`).
 *
 * The queue is a platform service reached by worker kits, which run work for every tenant; jobs
 * carry their tenant and kits never see another kit's queue unless they share its name.
 */
export interface QueueDriver {
  enqueue<T>(input: EnqueueInput<T>): Promise<{ job: QueueJob<T>; deduplicated: boolean }>;
  /**
   * Takes up to `limit` jobs of `queue`, oldest available first, from every tenant: `ready` jobs due
   * now, and `leased` jobs whose lease expired. An expired job with no attempts left is marked `dead`
   * instead (`lastError` says the lease expired).
   */
  lease<T>(queue: string, options: LeaseOptions): Promise<readonly JobLease<T>[]>;
  /** Extends a lease the caller still holds; throws `LEASE_LOST` otherwise. */
  heartbeat<T>(lease: JobLease<T>, leaseMs?: number): Promise<JobLease<T>>;
  /** Marks the job `done`; throws `LEASE_LOST` if the lease is no longer the caller's. */
  complete<T>(lease: JobLease<T>): Promise<QueueJob<T>>;
  /**
   * Gives the job back after a failed attempt: `ready` again after `retryAfterMs`, or `dead` once it
   * has used `maxAttempts`. With `requeue: true` the attempt is not counted and the job is always
   * `ready` again. Throws `LEASE_LOST` if the lease is no longer the caller's.
   */
  fail<T>(lease: JobLease<T>, options: FailOptions): Promise<QueueJob<T>>;
  getJob<T>(tenantId: string, jobId: string): Promise<QueueJob<T> | undefined>;
  /** A queue's jobs in enqueue order: every tenant's unless `filter.tenantId` names one. */
  listJobs<T>(queue: string, filter?: ListJobsFilter): Promise<readonly QueueJob<T>[]>;
  /**
   * A queue's jobs of every tenant, in enqueue order: a worker's sweep (review #2). Kits reach it only
   * with `contextIssuer`; their `listJobs` is bound to one tenant.
   */
  listAllJobs<T>(queue: string, filter?: ListAllJobsFilter): Promise<readonly QueueJob<T>[]>;
  /**
   * Optional host-only push wakeup hook: invokes `onAvailable` when new work becomes ready on
   * `queue`. Returns an unsubscribe callback.
   */
  subscribe?(queue: string, onAvailable: () => void): () => void;
  /**
   * Optional host-only cleanup (not a port member: kits never reach it): deletes `done` and `dead`
   * jobs of every queue last updated more than `olderThanMs` ago, measured on the clock that stamped
   * `updatedAt`, and returns how many went. Open jobs are never touched. Throws for an age that is
   * negative or not finite.
   */
  pruneCompleted?(olderThanMs: number): Promise<number>;
  close?(): Promise<void>;
}

/**
 * `queue@1` as every kit gets it (review #2): context-first, and bound to the context's tenant.
 * `enqueue`'s `input.tenantId` and `getJob`'s tenant id must be the context's; `listJobs` lists the
 * context's tenant only (`filter.tenantId` is filled in, and may not name another). The kernel refuses
 * a mismatch with `CONTEXT_TENANT_MISMATCH`. Written out rather than `KitDriverPort<QueueDriver>`, so
 * the payload type parameters survive.
 */
export interface QueueKitPort {
  enqueue<T>(ctx: RuntimeContext, input: EnqueueInput<T>): Promise<{ job: QueueJob<T>; deduplicated: boolean }>;
  getJob<T>(ctx: RuntimeContext, tenantId: string, jobId: string): Promise<QueueJob<T> | undefined>;
  listJobs<T>(ctx: RuntimeContext, queue: string, filter?: ListJobsFilter): Promise<readonly QueueJob<T>[]>;
}

/**
 * `queue@1` as a kit granted `contextIssuer` gets it: `QueueKitPort` plus the members that cross
 * tenants (`"platform"`). Their context is checked (issued by this kernel) but binds no tenant: a
 * worker passes the context it issued for the job's tenant, or one it issued for the platform.
 */
export interface QueuePlatformKitPort extends QueueKitPort {
  lease<T>(ctx: RuntimeContext, queue: string, options: LeaseOptions): Promise<readonly JobLease<T>[]>;
  heartbeat<T>(ctx: RuntimeContext, lease: JobLease<T>, leaseMs?: number): Promise<JobLease<T>>;
  complete<T>(ctx: RuntimeContext, lease: JobLease<T>): Promise<QueueJob<T>>;
  fail<T>(ctx: RuntimeContext, lease: JobLease<T>, options: FailOptions): Promise<QueueJob<T>>;
  listAllJobs<T>(ctx: RuntimeContext, queue: string, filter?: ListAllJobsFilter): Promise<readonly QueueJob<T>[]>;
}

export interface QueueContractFixture {
  queue: QueueDriver;
  clock: Clock & { advance(ms: number): void };
  /** For durable drivers: a new driver over the same storage (a process restart). */
  reopen?: () => Promise<QueueDriver> | QueueDriver;
  /**
   * For drivers whose storage several drivers can share at once (two processes on one database): a
   * second driver over the fixture driver's storage whose every storage read first awaits
   * `beforeRead()`. The suite holds one of its reads open to run the fixture driver's calls in between.
   */
  twin?: (beforeRead: () => Promise<void>) => QueueDriver;
  cleanup?: () => Promise<void> | void;
}

export type QueueContractFixtureBuilder = () => Promise<QueueContractFixture> | QueueContractFixture;

export interface QueueContractCase {
  name: string;
  run(): Promise<void>;
}

type Twin = NonNullable<QueueContractFixture['twin']>;
type Settled<R> = { status: 'fulfilled'; value: R } | { status: 'rejected'; reason: unknown };
interface Interleaved<R> {
  stalled: boolean;
  outcome: Settled<R>;
}

/**
 * Runs `call` on a twin driver held at its `stallAt`-th storage read and, while it is held, runs
 * `meanwhile`; then lets the twin go on. `stalled` is false when the twin finished in fewer reads
 * (`meanwhile` did not run): every read point has been tried.
 */
async function interleave<R>(
  twin: Twin,
  stallAt: number,
  call: (driver: QueueDriver) => Promise<R>,
  meanwhile: () => Promise<void>
): Promise<Interleaved<R>> {
  let reads = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let reached!: () => void;
  const held = new Promise<'held'>((resolve) => (reached = () => resolve('held')));
  const driver = twin(async () => {
    if (++reads !== stallAt) return;
    reached();
    await gate;
  });
  const pending: Promise<Settled<R>> = call(driver).then(
    (value) => ({ status: 'fulfilled', value }),
    (reason: unknown) => ({ status: 'rejected', reason })
  );
  const first = await Promise.race([held, pending.then(() => 'finished' as const)]);
  try {
    if (first === 'held') await meanwhile();
  } finally {
    release();
  }
  const outcome = await pending;
  await driver.close?.();
  return { stalled: first === 'held', outcome };
}

function fulfilled<R>(outcome: Settled<R>, label: string): R {
  if (outcome.status === 'rejected') assert.fail(`${label}: ${String(outcome.reason)}`);
  return outcome.value;
}

async function expectQueueError(fn: () => Promise<unknown>, code: QueueErrorCode): Promise<void> {
  await assert.rejects(fn, (err: unknown) => {
    assert.equal((err as { code?: unknown }).code, code, `expected ${code}, got ${String(err)}`);
    return true;
  });
}

/**
 * Reusable driver-agnostic contract suite for every `drivers/queue/*` driver. Drivers lease with the
 * fixture's clock and a default lease of 60 seconds.
 */
export function buildQueueContractCases(createFixture: QueueContractFixtureBuilder): readonly QueueContractCase[] {
  const withFixture = async (body: (f: QueueContractFixture) => Promise<void>): Promise<void> => {
    const fixture = await createFixture();
    try {
      await body(fixture);
    } finally {
      await fixture.queue.close?.();
      await fixture.cleanup?.();
    }
  };
  const job = (tenantId: string, key: string, extra: Partial<EnqueueInput> = {}): EnqueueInput => ({
    tenantId,
    queue: 'work',
    key,
    payload: { key },
    ...extra,
  });

  return [
    {
      name: 'keeps one open job per tenant, queue and key, and takes the key again once the job is done',
      run: () =>
        withFixture(async ({ queue }) => {
          const first = await queue.enqueue(job('t1', 'task-1'));
          assert.equal(first.deduplicated, false);
          assert.deepEqual([first.job.status, first.job.attempts, first.job.epoch, first.job.payload], ['ready', 0, 0, { key: 'task-1' }]);
          const again = await queue.enqueue(job('t1', 'task-1', { payload: { other: true } }));
          assert.deepEqual([again.deduplicated, again.job.id], [true, first.job.id]);
          // Another tenant, or another queue, is another job
          assert.equal((await queue.enqueue(job('t2', 'task-1'))).deduplicated, false);
          assert.equal((await queue.enqueue({ ...job('t1', 'task-1'), queue: 'other' })).deduplicated, false);

          const [lease] = await queue.lease('work', { workerId: 'w1' });
          assert.equal(lease?.job.id, first.job.id);
          // Still open while leased
          assert.equal((await queue.enqueue(job('t1', 'task-1'))).deduplicated, true);
          const done = await queue.complete(lease!);
          assert.equal(done.status, 'done');
          const fresh = await queue.enqueue(job('t1', 'task-1'));
          assert.equal(fresh.deduplicated, false);
          assert.notEqual(fresh.job.id, first.job.id);
        }),
    },
    {
      name: 'leases the oldest due jobs once each, across tenants, and holds delayed jobs back',
      run: () =>
        withFixture(async ({ queue, clock }) => {
          const a = (await queue.enqueue(job('t1', 'a'))).job;
          const b = (await queue.enqueue(job('t2', 'b'))).job;
          const later = (await queue.enqueue(job('t1', 'later', { delayMs: 5_000 }))).job;
          const c = (await queue.enqueue(job('t1', 'c'))).job;

          const firstTwo = await queue.lease('work', { workerId: 'w1', limit: 2 });
          assert.deepEqual(firstTwo.map((l) => l.job.id), [a.id, b.id]);
          assert.deepEqual(firstTwo.map((l) => [l.workerId, l.epoch, l.job.status, l.job.attempts]), [
            ['w1', 1, 'leased', 1],
            ['w1', 1, 'leased', 1],
          ]);
          const rest = await queue.lease('work', { workerId: 'w2', limit: 5 });
          assert.deepEqual(rest.map((l) => l.job.id), [c.id]);
          assert.deepEqual(await queue.lease('work', { workerId: 'w3' }), []);

          clock.advance(5_000);
          const delayed = await queue.lease('work', { workerId: 'w3' });
          assert.deepEqual(delayed.map((l) => l.job.id), [later.id]);
          assert.deepEqual(await queue.lease('other-queue', { workerId: 'w3' }), []);
        }),
    },
    {
      name: 'a heartbeat keeps a lease; an expired lease is taken over with a higher epoch and the old holder is cut off',
      run: () =>
        withFixture(async ({ queue, clock }) => {
          await queue.enqueue(job('t1', 'k'));
          const [held] = await queue.lease('work', { workerId: 'w1', leaseMs: 1_000 });
          clock.advance(800);
          const renewed = await queue.heartbeat(held!, 1_000);
          assert.equal(renewed.expiresAtMs, held!.expiresAtMs + 800);
          clock.advance(800);
          // Renewed, so not expired yet: nobody else gets it
          assert.deepEqual(await queue.lease('work', { workerId: 'w2' }), []);

          clock.advance(1_000);
          const [taken] = await queue.lease('work', { workerId: 'w2' });
          assert.deepEqual([taken?.job.id, taken?.epoch, taken?.job.attempts, taken?.workerId], [held!.job.id, 2, 2, 'w2']);
          await expectQueueError(() => queue.heartbeat(renewed), 'LEASE_LOST');
          await expectQueueError(() => queue.complete(renewed), 'LEASE_LOST');
          await expectQueueError(() => queue.fail(renewed, { error: 'late' }), 'LEASE_LOST');
          assert.equal((await queue.complete(taken!)).status, 'done');
          await expectQueueError(() => queue.complete(taken!), 'LEASE_LOST');
        }),
    },
    {
      name: 'a failed attempt is retried after its delay, and the job is dead after maxAttempts (an abandoned lease counts)',
      run: () =>
        withFixture(async ({ queue, clock }) => {
          const { job: enqueued } = await queue.enqueue(job('t1', 'k', { maxAttempts: 3 }));
          const [first] = await queue.lease('work', { workerId: 'w1' });
          const retry = await queue.fail(first!, { error: 'boom 1', retryAfterMs: 2_000 });
          assert.deepEqual([retry.status, retry.attempts, retry.lastError], ['ready', 1, 'boom 1']);
          assert.deepEqual(await queue.lease('work', { workerId: 'w1' }), []);
          clock.advance(2_000);

          // Second attempt: the worker stops without answering; its lease expires
          const [second] = await queue.lease('work', { workerId: 'w1', leaseMs: 1_000 });
          assert.equal(second?.job.attempts, 2);
          clock.advance(1_000);
          const [third] = await queue.lease('work', { workerId: 'w2' });
          assert.equal(third?.job.attempts, 3);
          const dead = await queue.fail(third!, { error: 'boom 3' });
          assert.deepEqual([dead.status, dead.attempts, dead.lastError], ['dead', 3, 'boom 3']);
          assert.deepEqual(await queue.lease('work', { workerId: 'w2' }), []);
          // A dead job frees its key
          assert.equal((await queue.enqueue(job('t1', 'k'))).deduplicated, false);
          assert.equal((await queue.getJob('t1', enqueued.id))?.status, 'dead');
        }),
    },
    {
      name: 'a requeued job keeps its attempts and is never dead for it (review #47)',
      run: () =>
        withFixture(async ({ queue, clock }) => {
          await queue.enqueue(job('t1', 'k', { maxAttempts: 2 }));
          // Requeued more times than maxAttempts: none of them counts.
          for (let n = 0; n < 4; n++) {
            const [held] = await queue.lease('work', { workerId: 'w1' });
            assert.equal(held?.job.attempts, 1, `requeue ${n} used an attempt`);
            const back = await queue.fail(held!, { error: 'requeued', retryAfterMs: 500, requeue: true });
            assert.deepEqual([back.status, back.attempts], ['ready', 0]);
            assert.deepEqual(await queue.lease('work', { workerId: 'w1' }), []);
            clock.advance(500);
          }
          // Real failures still count and still end the job.
          const [a] = await queue.lease('work', { workerId: 'w1' });
          await queue.fail(a!, { error: 'boom 1' });
          const [b] = await queue.lease('work', { workerId: 'w1' });
          assert.equal((await queue.fail(b!, { error: 'boom 2' })).status, 'dead');
        }),
    },
    {
      name: 'an expired lease with no attempts left is marked dead instead of handed out',
      run: () =>
        withFixture(async ({ queue, clock }) => {
          const { job: enqueued } = await queue.enqueue(job('t1', 'k', { maxAttempts: 1 }));
          await queue.lease('work', { workerId: 'w1', leaseMs: 1_000 });
          clock.advance(1_000);
          assert.deepEqual(await queue.lease('work', { workerId: 'w2' }), []);
          const dead = await queue.getJob('t1', enqueued.id);
          assert.equal(dead?.status, 'dead');
          assert.match(dead?.lastError ?? '', /lease expired/);
          // A dead job holds no lease (review #34).
          assert.equal(dead?.leasedBy, undefined);
          assert.equal(dead?.leaseExpiresAtMs, undefined);
        }),
    },
    {
      name: 'reports jobs by tenant and status, and never across tenants by id',
      run: () =>
        withFixture(async ({ queue }) => {
          const a = (await queue.enqueue(job('t1', 'a'))).job;
          const b = (await queue.enqueue(job('t2', 'b'))).job;
          await queue.lease('work', { workerId: 'w1' });
          assert.equal((await queue.getJob('t1', a.id))?.status, 'leased');
          assert.equal(await queue.getJob('t2', a.id), undefined);
          assert.deepEqual((await queue.listJobs('work')).map((j) => j.id), [a.id, b.id]);
          assert.deepEqual((await queue.listJobs('work', { tenantId: 't2' })).map((j) => j.id), [b.id]);
          assert.deepEqual((await queue.listJobs('work', { status: 'leased' })).map((j) => j.id), [a.id]);
          assert.deepEqual(await queue.listJobs('nothing-here'), []);
        }),
    },
    {
      name: 'listAllJobs sweeps every tenant of a queue, by status; listJobs for a tenant stays within it (review #2)',
      run: () =>
        withFixture(async ({ queue }) => {
          const a = (await queue.enqueue(job('t1', 'a'))).job;
          const b = (await queue.enqueue(job('t2', 'b'))).job;
          const c = (await queue.enqueue(job('t3', 'c'))).job;
          await queue.enqueue({ ...job('t1', 'elsewhere'), queue: 'other' });
          assert.deepEqual((await queue.listAllJobs('work')).map((j) => j.id), [a.id, b.id, c.id]);
          await queue.lease('work', { workerId: 'w1', limit: 2 });
          assert.deepEqual((await queue.listAllJobs('work', { status: 'leased' })).map((j) => j.id), [a.id, b.id]);
          assert.deepEqual((await queue.listAllJobs('work', { status: 'ready' })).map((j) => j.id), [c.id]);
          assert.deepEqual(await queue.listAllJobs('work', { status: 'dead' }), []);
          assert.deepEqual(await queue.listAllJobs('nothing-here'), []);
          // One tenant's listing never shows another's jobs
          assert.deepEqual((await queue.listJobs('work', { tenantId: 't2' })).map((j) => j.id), [b.id]);
          assert.deepEqual(await queue.listJobs('work', { tenantId: 't9' }), []);
        }),
    },
    {
      name: 'an enqueue held up while its key\'s job closes and the key is enqueued again still leaves one open job (shared storage)',
      run: () =>
        withFixture(async ({ queue, twin: maybeTwin }) => {
          if (!maybeTwin) return;
          // Annotated, so the loop below needs no narrowing of it
          const twin: Twin = maybeTwin;
          for (let stallAt = 1; ; stallAt++) {
            const input = { ...job('t1', 'k'), queue: `race-${stallAt}` };
            const first = (await queue.enqueue(input)).job;
            const [held] = await queue.lease(input.queue, { workerId: 'w1' });
            let again: QueueJob | undefined;
            const { stalled, outcome } = await interleave<{ job: QueueJob; deduplicated: boolean }>(
              twin,
              stallAt,
              (q) => q.enqueue(input),
              async () => {
                assert.equal((await queue.complete(held!)).status, 'done');
                again = (await queue.enqueue(input)).job;
              }
            );
            if (!stalled) {
              assert.ok(stallAt > 1, 'the twin driver reads its storage');
              break;
            }
            const label = `held at read ${stallAt}`;
            const answer = fulfilled(outcome, label);
            const open = (await queue.listJobs(input.queue)).filter((j) => j.status === 'ready' || j.status === 'leased');
            assert.deepEqual(open.map((j) => j.id), [again!.id], `${label}: one open job for the key`);
            // The held enqueue answers with the job open when it looked, never a job of its own
            assert.ok([first.id, again!.id].includes(answer.job.id), `${label}: answered ${answer.job.id}`);
            assert.equal(answer.deduplicated, true, label);
            assert.equal((await queue.lease(input.queue, { workerId: 'w2', limit: 5 })).length, 1, label);
          }
        }),
    },
    {
      name: 'a complete or fail held up while the same holder heartbeats still goes through (shared storage)',
      run: () =>
        withFixture(async ({ queue, twin: maybeTwin }) => {
          if (!maybeTwin) return;
          // Annotated, so the loop below needs no narrowing of it
          const twin: Twin = maybeTwin;
          for (const op of ['complete', 'fail'] as const) {
            for (let stallAt = 1; ; stallAt++) {
              const input = { ...job('t1', 'k', { maxAttempts: 1 }), queue: `hb-${op}-${stallAt}` };
              await queue.enqueue(input);
              const [held] = await queue.lease(input.queue, { workerId: 'w1', leaseMs: 1_000 });
              const { stalled, outcome } = await interleave<QueueJob>(
                twin,
                stallAt,
                (q) => (op === 'complete' ? q.complete(held!) : q.fail(held!, { error: 'boom' })),
                async () => {
                  assert.equal((await queue.heartbeat(held!, 1_000)).epoch, held!.epoch);
                }
              );
              if (!stalled) {
                // contract review #28: as above, a twin that never read its storage proved nothing.
                assert.ok(stallAt > 1, 'the twin driver reads its storage');
                break;
              }
              const label = `${op} held at read ${stallAt}`;
              const closed = fulfilled(outcome, label);
              const expected = op === 'complete' ? 'done' : 'dead';
              assert.equal(closed.status, expected, label);
              assert.equal((await queue.getJob('t1', held!.job.id))?.status, expected, label);
            }
          }
        }),
    },
    {
      name: 'durable drivers keep jobs and leases across a reopen',
      run: () =>
        withFixture(async ({ queue, reopen }) => {
          if (!reopen) return;
          const { job: enqueued } = await queue.enqueue(job('t1', 'k'));
          const [held] = await queue.lease('work', { workerId: 'w1' });
          const reopened = await reopen();
          try {
            assert.equal((await reopened.enqueue(job('t1', 'k'))).deduplicated, true);
            assert.equal((await reopened.getJob('t1', enqueued.id))?.status, 'leased');
            assert.equal((await reopened.complete(held!)).status, 'done');
          } finally {
            await reopened.close?.();
          }
        }),
    },
    {
      name: 'lease with tenantId scopes leasing strictly to that tenant without touching other tenants',
      run: () =>
        withFixture(async ({ queue }) => {
          const a = (await queue.enqueue(job('t1', 'k1'))).job;
          const b = (await queue.enqueue(job('t2', 'k2'))).job;

          const leasedT1 = await queue.lease('work', { workerId: 'w1', limit: 10, tenantId: 't1' });
          assert.deepEqual(
            leasedT1.map((l) => [l.job.tenantId, l.job.id]),
            [['t1', a.id]]
          );
          assert.equal((await queue.getJob('t2', b.id))?.status, 'ready');

          const leasedT2 = await queue.lease('work', { workerId: 'w2', limit: 10, tenantId: 't2' });
          assert.deepEqual(
            leasedT2.map((l) => [l.job.tenantId, l.job.id]),
            [['t2', b.id]]
          );
        }),
    },
    {
      name: 'listJobs filters by key along with tenantId and status',
      run: () =>
        withFixture(async ({ queue }) => {
          const a1 = (await queue.enqueue(job('t1', 'task-1'))).job;
          await queue.enqueue(job('t1', 'task-2'));
          await queue.enqueue(job('t2', 'task-1'));

          const readyTask1 = await queue.listJobs('work', { tenantId: 't1', status: 'ready', key: 'task-1' });
          assert.deepEqual(
            readyTask1.map((j) => j.id),
            [a1.id]
          );

          const [leased] = await queue.lease('work', { workerId: 'w1', limit: 1, tenantId: 't1' });
          assert.equal(leased?.job.id, a1.id);

          assert.deepEqual(
            (await queue.listJobs('work', { tenantId: 't1', status: 'leased', key: 'task-1' })).map((j) => j.id),
            [a1.id]
          );
          assert.deepEqual(
            (await queue.listJobs('work', { tenantId: 't1', status: 'leased', key: 'task-2' })).map((j) => j.id),
            []
          );
        }),
    },
    {
      name: 'orders ready jobs by priority descending before availability and preserves FIFO within equal priority',
      run: () =>
        withFixture(async ({ queue }) => {
          const low = (await queue.enqueue(job('t1', 'low', { priority: 10 }))).job;
          const def = (await queue.enqueue(job('t1', 'def'))).job;
          const high1 = (await queue.enqueue(job('t2', 'high-1', { priority: 90 }))).job;
          const high2 = (await queue.enqueue(job('t1', 'high-2', { priority: 90 }))).job;
          assert.equal(def.priority, DEFAULT_JOB_PRIORITY);
          assert.equal(high1.priority, 90);

          const leased = await queue.lease('work', { workerId: 'w1', limit: 4 });
          assert.deepEqual(
            leased.map((l) => l.job.id),
            [high1.id, high2.id, def.id, low.id]
          );
        }),
    },
    {
      name: 'enforces maxPerTenant active lease caps and tenant_round_robin fairness against noisy neighbors',
      run: () =>
        withFixture(async ({ queue }) => {
          const a1 = (await queue.enqueue(job('noisy', 'n1'))).job;
          const a2 = (await queue.enqueue(job('noisy', 'n2'))).job;
          const a3 = (await queue.enqueue(job('noisy', 'n3'))).job;
          const b1 = (await queue.enqueue(job('quiet', 'q1'))).job;
          const c1 = (await queue.enqueue(job('other', 'o1'))).job;

          // Round-robin + maxPerTenant: 1 -> picks 1 job per tenant even though 'noisy' enqueued 3 first
          const batch1 = await queue.lease('work', {
            workerId: 'w1',
            limit: 2,
            maxPerTenant: 1,
            fairness: 'tenant_round_robin',
          });
          assert.deepEqual(
            batch1.map((l) => l.job.id),
            [a1.id, b1.id]
          );

          // While a1 and b1 are still actively leased, another worker with maxPerTenant: 1 skips noisy & quiet and takes c1!
          const batch2 = await queue.lease('work', {
            workerId: 'w2',
            limit: 3,
            maxPerTenant: 1,
            fairness: 'tenant_round_robin',
          });
          assert.deepEqual(
            batch2.map((l) => l.job.id),
            [c1.id]
          );

          // Completing a1 frees noisy's tenant slot so a2 can now be leased
          await queue.complete(batch1[0]!);
          const batch3 = await queue.lease('work', {
            workerId: 'w2',
            limit: 2,
            maxPerTenant: 1,
          });
          assert.deepEqual(
            batch3.map((l) => l.job.id),
            [a2.id]
          );
          assert.equal((await queue.getJob('noisy', a3.id))?.status, 'ready');
        }),
    },
    {
      name: 'notifies queue subscribers when ready work is enqueued and stops after unsubscribe',
      run: () =>
        withFixture(async ({ queue }) => {
          if (!queue.subscribe) return;
          let wakes = 0;
          const unsub = queue.subscribe('work', () => {
            wakes++;
          });
          await queue.enqueue(job('t1', 'w-1'));
          await queue.enqueue({ ...job('t1', 'other-q'), queue: 'other' });
          assert.equal(wakes, 1);
          unsub();
          await queue.enqueue(job('t1', 'w-2'));
          assert.equal(wakes, 1);
        }),
    },
  ];
}
