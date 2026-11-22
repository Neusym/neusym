import type { EventContract } from '@nsym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

/**
 * Events no port contract owns. Every other event lives in the contract of the port whose kit
 * publishes it (for example `task.changed` in `@nsym/contract-tasks`).
 *
 * The kernel's own events (`"publisher": "kernel"`) are defined in `@nsym/sdk`, which the kernel
 * depends on, and declared here so kits can listen to them. No kit may publish them.
 */
export {
  EVENT_GUARD_REFUSED,
  KERNEL_EVENT_SOURCE,
  KERNEL_EVENT_TYPES,
  type GuardRefusedPayload,
} from '@nsym/sdk';

/** Events whose publishing kit's port contract is not built yet. */
export const EVENT_DERIVED_INVALIDATED = 'derived.invalidated' as const;
export const EVENT_MEMORY_CHANGED = 'memory.changed' as const;
export const EVENT_RELEASE_CHANGED = 'release.changed' as const;
export const EVENT_SOURCE_CHANGED = 'source.changed' as const;

export interface DerivedInvalidatedPayload {
  readonly sourceId: string;
  readonly derivedIds: readonly string[];
}

export interface MemoryChangedPayload {
  readonly claimId: string;
  readonly action: 'added' | 'updated' | 'invalidated';
}

export interface ReleaseChangedPayload {
  readonly releaseId: string;
  readonly status: string;
}

export interface SourceChangedPayload {
  readonly sourceId: string;
  readonly version?: string;
}

export const PLATFORM_EVENTS: readonly EventContract[] = contractJson.events as readonly EventContract[];
