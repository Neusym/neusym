import type { TimerRecord } from '@neusym/contract-scheduler';
import { StoreError } from '@neusym/sdk';
import type { StoredTimer } from './types.js';

/**
 * The id of the timer one `scheduler.wait` call parks on: one per run and model call, so the call
 * invoked again after the task woke finds its own timer fired instead of starting another wait.
 * Run ids are platform-issued and hold no ":", so a model's call id cannot reach another run's timer.
 */
export function waitTimerId(runId: string, callId: string): string {
  return `wait:${runId}:${callId}`;
}

export const isCasConflict = (err: unknown): boolean => err instanceof StoreError && err.code === 'CAS_CONFLICT';

export function codedError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

/** The record without the scheduler's own bookkeeping. */
export function publicTimer(stored: StoredTimer): TimerRecord {
  const { origin: _origin, ...timer } = stored;
  return timer;
}
