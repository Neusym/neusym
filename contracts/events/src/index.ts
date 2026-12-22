import type { EventContract } from '@neusym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

/**
 * Events no port contract owns. Every other event lives in the contract of the port whose kit
 * publishes it (for example `task.changed` in `@neusym/contract-tasks`).
 *
 * The kernel's own events (`"publisher": "kernel"`) are defined in `@neusym/sdk`, which the kernel
 * depends on, and declared here so kits can listen to them. No kit may publish them.
 */
export {
  EVENT_BUS_DEAD_LETTERED,
  EVENT_GUARD_REFUSED,
  EVENT_OPERATOR_ACTED,
  KERNEL_EVENT_SOURCE,
  KERNEL_EVENT_TYPES,
  type BusDeadLetteredPayload,
  type GuardRefusedPayload,
  type OperatorActedPayload,
  type OperatorActSubject,
} from '@neusym/sdk';

export const EVENT_RESILIENCE_BREAKER_OPENED = 'resilience.breaker_opened' as const;
export const EVENT_RESILIENCE_BREAKER_CLOSED = 'resilience.breaker_closed' as const;

export interface ResilienceBreakerOpenedPayload {
  readonly toolName: string;
  readonly consecutiveFailures: number;
  readonly openUntilMs: number;
  readonly lastErrorCode?: string;
}

export interface ResilienceBreakerClosedPayload {
  readonly toolName: string;
}

export const PLATFORM_EVENTS: readonly EventContract[] = contractJson.events as readonly EventContract[];
