import type { KitManifest } from '@neusym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const SKILLS_KIT: KitManifest = kitJson as KitManifest;

export const COLLECTION = 'skill_packages' as const;
export const MAX_CAS_ATTEMPTS = 5;

/** The tool that runs any skill's script by name, for skills without a per-package `skill.<id>` tool. */
export const SKILL_RUN_TOOL = 'skills.run' as const;
export const SKILL_TOOL_PREFIX = 'skill.' as const;

/**
 * How long a trace's shadow overrides outlive their last write before another trace's first
 * override sweeps them: they are deleted when the eval run ends, so only a run whose process
 * stopped first leaves any (an eval run binds them again before every case).
 */
export const SHADOW_OVERRIDE_RETENTION_MS = 86_400_000;
/** How many shadow override documents one sweep looks at. */
export const SHADOW_SWEEP_LIMIT = 100;
/** A second, different version of a name already bound for the same trace: which one runs is unclear. */
export const CODE_SHADOW_OVERRIDE_CONFLICT = 'SHADOW_OVERRIDE_CONFLICT' as const;
