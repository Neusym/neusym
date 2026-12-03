import { POINT_TRIGGER_ADMIT } from '@neusym/contract-intake';
import { POINT_TASK_COMPLETE } from '@neusym/contract-tasks';
import { POINT_ACTION_AUTHORIZE } from '@neusym/contract-tools';
import type { KitManifest } from '@neusym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const RULES_KIT: KitManifest = kitJson as KitManifest;

export const COLLECTION = 'rule_tables' as const;
export const RULE_TABLE_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
export const VALID_RULE_POINTS: ReadonlySet<string> = new Set([POINT_TRIGGER_ADMIT, POINT_ACTION_AUTHORIZE, POINT_TASK_COMPLETE]);
export const VALID_RULE_DECISIONS: ReadonlySet<string> = new Set(['deny', 'require_approval']);
export const MAX_CAS_ATTEMPTS = 5;

/**
 * How long a trace's shadow overrides outlive their last write before another trace's first
 * override sweeps them: they are deleted when the eval run ends, so only a run whose process
 * stopped first leaves any (an eval run binds them again before every case).
 */
export const SHADOW_OVERRIDE_RETENTION_MS = 86_400_000;
/** How many shadow override documents one sweep looks at. */
export const SHADOW_SWEEP_LIMIT = 100;
/** A second, different version of a table already bound for the same trace: which one applies is unclear. */
export const CODE_SHADOW_OVERRIDE_CONFLICT = 'SHADOW_OVERRIDE_CONFLICT' as const;
