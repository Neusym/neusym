import type { KitManifest } from '@nsym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const SKILLS_KIT: KitManifest = kitJson as KitManifest;

export const COLLECTION = 'skill_packages' as const;
export const MAX_CAS_ATTEMPTS = 5;
