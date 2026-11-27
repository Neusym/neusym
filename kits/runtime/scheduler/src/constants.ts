import type { KitManifest } from '@nsym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const SCHEDULER_KIT: KitManifest = kitJson as KitManifest;

export const TIMERS_COLLECTION = 'timers';
/** The `queue@1` queue whose delayed jobs make timers fire (one job per timer, keyed by its id). */
export const TIMER_QUEUE = 'timers';
