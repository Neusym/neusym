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
}

export interface KernelSupervisorOptions<THandle extends SupervisedWorkspaceHandle = SupervisedWorkspaceHandle> {
  /** Callback that opens and validates a fresh shadow workspace instance. */
  readonly openWorkspace: () => Promise<THandle>;
  /** Optional drain timeout in ms passed to `workers@1.drain` on the retiring kernel (default `10_000`). */
  readonly drainTimeoutMs?: number;
}

/**
 * Zero-downtime rolling workspace supervisor (`WP 5.2`):
 * 1. Boots and validates a shadow `Kernel` while the active `Kernel` continues serving traffic.
 * 2. If shadow boot fails (composition, schema, lock signature, or migration), keeps the active `Kernel` untouched.
 * 3. Atomically swaps the active pointer, drains any `workers@1` in-flight work on the retiring `Kernel`,
 *    settles events, and closes the retiring instance cleanly.
 */
export class KernelSupervisor<THandle extends SupervisedWorkspaceHandle = SupervisedWorkspaceHandle> {
  private activeHandle?: THandle;
  private generationCount = 0;
  private reloadChain: Promise<unknown> = Promise.resolve();
  private closed = false;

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
      throw new Error('KernelSupervisor has not been started yet.');
    }
    return this.activeHandle;
  }

  get kernel(): Kernel {
    return this.current.kernel;
  }

  async reload(): Promise<ReloadOutcome> {
    const runReload = async (): Promise<ReloadOutcome> => {
      if (this.closed) {
        throw Object.assign(new Error('Cannot reload a closed KernelSupervisor.'), { code: 'SUPERVISOR_CLOSED' });
      }
      // 1. Boot shadow workspace first; any error aborts BEFORE touching `activeHandle`!
      const nextHandle = await this.options.openWorkspace();
      const prevHandle = this.activeHandle;

      // 2. Atomic pointer swap
      this.activeHandle = nextHandle;
      this.generationCount++;
      const currentGen = this.generationCount;

      // 3. Gracefully drain and close retiring workspace handle
      if (prevHandle) {
        const drainTimeoutMs = this.options.drainTimeoutMs ?? 10_000;
        const workers = prevHandle.kernel.getPort<{ drain?(opts?: { timeoutMs?: number }): Promise<unknown> }>(
          'workers@1'
        );
        if (workers && typeof workers.drain === 'function') {
          await workers.drain({ timeoutMs: drainTimeoutMs }).catch(() => undefined);
        }
        await prevHandle.kernel.settleEvents().catch(() => undefined);
        await prevHandle.close().catch(() => undefined);
      }

      return {
        generation: currentGen,
        kernel: nextHandle.kernel,
        level: nextHandle.kernel.level,
        kits: nextHandle.kernel.plan.kits.map((k) => k.id),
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
    const cur = this.activeHandle;
    this.activeHandle = undefined;
    if (cur) {
      const workers = cur.kernel.getPort<{ drain?(opts?: { timeoutMs?: number }): Promise<unknown> }>('workers@1');
      if (workers && typeof workers.drain === 'function') {
        await workers.drain({ timeoutMs: this.options.drainTimeoutMs ?? 10_000 }).catch(() => undefined);
      }
      await cur.close();
    }
  }
}
