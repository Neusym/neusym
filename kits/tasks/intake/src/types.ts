import type {
  ExternalEventDecision,
  ExternalEventInput,
  IntakeDecision,
  IntakePort,
  TriggerInput,
} from '@nsym/contract-intake';
import type { RuntimeContext, RuntimeHandles } from '@nsym/sdk';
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

export interface AdmitInternalOptions {
  readonly verifyProducer: boolean;
  /** True ONLY when an internal `envelope_only` trigger rule attaches strictly kernel-stamped scalar metadata. */
  readonly allowCleanEnvelope?: boolean;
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
