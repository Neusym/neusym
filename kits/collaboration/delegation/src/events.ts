import { TIMER_SIGNAL_KIND } from '@neusym/contract-scheduler';
import {
  EVENT_SIGNAL_RESOLVED,
  EVENT_TASK_CHANGED,
  isTerminalTaskStatus,
  type SignalResolvedPayload,
  type TaskChangedPayload,
} from '@neusym/contract-tasks';
import type { KitInstance } from '@neusym/sdk';
import { BARRIER_TIMER_PREFIX, DISPUTE_TIMER_PREFIX } from './constants.js';
import { finalizeChildDelegations, haltChildrenOfEndedParent, resolveDisputeOnTimeout } from './lifecycle.js';
import { expireBarrier } from './timeouts.js';
import type { DelegationRuntime } from './types.js';

export function createDelegationEvents(rt: DelegationRuntime): NonNullable<KitInstance['events']> {
  return {
    [EVENT_TASK_CHANGED]: async (ev, ctx) => {
      const payload = (ev.payload ?? {}) as Partial<TaskChangedPayload>;
      if (typeof payload.taskId !== 'string' || payload.status === undefined) return;
      if (!isTerminalTaskStatus(payload.status)) return;
      await finalizeChildDelegations(rt, ctx, payload.taskId, payload.haltCode);
      // A parent that ended without completing leaves nobody to use its children's results: halt
      // the ones still running (their own task.changed carries this down the tree).
      if (payload.status !== 'completed') await haltChildrenOfEndedParent(rt, ctx, payload.taskId);
    },
    [EVENT_SIGNAL_RESOLVED]: async (ev, ctx) => {
      const signal = (ev.payload ?? {}) as Partial<SignalResolvedPayload>;
      if (signal.kind !== TIMER_SIGNAL_KIND || typeof signal.ref !== 'string') return;
      if (signal.ref.startsWith(BARRIER_TIMER_PREFIX)) {
        await expireBarrier(rt, ctx, signal.ref.slice(BARRIER_TIMER_PREFIX.length));
        return;
      }
      if (!signal.ref.startsWith(DISPUTE_TIMER_PREFIX)) return;
      await resolveDisputeOnTimeout(rt, ctx, signal.ref.slice(DISPUTE_TIMER_PREFIX.length));
    },
  };
}
