import type { KitManifest } from '@neusym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const DELEGATION_KIT: KitManifest = kitJson as KitManifest;

export const DELEGATIONS_COLLECTION = 'delegation_records' as const;
export const DISPUTES_COLLECTION = 'delegation_disputes' as const;
export const BATCHES_COLLECTION = 'delegation_batches' as const;
export const BARRIERS_COLLECTION = 'delegation_barriers' as const;
export const DISPUTE_TIMER_PREFIX = 'dispute:' as const;
/** Timer id prefix of a barrier's wait deadline (`<prefix><barrierId>`). */
export const BARRIER_TIMER_PREFIX = 'delegation-barrier:' as const;
export const MAX_CAS_RETRIES = 24;
export const SIGNAL_WAITING = 'waiting' as const;
