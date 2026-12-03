import { OPERATIONS_PORT, type OperationsPort, type SweepUnknownResult } from '@neusym/contract-operations';
import { QUEUE_PORT, type QueueDriver } from '@neusym/contract-queue';
import { SAGA_PORT, type ResumeStalledSagasResult, type SagaPort } from '@neusym/contract-saga';
import { TIMERS_PORT, type FireReport, type TimersPort } from '@neusym/contract-timers';
import { WORKERS_PORT, type RunPendingOptions, type WorkReport, type WorkersPort } from '@neusym/contract-workers';
import type { Kernel } from '@neusym/kernel';
import type { BusDeliveryFailure, BusDeliveryReport } from '@neusym/sdk';

/** How often the store is scanned for tenants with events, by default. */
export const DEFAULT_TENANT_SCAN_INTERVAL_MS = 60_000;
/** How often closed queue jobs are pruned, by default, when pruning is on. */
export const DEFAULT_QUEUE_PRUNE_INTERVAL_MS = 3_600_000;

/** The actor a tick's per-tenant sweeps act as. */
const SWEEPER_ACTOR = 'system:sweeper';

export interface QueuePruneSettings {
  /** Closed (`done`, `dead`) jobs last updated longer ago than this are deleted. */
  readonly olderThanMs: number;
  /** At most one prune this often (default `DEFAULT_QUEUE_PRUNE_INTERVAL_MS`); the first tick prunes. */
  readonly intervalMs?: number;
}

export interface WorkerSweepStateOptions {
  /**
   * A monotonic clock in ms, timing the store scans for tenants and the queue prunes: the host's
   * `performance.now`, or a test clock. Never this layer's own.
   */
  readonly clock: { nowMs(): number };
  /** Tenants swept on every tick from the start (configured ones, those of static tokens and webhooks). */
  readonly tenantIds?: Iterable<string>;
  /** How often the store is scanned for tenants with events (default `DEFAULT_TENANT_SCAN_INTERVAL_MS`). */
  readonly tenantScanIntervalMs?: number;
  /** Prunes closed queue jobs (`queue@1` driver's host-only `pruneCompleted`); absent: never. */
  readonly pruneCompleted?: QueuePruneSettings;
}

/** The tenants one tick sweeps, and why it may be missing some. */
export interface SweepTenants {
  readonly tenantIds: readonly string[];
  /** Set when scanning the store for tenants failed; the tick sweeps the tenants it knew. */
  readonly scanError?: unknown;
}

/** What a kernel needs for the store scan. */
type TenantScanKernel = Partial<Pick<Kernel, 'scanEventTenants'>>;

/**
 * What a worker loop keeps from one tick to the next: the tenants it sweeps, and when it last
 * scanned the store for more and pruned the queue. One per loop (a server's, a `work --watch`).
 */
export class WorkerSweepState {
  private readonly clock: { nowMs(): number };
  private readonly tenantScanIntervalMs: number;
  private readonly prune: Required<QueuePruneSettings> | undefined;
  /** Tenants swept on every tick: configured, and added as they are seen (a request authenticated). */
  private readonly active = new Set<string>();
  /** Tenants the store has events for, found by scans; after a restart nothing else names them. */
  private readonly inStore = new Set<string>();
  /** The last scan: on which kernel, up to which seq, and when. */
  private lastScan: { readonly kernel: TenantScanKernel; readonly headSeq: number; readonly atMs: number } | undefined;
  /** When the last prune started (undefined: none yet). */
  private lastPruneAtMs: number | undefined;

  constructor(options: WorkerSweepStateOptions) {
    this.clock = options.clock;
    const scanEvery = options.tenantScanIntervalMs ?? DEFAULT_TENANT_SCAN_INTERVAL_MS;
    if (!Number.isFinite(scanEvery) || scanEvery < 0) {
      throw new Error(`tenantScanIntervalMs must be a non-negative number, got ${scanEvery}.`);
    }
    this.tenantScanIntervalMs = scanEvery;
    if (options.pruneCompleted !== undefined) {
      const { olderThanMs } = options.pruneCompleted;
      const intervalMs = options.pruneCompleted.intervalMs ?? DEFAULT_QUEUE_PRUNE_INTERVAL_MS;
      if (!Number.isFinite(olderThanMs) || olderThanMs < 0) {
        throw new Error(`pruneCompleted.olderThanMs must be a non-negative number, got ${olderThanMs}.`);
      }
      if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
        throw new Error(`pruneCompleted.intervalMs must be a positive number, got ${intervalMs}.`);
      }
      this.prune = { olderThanMs, intervalMs };
    }
    for (const tenantId of options.tenantIds ?? []) this.addTenant(tenantId);
  }

  /** Sweeps `tenantId` on every tick from now on. Blank ids are ignored. */
  addTenant(tenantId: string): void {
    if (typeof tenantId === 'string' && tenantId.trim().length > 0) this.active.add(tenantId);
  }

  /** The tenants swept on every tick, sorted. */
  activeTenantIds(): readonly string[] {
    return [...this.active].sort();
  }

  /**
   * The tenants a tick on `kernel` sweeps: the active ones every tick; and every
   * `tenantScanIntervalMs` the store is scanned for tenants with events (the whole log first and
   * after the kernel changed, as a reload changes it; then what came since, which other processes
   * sharing the store add too), and that tick sweeps every tenant found so far. So an `UNKNOWN`
   * operation or a stalled compensation a crash left is settled after a restart without waiting for
   * its tenant to make a request, and a tenant nothing names costs one sweep per scan.
   */
  async tenantsToSweep(kernel: TenantScanKernel): Promise<SweepTenants> {
    const nowMs = this.clock.nowMs();
    let scanned = false;
    let scanError: unknown;
    const last = this.lastScan;
    if (
      typeof kernel.scanEventTenants === 'function' &&
      (last === undefined || last.kernel !== kernel || nowMs - last.atMs >= this.tenantScanIntervalMs || nowMs < last.atMs)
    ) {
      try {
        const scan = await kernel.scanEventTenants(last?.kernel === kernel ? last.headSeq : 0);
        for (const tenantId of scan.tenantIds) this.inStore.add(tenantId);
        this.lastScan = { kernel, headSeq: scan.headSeq, atMs: nowMs };
        scanned = true;
      } catch (err) {
        // The tick sweeps the tenants it knows; the next one scans again.
        scanError = err;
      }
    }
    const tenantIds = [...new Set([...this.active, ...(scanned ? this.inStore : [])])].sort();
    return scanError !== undefined ? { tenantIds, scanError } : { tenantIds };
  }

  /**
   * The age past which closed queue jobs are pruned now, when pruning is on and due; marks it done
   * (whether or not the prune then succeeds, so a failing one is not retried every tick).
   */
  takeDuePrune(): number | undefined {
    if (this.prune === undefined) return undefined;
    const nowMs = this.clock.nowMs();
    const last = this.lastPruneAtMs;
    if (last !== undefined && nowMs - last < this.prune.intervalMs && nowMs >= last) return undefined;
    this.lastPruneAtMs = nowMs;
    return this.prune.olderThanMs;
  }
}

/** One tenant's sweep: what each sweeper did, or how it failed. */
export interface TenantSweep {
  readonly tenantId: string;
  /** `operations@1` `sweepUnknown`, when the port has it. */
  readonly operations?: SweepUnknownResult;
  /** `saga@1` `resumeStalledCompensations`, when the port has it. */
  readonly compensations?: ResumeStalledSagasResult;
  /** Set when the tenant's sweep threw; the other tenants were still swept. */
  readonly error?: unknown;
}

/** A tick's queue prune. */
export interface QueuePruneReport {
  /** Closed jobs deleted. */
  readonly removed?: number;
  /** Set when the prune threw. */
  readonly error?: unknown;
  /** The bound `queue@1` driver cannot prune. */
  readonly unsupported?: true;
}

export interface WorkerSweepReport {
  /** `timers@1` `fireDue`; absent without timers. */
  readonly timers?: FireReport;
  /** One entry per tenant swept, in tenant order; empty without `operations@1`/`saga@1` sweepers. */
  readonly tenants: readonly TenantSweep[];
  /** Set when scanning the store for tenants failed (see `WorkerSweepState.tenantsToSweep`). */
  readonly tenantScanError?: unknown;
  /** `workers@1` `runPending`: queued tasks and deferred kit jobs (`jobOutcomes`) run; absent without workers. */
  readonly work?: WorkReport;
  /** Set on a tick that pruned the queue (see `WorkerSweepStateOptions.pruneCompleted`). */
  readonly pruned?: QueuePruneReport;
  /** What the tick's event drains could not deliver. */
  readonly deliveryFailures: readonly BusDeliveryFailure[];
  readonly timersLeased: number;
  /** Tasks and deferred kit jobs leased (`work.leased`). */
  readonly jobsLeased: number;
  /** A timer fired or a job was leased: a loop ticks again at once instead of backing off. */
  readonly didWork: boolean;
}

export interface WorkerSweepTickOptions {
  /** What the loop keeps between ticks: its tenants, the store scan for more, queue pruning. */
  readonly state?: WorkerSweepState;
  /** Tenants this tick sweeps besides the state's (without a state, the only ones). */
  readonly tenantIds?: readonly string[];
  /** `runPending` `limit`: jobs taken at most (default the worker pool's concurrency). */
  readonly limit?: number;
  /**
   * `runPending` `refill`: keep every slot busy until the queue runs dry. Without it one batch runs,
   * so a loop sees a stop request between batches.
   */
  readonly refill?: boolean;
  /** Told when one tenant's sweep fails, as it happens; the other tenants are still swept. */
  readonly onTenantError?: (tenantId: string, err: unknown) => void;
  /** Told when scanning the store for tenants fails, as it happens. */
  readonly onTenantScanError?: (err: unknown) => void;
}

/** What `runWorkerSweepTick` uses of a kernel (`scanEventTenants` only with a state). */
export type WorkerSweepKernel = Pick<Kernel, 'getPort' | 'createContext' | 'settleEvents' | 'drainEvents'> &
  TenantScanKernel;

/**
 * One tick of a host's worker loop (the server's `--watch` loop, the CLI's `work`):
 *
 * 1. lets pending events deliver (in this process and, with a bus that watches others, all of them),
 *    which is how new tasks and deferred jobs reach their queues;
 * 2. fires due timers (`timers@1`), and delivers what they woke;
 * 3. per tenant, sweeps `UNKNOWN` operations (`operations@1` `sweepUnknown`) and takes over stalled
 *    saga compensations (`saga@1` `resumeStalledCompensations`), as `system:sweeper`, and delivers
 *    what they settled: one tenant's failure is reported and the others are still swept;
 * 4. runs queued tasks and deferred kit jobs (`workers@1` `runPending`);
 * 5. when the state says it is due, prunes closed queue jobs through the bound `queue@1` driver's
 *    host-only `pruneCompleted` (the host's `kernel.getPort` hands it the driver itself).
 *
 * A missing port skips its step. Throws when delivery, `fireDue` or `runPending` throws (a loop
 * backs off and tries again); per-tenant sweeps, the tenant scan and the prune report their errors
 * instead.
 */
export async function runWorkerSweepTick(
  kernel: WorkerSweepKernel,
  options: WorkerSweepTickOptions = {}
): Promise<WorkerSweepReport> {
  const deliveryFailures: BusDeliveryFailure[] = [];
  const deliver = async (): Promise<void> => {
    await kernel.settleEvents();
    const report: BusDeliveryReport | undefined = await kernel.drainEvents();
    deliveryFailures.push(...(report?.failures ?? []));
  };

  let tenantIds = [...new Set(options.tenantIds ?? [])];
  let tenantScanError: unknown;
  if (options.state !== undefined) {
    const found = await options.state.tenantsToSweep(kernel);
    tenantIds = [...new Set([...found.tenantIds, ...tenantIds])];
    if (found.scanError !== undefined) {
      tenantScanError = found.scanError;
      options.onTenantScanError?.(found.scanError);
    }
  }
  tenantIds.sort();

  await deliver();
  const timers = kernel.getPort<TimersPort>(TIMERS_PORT);
  const fired = timers ? await timers.fireDue() : undefined;
  if (fired && fired.leased > 0) await deliver();

  const tenants: TenantSweep[] = [];
  const operations = kernel.getPort<OperationsPort>(OPERATIONS_PORT);
  const saga = kernel.getPort<SagaPort>(SAGA_PORT);
  if (operations?.sweepUnknown || saga?.resumeStalledCompensations) {
    let settledAny = false;
    for (const tenantId of tenantIds) {
      let swept: SweepUnknownResult | undefined;
      let resumed: ResumeStalledSagasResult | undefined;
      // One tenant's failure (its store, a probe that throws) never stops the others' sweep.
      try {
        const ctx = kernel.createContext({ tenantId, actorId: SWEEPER_ACTOR });
        if (operations?.sweepUnknown) {
          swept = await operations.sweepUnknown(ctx);
          if (swept.confirmed > 0 || swept.rejected > 0) settledAny = true;
        }
        if (saga?.resumeStalledCompensations) {
          resumed = await saga.resumeStalledCompensations(ctx);
          if (resumed.scanned > 0) settledAny = true;
        }
        tenants.push({ tenantId, ...(swept ? { operations: swept } : {}), ...(resumed ? { compensations: resumed } : {}) });
      } catch (err) {
        tenants.push({
          tenantId,
          ...(swept ? { operations: swept } : {}),
          ...(resumed ? { compensations: resumed } : {}),
          error: err,
        });
        options.onTenantError?.(tenantId, err);
      }
    }
    if (settledAny) await deliver();
  }

  const workers = kernel.getPort<WorkersPort>(WORKERS_PORT);
  const runOptions: RunPendingOptions | undefined =
    options.limit !== undefined || options.refill !== undefined
      ? {
          ...(options.limit !== undefined ? { limit: options.limit } : {}),
          ...(options.refill !== undefined ? { refill: options.refill } : {}),
        }
      : undefined;
  const work = workers ? await workers.runPending(runOptions) : undefined;
  if (work && work.leased > 0) await kernel.settleEvents();

  let pruned: QueuePruneReport | undefined;
  const olderThanMs = options.state?.takeDuePrune();
  if (olderThanMs !== undefined) {
    const queue = kernel.getPort<QueueDriver>(QUEUE_PORT);
    if (typeof queue?.pruneCompleted !== 'function') {
      pruned = { unsupported: true };
    } else {
      try {
        pruned = { removed: await queue.pruneCompleted(olderThanMs) };
      } catch (err) {
        pruned = { error: err };
      }
    }
  }

  const timersLeased = fired?.leased ?? 0;
  const jobsLeased = work?.leased ?? 0;
  return {
    ...(fired ? { timers: fired } : {}),
    tenants,
    ...(tenantScanError !== undefined ? { tenantScanError } : {}),
    ...(work ? { work } : {}),
    ...(pruned ? { pruned } : {}),
    deliveryFailures,
    timersLeased,
    jobsLeased,
    didWork: timersLeased > 0 || jobsLeased > 0,
  };
}
