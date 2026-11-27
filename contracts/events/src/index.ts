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
  EVENT_BUS_DEAD_LETTERED,
  EVENT_GUARD_REFUSED,
  KERNEL_EVENT_SOURCE,
  KERNEL_EVENT_TYPES,
  type BusDeadLetteredPayload,
  type GuardRefusedPayload,
} from '@nsym/sdk';

export const PLATFORM_EVENTS: readonly EventContract[] = contractJson.events as readonly EventContract[];
