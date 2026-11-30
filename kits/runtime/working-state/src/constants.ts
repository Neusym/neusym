import { WORKING_ATTEMPT_OUTCOMES } from '@neusym/contract-working-state';
import type { KitManifest } from '@neusym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const WORKING_STATE_KIT: KitManifest = kitJson as KitManifest;

export const COLLECTION = 'working_states' as const;
export const MAX_CAS_ATTEMPTS = 6;
export const POLICY_SOURCE = 'policy' as const;
export const LEDGER_SOURCE = 'working-state' as const;
export const VALID_OUTCOMES: ReadonlySet<string> = new Set(WORKING_ATTEMPT_OUTCOMES);
