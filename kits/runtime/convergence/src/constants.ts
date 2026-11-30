import type { KitManifest } from '@neusym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const CONVERGENCE_KIT: KitManifest = kitJson as KitManifest;

export const COLLECTION = 'convergence_ledgers' as const;
export const MAX_CAS_ATTEMPTS = 6;
