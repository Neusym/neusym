import type { KitManifest } from '@neusym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const MEMORY_KIT: KitManifest = kitJson as KitManifest;

export const CLAIMS_COLLECTION = 'memory_claims' as const;
export const INDEX_KIND_MEMORY_CLAIM = 'memory_claim' as const;

/** Most search-index@1 hits one `queryClaims` with a query reads while filling `limit` after its filters. */
export const MAX_QUERY_HITS = 2_000;

/** What the audit export shows in place of a claim the reader may not read. */
export const WITHHELD_TEXT = '_(withheld: not readable by this context)_';
