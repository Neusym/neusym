import type { Kernel } from '@neusym/kernel';

export interface SupervisedWorkspaceHandle {
  readonly kernel: Kernel;
  close(): Promise<void>;
}

export interface ReloadOutcome {
  readonly generation: number;
  readonly kernel: Kernel;
  readonly level: string;
  readonly kits: readonly string[];
  /**
   * Settles once the previous generation is retired: its leases ended (or `retireTimeoutMs` passed),
   * its `workers@1` drained, its events settled and its handle closed. Never rejects.
   */
  readonly retired: Promise<void>;
}

/** A hold on one generation (`KernelSupervisor.acquire`): it is not closed while the lease lasts. */
export interface WorkspaceLease<THandle extends SupervisedWorkspaceHandle = SupervisedWorkspaceHandle> {
  readonly handle: THandle;
  readonly kernel: Kernel;
  /** Ends the lease. Calling it again does nothing. */
  release(): void;
}

export interface KernelSupervisorOptions<THandle extends SupervisedWorkspaceHandle = SupervisedWorkspaceHandle> {
  /** Callback that opens and validates a fresh shadow workspace instance. */
  readonly openWorkspace: () => Promise<THandle>;
  /** Optional drain timeout in ms passed to `workers@1.drain` on the retiring kernel (default `10_000`). */
  readonly drainTimeoutMs?: number;
  /**
   * How long a retired generation waits for its leases to end before it is drained and closed
   * anyway, in ms (default `30_000`). Work still holding it then fails as the kernel closes.
   */
  readonly retireTimeoutMs?: number;
}

const DEFAULT_DRAIN_TIMEOUT_MS = 10_000;
const DEFAULT_RETIRE_TIMEOUT_MS = 30_000;

/**
 * Zero-downtime rolling workspace supervisor:
 * 1. Boots and validates a shadow `Kernel` while the active `Kernel` continues serving traffic.
 * 2. If shadow boot fails (composition, schema, lock signature, or migration), keeps the active `Kernel` untouched.
 * 3. Atomically swaps the active pointer and tells the swap listeners (`onSwap`), so long-lived work
 *    (event streams, queue wakeups) moves to the new kernel at once.
 * 4. Retires the old generation in the background: waits until the work that leased it (`acquire`:
 *    a request, a worker tick) has ended, then drains any `workers@1` in-flight work, settles events,
 *    and closes it.
 */
export class KernelSupervisor<THandle extends SupervisedWorkspaceHandle = SupervisedWorkspaceHandle> {
  private activeHandle?: THandle;
  private generationCount = 0;
  private reloadChain: Promise<unknown> = Promise.resolve();
  private closed = false;
  /** Open leases per generation, and who waits for a generation's leases to end. */
  private readonly leaseCounts = new Map<THandle, number>();
  private readonly leaseWaiters = new Map<THandle, () => void>();
  private readonly swapListeners = new Set<(next: THandle, previous: THandle) => void>();
  private readonly retiring = new Set<Promise<void>>();

  constructor(private readonly options: KernelSupervisorOptions<THandle>) {}

  async start(): Promise<THandle> {
    if (this.closed) throw new Error('KernelSupervisor is closed.');
    if (this.activeHandle) return this.activeHandle;
    const initial = await this.options.openWorkspace();
    this.activeHandle = initial;
    this.generationCount = 1;
    return initial;
  }

  get generation(): number {
    return this.generationCount;
  }

  get current(): THandle {
    if (!this.activeHandle) {
      throw new Error(this.closed ? 'KernelSupervisor is closed.' : 'KernelSupervisor has not been started yet.');
    }
    return this.activeHandle;
  }

  get kernel(): Kernel {
    return this.current.kernel;
  }

  /**
   * Leases the current generation: a reload swaps in a new one for later work, but closes this one
   * only once every lease on it ended (or `retireTimeoutMs` passed). A host leases for each unit of
   * work that must finish on the kernel it started on (a request, a worker tick).
   */
  acquire(): WorkspaceLease<THandle> {
    if (this.closed) {
      throw Object.assign(new Error('KernelSupervisor is closed.'), { code: 'SUPERVISOR_CLOSED' });
    }
    const handle = this.current;
    this.leaseCounts.set(handle, (this.leaseCounts.get(handle) ?? 0) + 1);
    let released = false;
    return {
      handle,
      kernel: handle.kernel,
      release: () => {
        if (released) return;
        released = true;
        const left = (this.leaseCounts.get(handle) ?? 1) - 1;
        if (left > 0) {
          this.leaseCounts.set(handle, left);
          return;
        }
        this.leaseCounts.delete(handle);
        this.leaseWaiters.get(handle)?.();
      },
    };
  }

  /**
   * Calls `listener` after each swap, before the previous generation is retired, with the new and the
   * previous handle. A throwing listener is ignored. Returns the function that removes it.
   */
  onSwap(listener: (next: THandle, previous: THandle) => void): () => void {
    this.swapListeners.add(listener);
    return () => {
      this.swapListeners.delete(listener);
    };
  }

  async reload(): Promise<ReloadOutcome> {
    const runReload = async (): Promise<ReloadOutcome> => {
      if (this.closed) {
        throw Object.assign(new Error('Cannot reload a closed KernelSupervisor.'), { code: 'SUPERVISOR_CLOSED' });
      }
      // 1. Boot shadow workspace first; any error aborts BEFORE touching `activeHandle`!
      const nextHandle = await this.options.openWorkspace();
      const prevHandle = this.activeHandle;

      // 2. Atomic pointer swap; long-lived work follows the new kernel before the old one closes.
      this.activeHandle = nextHandle;
      this.generationCount++;
      const currentGen = this.generationCount;
      if (prevHandle) {
        for (const listener of [...this.swapListeners]) {
          try {
            listener(nextHandle, prevHandle);
          } catch {
            // A failing listener never undoes the swap.
          }
        }
      }

      // 3. Retire the previous generation once the work that leased it has ended.
      const retired = prevHandle ? this.retire(prevHandle, false) : Promise.resolve();
      return {
        generation: currentGen,
        kernel: nextHandle.kernel,
        level: nextHandle.kernel.level,
        kits: nextHandle.kernel.plan.kits.map((k) => k.id),
        retired,
      };
    };

    const nextPromise = this.reloadChain.then(runReload, runReload);
    this.reloadChain = nextPromise.then(
      () => undefined,
      () => undefined
    );
    return nextPromise;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.reloadChain;
    await Promise.all([...this.retiring]);
    const cur = this.activeHandle;
    this.activeHandle = undefined;
    if (cur) await this.retire(cur, true);
  }

  /**
   * Waits for `handle`'s leases to end (at most `retireTimeoutMs`), drains its `workers@1`, settles
   * its events and closes it. A retired generation's close error is swallowed; the last one's
   * (`close()`) is thrown.
   */
  private retire(handle: THandle, rethrowClose: boolean): Promise<void> {
    const run = async (): Promise<void> => {
      await this.leasesEnded(handle, this.options.retireTimeoutMs ?? DEFAULT_RETIRE_TIMEOUT_MS);
      const workers = handle.kernel.getPort<{ drain?(opts?: { timeoutMs?: number }): Promise<unknown> }>('workers@1');
      if (workers && typeof workers.drain === 'function') {
        await workers.drain({ timeoutMs: this.options.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS }).catch(() => undefined);
      }
      await handle.kernel.settleEvents().catch(() => undefined);
      if (rethrowClose) await handle.close();
      else await handle.close().catch(() => undefined);
    };
    const done = run();
    if (rethrowClose) return done;
    const tracked = done.catch(() => undefined);
    this.retiring.add(tracked);
    void tracked.then(() => this.retiring.delete(tracked));
    return tracked;
  }

  /**
   * Resolves when `handle` has no lease left, or after `timeoutMs`. A real timer, since it bounds real
   * latency; it keeps the process alive, so a retired generation's drivers are still flushed and closed.
   */
  private leasesEnded(handle: THandle, timeoutMs: number): Promise<void> {
    if (!this.leaseCounts.has(handle)) return Promise.resolve();
    return new Promise<void>((resolveWait) => {
      const finish = (): void => {
        clearTimeout(timer);
        if (this.leaseWaiters.get(handle) === finish) this.leaseWaiters.delete(handle);
        resolveWait();
      };
      const timer = setTimeout(finish, Math.max(0, timeoutMs));
      this.leaseWaiters.set(handle, finish);
    });
  }
}
