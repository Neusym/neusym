import type { TaskRecord } from '@neusym/contract-tasks';
import type { TaskOrigin } from '@neusym/contract-workers';
import { StoreError, type StoredEvent } from '@neusym/sdk';
import type { WorkerPoolRuntime } from './types.js';

export const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));
export const codeOf = (err: unknown): string | undefined => {
  const code = (err as { code?: unknown } | undefined)?.code;
  return typeof code === 'string' && code.length > 0 ? code : undefined;
};
export const isLeaseLost = (err: unknown): boolean => codeOf(err) === 'LEASE_LOST';
export const isFenceStale = (err: unknown): boolean => codeOf(err) === 'FENCE_STALE';
export const isCasConflict = (err: unknown): boolean => err instanceof StoreError && err.code === 'CAS_CONFLICT';
export const isNonRetryable = (err: unknown): boolean => (err as { retryable?: unknown } | undefined)?.retryable === false;
export const retryAfterMsOf = (err: unknown): number | undefined => {
  const v = (err as { retryAfterMs?: unknown } | undefined)?.retryAfterMs;
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : undefined;
};

/** The origin a queued task's run continues: the kernel-stamped envelope of its `queued` event. */
export function originOf(ev: StoredEvent): TaskOrigin {
  return {
    traceId: ev.traceId,
    depth: ev.depth ?? 0,
    ...(ev.actorId !== undefined ? { actorId: ev.actorId } : {}),
    ...(ev.causationId !== undefined ? { causationId: ev.causationId } : {}),
    ...(ev.sessionId !== undefined ? { sessionId: ev.sessionId } : {}),
    ...(ev.capture !== undefined ? { capture: ev.capture } : {}),
  };
}

export const wakeDocId = (taskId: string): string => `wake:${taskId}`;

export function resolveTaskPriority(rt: WorkerPoolRuntime, task: TaskRecord): number {
  if (typeof task.priority === 'number' && Number.isInteger(task.priority) && task.priority >= 0 && task.priority <= 100) {
    return task.priority;
  }
  const urgency = task.urgency ?? 'normal';
  return rt.priorityByUrgency[urgency] ?? 50;
}
