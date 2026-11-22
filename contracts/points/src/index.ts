import type { ExtensionPointContract } from '@nsym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

/**
 * Extension points that no port contract owns yet. Every other point lives in the contract of the
 * port whose kit runs it (for example `action.authorize` in `@nsym/contract-tools`).
 */
export const POINT_DELEGATION_SPAWN = 'delegation.spawn' as const;
export const POINT_MEMORY_ADMIT = 'memory.admit' as const;
export const POINT_PACKAGE_INSTALL = 'package.install' as const;

export interface DelegationSpawnInput {
  readonly taskId?: string;
  readonly goalId?: string;
  readonly scopeId?: string;
  readonly parentTaskId?: string;
}

export interface MemoryAdmitInput {
  readonly claimId: string;
  readonly content: unknown;
  readonly source: string;
}

export interface PackageInstallInput {
  readonly packageName: string;
  readonly version?: string;
  readonly digest?: string;
}

export const PLATFORM_POINTS: readonly ExtensionPointContract[] =
  contractJson.points as readonly ExtensionPointContract[];
