import { AsyncLocalStorage } from 'node:async_hooks';

export interface GuardPhaseFrame {
  readonly point: string;
  readonly kitId: string;
  readonly stage: string;
}

/**
 * Tracks "a guard is being evaluated" across awaits, per async call chain.
 * Store views consult it so that guard Phase 1 is read-only no matter which
 * handle the guard reaches for (its read-only view, its kit's own store view,
 * or another kit's port).
 */
const guardPhase = new AsyncLocalStorage<GuardPhaseFrame>();

/**
 * Runs `fn` as part of evaluating the guard `frame` names. The executor enters it for every guard;
 * a host re-enters it for work the async chain lost track of (an isolated kit's call back to the
 * host arrives on a worker message, outside the guard's chain), so that work is read-only too.
 */
export function runInGuardPhase<T>(frame: GuardPhaseFrame, fn: () => T): T {
  return guardPhase.run(frame, fn);
}

/** The guard being evaluated on this async chain, if any (capture it before a hop, re-enter it after). */
export function currentGuardPhase(): GuardPhaseFrame | undefined {
  return guardPhase.getStore();
}
