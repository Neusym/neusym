import { CONSTRAINT_KINDS } from '@neusym/contract-constraints';
import type { KitManifest } from '@neusym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const CONSTRAINTS_KIT: KitManifest = kitJson as KitManifest;

export const COLLECTION = 'constraint_sets' as const;
export const NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
export const MAX_CAS_ATTEMPTS = 5;
export const VALID_KINDS: ReadonlySet<string> = new Set(CONSTRAINT_KINDS);
export const VALID_SPLIT_STRATEGIES: ReadonlySet<string> = new Set(['by_path_prefix', 'by_entity', 'sequential_freeze']);

/**
 * How long a trace's shadow overrides outlive their last write before another trace's first
 * override sweeps them: they are deleted when the eval run ends, so only a run whose process
 * stopped first leaves any (an eval run binds them again before every case).
 */
export const SHADOW_OVERRIDE_RETENTION_MS = 86_400_000;
/** How many shadow override documents one sweep looks at. */
export const SHADOW_SWEEP_LIMIT = 100;
/** A second, different version of a set already bound for the same trace: which one applies is unclear. */
export const CODE_SHADOW_OVERRIDE_CONFLICT = 'SHADOW_OVERRIDE_CONFLICT' as const;
