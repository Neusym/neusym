import type { KitManifest } from '@nsym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const INTAKE_KIT: KitManifest = kitJson as KitManifest;

/** The span of one admission (accepted, deduplicated or refused). */
export const ADMIT_SPAN = 'intake.admit';
export const INGEST_SPAN = 'intake.ingest_event';
export const TRIGGER_STATE_COLLECTION = 'trigger_state' as const;
export const INTAKE_RATE_BUCKETS_COLLECTION = 'intake_rate_buckets' as const;
export const MAX_THROTTLE_CAS_RETRIES = 6;
