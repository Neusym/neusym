import type { KitManifest } from '@neusym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const INTAKE_KIT: KitManifest = kitJson as KitManifest;

/** The span of one admission (accepted, deduplicated or refused). */
export const ADMIT_SPAN = 'intake.admit';
export const INGEST_SPAN = 'intake.ingest_event';
export const TRIGGER_STATE_COLLECTION = 'trigger_state' as const;
export const INTAKE_RATE_BUCKETS_COLLECTION = 'intake_rate_buckets' as const;
export const MAX_THROTTLE_CAS_RETRIES = 6;
export const INTAKE_RECORDS_COLLECTION = 'intake_records' as const;
/** One document per (kind, producer, intentKey) holding the newest accepted event timestamp. */
export const INTENT_HEADS_COLLECTION = 'intake_intent_heads' as const;
/** Attempts at claiming an event when its intent head or trigger throttle moved concurrently. */
export const MAX_CLAIM_CAS_RETRIES = 6;
