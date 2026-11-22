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

export function runInGuardPhase<T>(frame: GuardPhaseFrame, fn: () => T): T {
  return guardPhase.run(frame, fn);
}

export function currentGuardPhase(): GuardPhaseFrame | undefined {
  return guardPhase.getStore();
}
