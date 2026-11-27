import type { KitManifest } from '@nsym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const SEARCH_VECTOR_KIT: KitManifest = kitJson as KitManifest;

export const COLLECTION = 'vector_embeddings' as const;
export const DEFAULT_LIMIT = 20;
