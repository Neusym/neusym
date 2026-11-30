import type {
  ExternalEventDecision,
  ExternalEventInput,
  IntakeDecision,
  IntakePort,
  TriggerInput,
} from '@neusym/contract-intake';
import type { RuntimeContext, RuntimeHandles, WriteOp } from '@neusym/sdk';
import type { TriggerRule } from './triggers.js';

export interface StoredIntakeRecord {
  id: string;
  kind?: 'task' | 'external_event';
  source: string;
  eventId: string;
  intentKey: string;
  eventTimestampMs: number;
  acceptedAtMs: number;
  taskId?: string;
  storedEventId?: string;
}

/** The newest accepted event timestamp of one producer's intent, kept so ordering reads one document. */
export interface StoredIntentHead {
  readonly id: string;
  readonly kind: 'task' | 'external_event';
  readonly source: string;
  readonly intentKey: string;
  readonly newestEventTimestampMs: number;
  readonly updatedAtMs: number;
}

export interface StoredTriggerState {
  readonly id: string;
  readonly ruleId: string;
  readonly groupKey: string;
  readonly lastFiredAtMs: number;
  readonly windowStartMs: number;
  readonly windowCount: number;
}

export interface StoredIntakeRateBucket {
  readonly id: string;
  readonly scope: string;
  readonly bucketKey: string;
  readonly lastAcceptedAtMs: number;
  readonly windowStartMs: number;
  readonly windowCount: number;
}

export interface ProducerRateLimitConfig {
  readonly maxPerWindow: number;
  readonly windowMs: number;
  readonly debounceMs?: number;
}

/** A trigger rule's throttle decision: the writes that record the firing, or the refusal. */
export type TriggerThrottlePlan =
  | { readonly allowed: true; readonly writes: readonly WriteOp[] }
  | { readonly allowed: false; readonly code: string; readonly reason: string };

export interface AdmitInternalOptions {
  readonly verifyProducer: boolean;
  /** True ONLY when an internal `envelope_only` trigger rule attaches strictly kernel-stamped scalar metadata. */
  readonly allowCleanEnvelope?: boolean;
  /**
   * A trigger rule's throttle, decided after every other check and committed with the event's claim,
   * so only an admitted firing uses a slot. A redelivery of a claimed event skips it.
   */
  readonly throttle?: () => Promise<TriggerThrottlePlan>;
}

export type InternalIntakePort = Omit<IntakePort, 'admit' | 'ingestEvent'> & {
  admit(ctx: RuntimeContext, trigger: TriggerInput, opts: AdmitInternalOptions): Promise<IntakeDecision>;
  ingestEvent(ctx: RuntimeContext, event: ExternalEventInput): Promise<ExternalEventDecision>;
};

/** A registered producer's token and, when bound, the only tenants it authenticates in. */
export interface TrustedProducerEntry {
  readonly token: string;
  readonly tenantIds?: ReadonlySet<string>;
}

export interface IntakeRuntime {
  readonly handles: RuntimeHandles;
  readonly requireTrustedProducer: boolean;
  readonly maxEventClockSkewMs: number;
  readonly producerRateLimit?: ProducerRateLimitConfig;
  readonly trustedContextProducers: Set<string>;
  readonly triggerRules: readonly TriggerRule[];
  readonly trustedProducers: Map<string, TrustedProducerEntry>;
}
