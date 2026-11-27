import type { RunnerEngine } from '@nsym/contract-runner';
import type { SkillPackageConfig, SkillVersionRecord } from '@nsym/contract-skills';
import type { KitEnginePort, RuntimeHandles } from '@nsym/sdk';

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

export interface SkillsRuntime {
  readonly handles: RuntimeHandles;
  readonly allowScriptsWithoutRunner: boolean;
  readonly packages: readonly SkillPackageConfig[];
  readonly runner: KitEnginePort<RunnerEngine> | undefined;
  readonly shadowOverrides: Map<string, string>;
}
