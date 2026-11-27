import type { KitManifest } from '@nsym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const RETRIEVAL_KIT: KitManifest = kitJson as KitManifest;

export const CACHE_COLLECTION = 'retrieval_cache' as const;

export const STATS_DOC_ID = '__stats__' as const;

export const DEFAULT_LIMIT = 20;
