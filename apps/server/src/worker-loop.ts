import { QUEUE_PORT, type QueueDriver } from '@neusym/contract-queue';
import { TASK_QUEUE, taskQueueForRole } from '@neusym/contract-workers';
import type { Kernel } from '@neusym/kernel';
import { runWorkerSweepTick, type WorkerSweepKernel, type WorkerSweepReport, WorkerSweepState } from '@neusym/operator';
import type { ServerMetrics } from './metrics.js';
import type { OperatorServerOptions } from './options.js';

/**
 * Runs one server worker pass: drains pending cross-process events, fires due timers, sweeps unknown
 * ops & stalled sagas, then runs queued worker jobs. `runWorkerSweepTick` from `@neusym/operator`,
 * which the CLI's `work` runs too; `tasksLeased` is its `jobsLeased` under the name this had.
 */
export async function runServerWorkerTick(
  kernel: WorkerSweepKernel,
  options?: {
    readonly limit?: number;
    readonly refill?: boolean;
    readonly tenantIds?: readonly string[];
    /** Told when one tenant's sweep fails; the other tenants are still swept. */
    readonly onTenantError?: (tenantId: string, err: unknown) => void;
  }
): Promise<WorkerSweepReport & { readonly tasksLeased: number }> {
  const report = await runWorkerSweepTick(kernel, {
    ...(options?.limit !== undefined ? { limit: options.limit } : {}),
    ...(options?.refill !== undefined ? { refill: options.refill } : {}),
    ...(options?.tenantIds !== undefined ? { tenantIds: options.tenantIds } : {}),
    ...(options?.onTenantError !== undefined ? { onTenantError: options.onTenantError } : {}),
  });
  return { ...report, tasksLeased: report.jobsLeased };
}

/** The server's worker loop (`workerLoop`), as the server drives it. */
export interface ServerWorkerLoop {
  /** The tenants the loop sweeps, and when it scans the store for more and prunes the queue. */
  readonly sweepState: WorkerSweepState;
  /** It runs (`GET /readyz` checks it). */
  readonly running: boolean;
  /** Its latest tick failed (`GET /readyz` checks it). */
  readonly lastTickFailed: boolean;
  /** Starts it, when `workerLoop.enabled`, once the server listens. */
  start(): void;
  /** Moves its queue wakeups to the current kernel (a reload swapped it). */
  followQueues(): void;
  /** Stops it: no tick starts and its queue wakeups end; resolves once a tick in flight has ended. */
  stop(): Promise<void>;
}

/** What the worker loop uses of the server. */
export interface WorkerLoopDeps {
  readonly options: OperatorServerOptions;
  /** Leases the current kernel for one tick: a reload closes it only after the tick. */
  leaseKernel(): { readonly kernel: Kernel; release(): void };
  /** The kernel new work starts on. */
  currentKernel(): Kernel;
  /** The server is closing: no tick starts, no wakeup schedules one. */
  isClosing(): boolean;
  readonly metrics: ServerMetrics;
}

/**
 * The server's background worker loop: runs `runWorkerSweepTick` on an adaptive timer (idle ticks
 * back off from `minIntervalMs` to `maxIntervalMs`), woken at once by the queue notifications of the
 * plain and the role task queues.
 */
export function createWorkerLoop(deps: WorkerLoopDeps): ServerWorkerLoop {
  const { options, leaseKernel, currentKernel, isClosing, metrics } = deps;
  /** Whether it runs, and whether its latest tick failed. */
  let workerLoopRunning = false;
  let lastWorkerTickFailed = false;
  /**
   * The tenants the worker loop sweeps every tick: configured ones, those of the static tokens and
   * webhooks, and every tenant seen authenticating since the server started. Every minute (and on
   * the first tick after the kernel changed, as a reload changes it) the store is scanned for
   * tenants with events too (the whole log first, then what came since, which other replicas add
   * too), and that tick sweeps every tenant found so far. So an UNKNOWN operation or a stalled saga
   * left by a crash is settled after a restart without waiting for its tenant to make a request (an
   * OIDC-only deployment names none at start), and a tenant no request names costs one sweep a
   * minute. The state also times the worker loop's queue prunes (`workerLoop.pruneCompleted`).
   */
  const sweepState = new WorkerSweepState({
    clock: { nowMs: () => performance.now() },
    tenantIds: [
      ...Object.values(options.tokens ?? {}).map((p) => p.tenantId),
      ...Object.values(options.webhooks ?? {}).map((w) => w.tenantId),
      ...(options.workerLoop?.tenantIds ?? []),
    ],
    ...(options.workerLoop?.pruneCompleted ? { pruneCompleted: options.workerLoop.pruneCompleted } : {}),
  });
  let workerTimer: ReturnType<typeof setTimeout> | undefined;
  let workerTickInFlight: Promise<void> | undefined;
  const queueUnsubscribes: (() => void)[] = [];
  /** Moves the queue wakeups to the current kernel (set while the loop runs). */
  let followQueues: (() => void) | undefined;

  return {
    sweepState,
    get running() {
      return workerLoopRunning;
    },
    get lastTickFailed() {
      return lastWorkerTickFailed;
    },
    start() {
      if (options.workerLoop?.enabled && !isClosing() && workerTimer === undefined) {
        const explicitInterval = options.workerLoop.intervalMs;
        const minIntervalMs = Math.max(
          10,
          Math.floor(options.workerLoop.minIntervalMs ?? (explicitInterval !== undefined ? Math.min(50, explicitInterval) : 50))
        );
        const maxIntervalMs = Math.max(
          minIntervalMs,
          Math.floor(options.workerLoop.maxIntervalMs ?? (explicitInterval ?? 2000))
        );
        const refill = options.workerLoop.refill ?? true;
        const limit = options.workerLoop.limit;
        const onError = options.workerLoop.onError;

        let currentBackoffMs = minIntervalMs;
        let wakeRequested = false;

        const scheduleNext = (delayMs: number) => {
          if (isClosing()) return;
          if (workerTimer !== undefined) clearTimeout(workerTimer);
          workerTimer = setTimeout(runTick, delayMs);
          workerTimer.unref?.();
        };

        const runTick = () => {
          if (isClosing()) return;
          if (workerTickInFlight) {
            wakeRequested = true;
            return;
          }
          // The tick runs on one kernel to its end, which a reload closes only after it.
          let tickLease: { readonly kernel: Kernel; release(): void };
          try {
            tickLease = leaseKernel();
          } catch (err) {
            // No kernel to lease (the workspace was closed before the server): try again later.
            lastWorkerTickFailed = true;
            onError?.(err);
            currentBackoffMs = Math.min(maxIntervalMs, currentBackoffMs * 2);
            scheduleNext(currentBackoffMs);
            return;
          }
          wakeRequested = false;
          const tickStartedMs = performance.now();
          const tickEnded = (failed: boolean): void => {
            lastWorkerTickFailed = failed;
            metrics.observeWorkerTick((performance.now() - tickStartedMs) / 1000, failed);
          };
          workerTickInFlight = runWorkerSweepTick(tickLease.kernel, {
            state: sweepState,
            refill,
            ...(limit !== undefined ? { limit } : {}),
            ...(onError !== undefined
              ? {
                  onTenantError: (tenantId: string, err: unknown) =>
                    onError(Object.assign(new Error(`sweep of tenant "${tenantId}" failed: ${err instanceof Error ? err.message : String(err)}`), { cause: err, tenantId })),
                  // The tick sweeps the tenants it knows; the next one scans again.
                  onTenantScanError: (err: unknown) => {
                    if (!isClosing()) {
                      onError(
                        Object.assign(new Error(`finding the tenants in the store failed: ${err instanceof Error ? err.message : String(err)}`), { cause: err })
                      );
                    }
                  },
                }
              : {}),
          })
            .then((res) => {
              tickEnded(false);
              if (res.pruned?.error !== undefined) {
                const err = res.pruned.error;
                onError?.(Object.assign(new Error(`pruning closed queue jobs failed: ${err instanceof Error ? err.message : String(err)}`), { cause: err }));
              } else if (res.pruned?.unsupported) {
                onError?.(new Error(`the bound ${QUEUE_PORT} driver cannot prune closed jobs (workerLoop.pruneCompleted).`));
              }
              if (res.didWork || wakeRequested) {
                currentBackoffMs = minIntervalMs;
                scheduleNext(wakeRequested ? 0 : minIntervalMs);
              } else {
                currentBackoffMs = Math.min(maxIntervalMs, currentBackoffMs * 2);
                scheduleNext(currentBackoffMs);
              }
            })
            .catch((err) => {
              tickEnded(true);
              onError?.(err);
              currentBackoffMs = Math.min(maxIntervalMs, currentBackoffMs * 2);
              scheduleNext(currentBackoffMs);
            })
            .finally(() => {
              tickLease.release();
              workerTickInFlight = undefined;
            });
        };

        // Queue notifications wake the loop at once. A reload swaps the kernel and closes the
        // old one's queue, so the subscriptions follow whichever kernel is current.
        let subscribedQueue: QueueDriver | undefined;
        followQueues = () => {
          const queueDriver = currentKernel().getPort<QueueDriver>(QUEUE_PORT);
          if (isClosing() || queueDriver === subscribedQueue) return;
          for (const unsub of queueUnsubscribes.splice(0)) {
            try {
              unsub();
            } catch {
              // The retired kernel's queue may already be closed.
            }
          }
          subscribedQueue = queueDriver;
          if (!queueDriver?.subscribe) return;
          const watchedQueues = [
            TASK_QUEUE,
            ...new Set((options.queueRoles ?? []).filter((r) => r.length > 0)).values(),
          ].map((q, idx) => (idx === 0 ? q : taskQueueForRole(q)));
          for (const qName of watchedQueues) {
            queueUnsubscribes.push(
              queueDriver.subscribe(qName, () => {
                if (isClosing()) return;
                currentBackoffMs = minIntervalMs;
                if (workerTickInFlight) {
                  wakeRequested = true;
                } else {
                  scheduleNext(0);
                }
              })
            );
          }
          // Work queued while no subscription listened is picked up now.
          if (subscribedQueue !== undefined && !workerTickInFlight) scheduleNext(0);
        };
        followQueues();

        workerLoopRunning = true;
        scheduleNext(minIntervalMs);
      }
    },
    followQueues() {
      followQueues?.();
    },
    async stop() {
      workerLoopRunning = false;
      for (const unsub of queueUnsubscribes.splice(0)) {
        try {
          unsub();
        } catch {
          // Ignore unsubscribe errors on shutdown.
        }
      }
      if (workerTimer !== undefined) {
        clearTimeout(workerTimer);
        workerTimer = undefined;
      }
      if (workerTickInFlight !== undefined) {
        await workerTickInFlight;
      }
    },
  };
}
