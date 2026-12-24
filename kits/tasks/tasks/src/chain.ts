import type { TaskRecord, TaskStatus } from '@neusym/contract-tasks';
import { resumeEventChain, type RuntimeContext } from '@neusym/sdk';
import { applyTransition } from './transitions.js';
import type { TaskPatch, TasksRuntime } from './types.js';

/**
 * Wakes a parked task from the place in its event chain it kept when it first waited
 * (`TaskRecord.chain`). What wakes it (a timer, a review, a task it started) is a consequence of its
 * own last run, some hops deeper: a run that continued from there would start deeper after every wait,
 * and the kernel's event depth limit would leave the task waiting for good after a few. The anchor's
 * budget still bounds a task that wakes itself without end: used up, the task goes on from the event at
 * hand and keeps a new place, that much deeper, the next time it waits.
 *
 * Woken from a shallower place than its own (a person's answer), the task goes on from there and keeps
 * that place next.
 */
export const wakeTask = async (
  runtime: TasksRuntime,
  ctx: RuntimeContext,
  task: Pick<TaskRecord, 'id' | 'chain'>,
  patch: TaskPatch,
  onlyFrom: readonly TaskStatus[]
): Promise<TaskRecord> => {
  const wake = (c: RuntimeContext, p: TaskPatch) => applyTransition(runtime, c, task.id, 'queued', p, undefined, onlyFrom);
  const { chain } = task;
  if (chain === undefined) return wake(ctx, patch);
  if ((ctx.eventDepth ?? 0) <= chain.depth) return wake(ctx, { ...patch, chain: undefined });
  return resumeEventChain(runtime.handles.eventChains, ctx, chain.anchorId, (c) =>
    wake(c, c === ctx ? { ...patch, chain: undefined } : patch)
  );
};
