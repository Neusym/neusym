import type { RunnerDriver } from '@neusym/contract-runner';
import type { SkillPackageConfig, SkillVersionRecord } from '@neusym/contract-skills';
import type { KitDriverPort, RuntimeHandles } from '@neusym/sdk';

export interface StoredSkillHead {
  readonly kind: 'head';
  readonly latestVersion: number;
}

export interface StoredSkillVersion extends SkillVersionRecord {
  readonly kind: 'skill';
}

export interface StoredActiveSkillPointer {
  readonly kind: 'active';
  readonly pointerName: string;
  readonly skillVersionId: string;
  readonly version: number;
  readonly releaseId?: string;
  readonly activatedAt: string;
  readonly activatedBy?: string;
}

/**
 * The candidate versions bound for one shadow trace (`setShadowSkillOverride`), at most one per
 * skill name, so a bundle with several skills replays all of them.
 */
export interface StoredShadowOverrides {
  readonly kind: 'shadow';
  readonly traceId: string;
  readonly candidates: readonly { readonly name: string; readonly skillVersionId: string }[];
  readonly updatedAtMs: number;
}

/** A skill as one context sees it: a config package, or a stored version (with its `version`). */
export type EffectiveSkill = SkillPackageConfig & { readonly version?: number };

export interface SkillsRuntime {
  readonly handles: RuntimeHandles;
  readonly allowScriptsWithoutRunner: boolean;
  readonly packages: readonly SkillPackageConfig[];
  readonly runner: KitDriverPort<RunnerDriver> | undefined;
  /** Tool names this kit registered at start (so a playbook only names a tool that runs its script). */
  readonly ownedTools: Set<string>;
}
