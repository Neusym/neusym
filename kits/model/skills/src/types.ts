import type { RunnerEngine } from '@neusym/contract-runner';
import type { SkillPackageConfig, SkillVersionRecord } from '@neusym/contract-skills';
import type { KitEnginePort, RuntimeHandles } from '@neusym/sdk';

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

/** A skill as one context sees it: a config package, or a stored version (with its `version`). */
export type EffectiveSkill = SkillPackageConfig & { readonly version?: number };

export interface SkillsRuntime {
  readonly handles: RuntimeHandles;
  readonly allowScriptsWithoutRunner: boolean;
  readonly packages: readonly SkillPackageConfig[];
  readonly runner: KitEnginePort<RunnerEngine> | undefined;
  readonly shadowOverrides: Map<string, string>;
  /** Tool names this kit registered at start (so a playbook only names a tool that runs its script). */
  readonly ownedTools: Set<string>;
}
