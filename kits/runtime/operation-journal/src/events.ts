import { TIMER_SIGNAL_KIND } from '@neusym/contract-scheduler';
import { EVENT_SIGNAL_RESOLVED, type SignalResolvedPayload } from '@neusym/contract-tasks';
import type { KitInstance } from '@neusym/sdk';
import { opKeyOfProbeTimer, probeOnTimer } from './probe.js';
import type { OperationJournalRuntime } from './types.js';

/**
 * The `op-probe:<opKey>:<attempt>` timers the journal schedules for an `UNKNOWN` write fire as
 * `signal.resolved` (kind `timer`): each one probes its operation, so outcomes settle on their own
 * schedule, not only when someone runs `sweepUnknown`.
 */
export function createOperationJournalEvents(rt: OperationJournalRuntime): NonNullable<KitInstance['events']> {
  return {
    [EVENT_SIGNAL_RESOLVED]: async (ev, ctx) => {
      const signal = (ev.payload ?? {}) as Partial<SignalResolvedPayload>;
      if (signal.kind !== TIMER_SIGNAL_KIND || typeof signal.ref !== 'string') return;
      const opKey = opKeyOfProbeTimer(signal.ref);
      if (opKey !== undefined) await probeOnTimer(rt, ctx, opKey);
    },
  };
}
