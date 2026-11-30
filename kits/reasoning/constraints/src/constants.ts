import { CONSTRAINT_KINDS } from '@neusym/contract-constraints';
import type { KitManifest } from '@neusym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const CONSTRAINTS_KIT: KitManifest = kitJson as KitManifest;

export const COLLECTION = 'constraint_sets' as const;
export const NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
export const MAX_CAS_ATTEMPTS = 5;
export const VALID_KINDS: ReadonlySet<string> = new Set(CONSTRAINT_KINDS);
export const VALID_SPLIT_STRATEGIES: ReadonlySet<string> = new Set(['by_path_prefix', 'by_entity', 'sequential_freeze']);
