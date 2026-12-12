import { TIMER_SIGNAL_KIND } from '@neusym/contract-scheduler';
import { EVENT_SIGNAL_RESOLVED, type SignalResolvedPayload } from '@neusym/contract-tasks';
import type { KitInstance } from '@neusym/sdk';
import { CHOICE_WAIT_TIMER_PREFIX } from './constants.js';
import { settleIfDue } from './port.js';
import type { ChoicesRuntime } from './types.js';

export function createChoicesEvents(rt: ChoicesRuntime): NonNullable<KitInstance['events']> {
  return {
    /** A request's wait timer fired: take its default, or let it expire. */
    [EVENT_SIGNAL_RESOLVED]: async (ev, ctx) => {
      const signal = (ev.payload ?? {}) as Partial<SignalResolvedPayload>;
      if (signal.kind !== TIMER_SIGNAL_KIND || typeof signal.ref !== 'string') return;
      if (!signal.ref.startsWith(CHOICE_WAIT_TIMER_PREFIX)) return;
      try {
        await settleIfDue(rt, ctx, signal.ref.slice(CHOICE_WAIT_TIMER_PREFIX.length));
      } catch (err) {
        // A request that is gone has nothing to settle.
        if ((err as { code?: unknown }).code !== 'CHOICE_NOT_FOUND') throw err;
      }
    },
  };
}
