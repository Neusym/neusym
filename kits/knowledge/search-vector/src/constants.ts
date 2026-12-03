import type { KitManifest } from '@neusym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const SEARCH_VECTOR_KIT: KitManifest = kitJson as KitManifest;

export const COLLECTION = 'vector_embeddings' as const;
export const DEFAULT_LIMIT = 20;
/** The `jobs@1` kind that embeds changed documents after their event was delivered. */
export const EMBED_JOB_KIND = 'search-vector/embed';
/** Index documents one embedding job embeds at most (one `embedding@1` call). */
export const EMBED_JOB_MAX_DOCS = 64;
/** Fence scope prefixes: a deletion of a source's or a document's embeddings advances its fence. */
export const SOURCE_FENCE_PREFIX = 'vector:src:';
export const DOC_FENCE_PREFIX = 'vector:doc:';
