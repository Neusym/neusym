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
/**
 * One document per registered producer, by producer id, in the tenant it authenticates in: the
 * hashes of its live tokens.
 */
export const PRODUCERS_COLLECTION = 'intake_producers' as const;
/**
 * How many of its own registrations (tenant and producer) a process keeps, least recently used
 * dropped first. A dropped one still counts while the producer's stored set holds its token.
 */
export const MAX_LOCAL_PRODUCERS = 10_000;
/** Attempts at adding a token to a producer's stored set when another registration moved it. */
export const MAX_REGISTER_CAS_ATTEMPTS = 6;
