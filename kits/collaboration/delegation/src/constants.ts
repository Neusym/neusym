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
/** Refusal of a tainted caller's `procedureInput` for a worker role not in `taintedProcedureInputRoles`. */
export const CODE_TAINTED_DELEGATION_FORBIDDEN = 'TAINTED_DELEGATION_FORBIDDEN' as const;
/** `ContextItem.kind` of the marker a tainted parent puts on every child task it delegates. */
export const DELEGATION_TAINT_CONTEXT_KIND = 'delegation_taint' as const;
/** `ContextItem.source` of context items a calling model supplies on a delegation tool call. */
export const DELEGATION_CALLER_SOURCE = 'delegation:caller' as const;
