import type { Clock, KitResilienceBudget, WorkspaceResilienceConfig } from '@neusym/sdk';

export const CODE_KIT_STAGE_TIMEOUT = 'KIT_STAGE_TIMEOUT' as const;
export const CODE_GUARD_TIMEOUT_DENIED = 'GUARD_TIMEOUT_DENIED' as const;
export const CODE_KIT_CIRCUIT_OPEN = 'KIT_CIRCUIT_OPEN' as const;

interface KitCircuitState {
  failures: number;
  openedAtMs?: number;
  /** When the one trial call a half-open circuit let through started, until it succeeds or fails. */
  probeStartedAtMs?: number;
}

export interface KitCircuitSnapshot {
  readonly kitId: string;
  readonly state: 'closed' | 'open' | 'half_open';
  readonly failures: number;
  readonly openedAtMs?: number;
}

/**
 * Per-kit stage timeouts and circuit breakers. The breaker runs on the kernel's `Clock` (when a
 * circuit opened, when it may close), so tests drive it deterministically. A stage timeout bounds
 * real latency, so it runs on a real timer, never on `clock.sleep`: a test clock's `sleep` advances
 * at once and would time out every budgeted stage. The timer is cleared as the stage ends, so it
 * holds the process only while the stage runs. Security stages (`guard`, `filter`) never bypass on
 * an open circuit and fail closed on timeout.
 */
export class KitResilienceController {
  private readonly budgets = new Map<string, KitResilienceBudget>();
  private readonly states = new Map<string, KitCircuitState>();

  constructor(
    private readonly clock: Clock,
    config?: WorkspaceResilienceConfig
  ) {
    for (const [kitId, raw] of Object.entries(config?.kitBudgets ?? {})) {
      if (!raw || typeof raw !== 'object') continue;
      this.budgets.set(kitId, {
        ...(typeof raw.stageTimeoutMs === 'number' && raw.stageTimeoutMs > 0
          ? { stageTimeoutMs: Math.floor(raw.stageTimeoutMs) }
          : {}),
        ...(typeof raw.circuitFailureThreshold === 'number' && raw.circuitFailureThreshold >= 1
          ? { circuitFailureThreshold: Math.floor(raw.circuitFailureThreshold) }
          : {}),
        ...(typeof raw.circuitResetMs === 'number' && raw.circuitResetMs >= 1
          ? { circuitResetMs: Math.floor(raw.circuitResetMs) }
          : {}),
      });
    }
  }

  budgetFor(kitId: string): KitResilienceBudget | undefined {
    return this.budgets.get(kitId);
  }

  snapshot(kitId: string): KitCircuitSnapshot {
    const st = this.states.get(kitId);
    if (!st || st.openedAtMs === undefined) {
      return { kitId, state: 'closed', failures: st?.failures ?? 0 };
    }
    const resetMs = this.budgets.get(kitId)?.circuitResetMs ?? 30_000;
    const elapsed = this.clock.nowMs() - st.openedAtMs;
    return {
      kitId,
      state: elapsed >= resetMs ? 'half_open' : 'open',
      failures: st.failures,
      openedAtMs: st.openedAtMs,
    };
  }

  /**
   * Returns `true` when a bypassable non-security stage (`optional` collector or `dead-letter` reaction)
   * may execute, or `false` when short-circuited. A `closed` circuit lets every call through and an
   * `open` one none. A `half_open` one lets one trial call through and short-circuits the rest until
   * the trial reports back (`recordSuccess` closes the circuit, `recordFailure` opens it again), so a
   * kit that is still failing is not hit by every waiting call at once. A trial that never reports
   * back stops holding the circuit after another `circuitResetMs`. A caller given `true` must report.
   */
  canExecuteBypassable(kitId: string): boolean {
    const snap = this.snapshot(kitId);
    if (snap.state !== 'half_open') return snap.state === 'closed';
    const st = this.states.get(kitId)!;
    const nowMs = this.clock.nowMs();
    const resetMs = this.budgets.get(kitId)?.circuitResetMs ?? 30_000;
    if (st.probeStartedAtMs !== undefined && nowMs - st.probeStartedAtMs < resetMs) return false;
    this.states.set(kitId, { ...st, probeStartedAtMs: nowMs });
    return true;
  }

  recordSuccess(kitId: string): void {
    if (this.states.has(kitId)) {
      this.states.set(kitId, { failures: 0 });
    }
  }

  /** Records a stage failure/timeout; returns `true` when this failure newly opened (or re-opened) the circuit. */
  recordFailure(kitId: string): boolean {
    const budget = this.budgets.get(kitId);
    const threshold = budget?.circuitFailureThreshold;
    const prev = this.states.get(kitId) ?? { failures: 0 };
    const nextFailures = prev.failures + 1;
    if (threshold !== undefined && nextFailures >= threshold) {
      const wasClosed = prev.openedAtMs === undefined || this.snapshot(kitId).state === 'half_open';
      this.states.set(kitId, {
        failures: nextFailures,
        openedAtMs: this.clock.nowMs(),
      });
      return wasClosed;
    }
    this.states.set(kitId, {
      failures: nextFailures,
      ...(prev.openedAtMs !== undefined ? { openedAtMs: prev.openedAtMs } : {}),
    });
    return false;
  }

  /** Runs `fn`, failing with `KIT_STAGE_TIMEOUT` once the kit's `stageTimeoutMs` of real time has passed. */
  async runWithTimeout<T>(kitId: string, stageLabel: string, fn: () => Promise<T> | T): Promise<T> {
    const timeoutMs = this.budgets.get(kitId)?.stageTimeoutMs;
    if (timeoutMs === undefined || timeoutMs <= 0) {
      return await fn();
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        Promise.resolve().then(fn),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(
              Object.assign(
                new Error(`Kit "${kitId}" stage "${stageLabel}" exceeded latency budget of ${timeoutMs}ms.`),
                { code: CODE_KIT_STAGE_TIMEOUT, kitId, stageLabel, timeoutMs }
              )
            );
          }, timeoutMs);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}
