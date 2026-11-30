import type { KitManifest } from '@neusym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const SKILLS_KIT: KitManifest = kitJson as KitManifest;

export const COLLECTION = 'skill_packages' as const;
export const MAX_CAS_ATTEMPTS = 5;

/** The tool that runs any skill's script by name, for skills without a per-package `skill.<id>` tool. */
export const SKILL_RUN_TOOL = 'skills.run' as const;
export const SKILL_TOOL_PREFIX = 'skill.' as const;
