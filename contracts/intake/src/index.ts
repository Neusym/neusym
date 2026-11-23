import assert from 'node:assert/strict';
import type { ContextItem, EventContract, ExtensionPointContract, PortContract, RuntimeContext } from '@nsym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const INTAKE_PORT = 'intake@1' as const;

export const INTAKE_CONTRACT: PortContract = {
  port: INTAKE_PORT,
  kind: 'kit',
  capabilities: contractJson.capabilities,
  description: contractJson.description,
};

/** Admission guards, run by the `intake@1` provider before a trigger becomes a task. */
export const POINT_TRIGGER_ADMIT = 'trigger.admit' as const;
export const EVENT_INTAKE_ACCEPTED = 'intake.accepted' as const;
export const EVENT_INTAKE_REJECTED = 'intake.rejected' as const;

/** The extension points this contract owns. */
export const INTAKE_POINTS: readonly ExtensionPointContract[] =
  contractJson.points as readonly ExtensionPointContract[];
/** The events this contract owns. */
export const INTAKE_EVENTS: readonly EventContract[] = contractJson.events as readonly EventContract[];

/**
 * Prefix of the `source` intake stamps on context items a producer sends (`trigger:<producer>`),
 * unless the host lists that producer in `trustedContextProducers`.
 */
export const TRIGGER_CONTEXT_SOURCE_PREFIX = 'trigger:' as const;

export interface TriggerInput {
  /** Event producer identifier (verified against tenant scope / producer allow-list). */
  source: string;
  /**
   * The event's identifier, unique for `source` and never reused: a later delivery with the same
   * pair is a repeat of the event, deduplicated however late it arrives.
   */
  eventId: string;
  /** Declared tenant on the incoming envelope (must match `ctx.tenantId`). */
  declaredTenantId: string;
  /** Optional business-intent key for stale out-of-order event detection. */
  intentKey?: string;
  /** Producer-side timestamp (ms) used to reject stale events for the same `intentKey`. */
  eventTimestampMs?: number;
  /** Optional cryptographic or shared-secret signature token from producer. */
  producerToken?: string;
  prompt: string;
  contextItems?: readonly ContextItem[];
  goalId?: string;
  meta?: Record<string, unknown>;
}

export type IntakeStatus = 'accepted' | 'deduplicated' | 'rejected_stale' | 'rejected_guard';

export interface IntakeDecision {
  status: IntakeStatus;
  taskId?: string;
  reason?: string;
  code?: string;
}

/**
 * What `trigger.admit` guards see: the trigger without its `producerToken`. Intake checks the token
 * itself before the guards run, so no guard ever holds the producer's credential.
 */
export type TriggerAdmitInput = Readonly<Omit<TriggerInput, 'producerToken'>>;

export interface IntakeAcceptedPayload {
  readonly intakeId: string;
  readonly taskId: string;
  readonly source: string;
  readonly eventId: string;
}

export interface IntakeRejectedPayload {
  readonly source?: string;
  readonly eventId?: string;
  readonly intentKey?: string;
  readonly code: string;
  readonly reason?: string;
}

export interface IntakePort {
  /**
   * Admits one trigger. Producers are authenticated first: unless the kit is configured with
   * `requireTrustedProducer: false`, a producer that was never registered is rejected.
   * Context items carried by the trigger are stamped with the producer as their source
   * (`trigger:<producer>`) and marked `tainted`, so a producer can neither label its own content as
   * trusted nor pass it off as an untainted tool result.
   */
  admit(ctx: RuntimeContext, trigger: TriggerInput): Promise<IntakeDecision>;
  /**
   * Registers the expected token of a trusted event producer. Held in memory only: the host
   * registers its producers at every boot.
   *
   * @hostSetup Called by the host while it wires the workspace, not per tenant.
   */
  registerTrustedProducer(producerId: string, token: string): void;
}

export interface IntakeContractFixture {
  intake: IntakePort;
  ctx: RuntimeContext;
  cleanup?: () => Promise<void> | void;
}

export type IntakeContractFixtureBuilder = () => Promise<IntakeContractFixture> | IntakeContractFixture;

export interface IntakeContractCase {
  name: string;
  run(): Promise<void>;
}

export function buildIntakeContractCases(
  createFixture: IntakeContractFixtureBuilder
): readonly IntakeContractCase[] {
  const withFixture = async (body: (f: IntakeContractFixture) => Promise<void>): Promise<void> => {
    const fixture = await createFixture();
    try {
      await body(fixture);
    } finally {
      await fixture.cleanup?.();
    }
  };

  return [
    {
      name: 'rejects unregistered or spoofed producers and malformed envelopes',
      run: () =>
        withFixture(async ({ intake, ctx }) => {
          const unknown = await intake.admit(ctx, {
            source: 'unknown-producer',
            eventId: 'e1',
            declaredTenantId: ctx.tenantId,
            prompt: 'hello',
          });
          assert.equal(unknown.status, 'rejected_guard');
          assert.equal(unknown.code, 'UNKNOWN_PRODUCER');

          intake.registerTrustedProducer('hook', 'secret-tok');
          const spoofed = await intake.admit(ctx, {
            source: 'hook',
            eventId: 'e2',
            declaredTenantId: ctx.tenantId,
            producerToken: 'wrong-tok',
            prompt: 'hello',
          });
          assert.equal(spoofed.status, 'rejected_guard');
          assert.equal(spoofed.code, 'SPOOFED_PRODUCER');

          const malformed = await intake.admit(ctx, {
            source: '',
            eventId: 'e3',
            declaredTenantId: ctx.tenantId,
            prompt: 'hello',
          });
          assert.equal(malformed.status, 'rejected_guard');
          assert.equal(malformed.code, 'MALFORMED_TRIGGER');
        }),
    },
    {
      name: 'admits once per (source, eventId), deduplicates repeats, and rejects stale intent events',
      run: () =>
        withFixture(async ({ intake, ctx }) => {
          intake.registerTrustedProducer('hook', 'tok-1');
          const first = await intake.admit(ctx, {
            source: 'hook',
            eventId: 'ev-10',
            declaredTenantId: ctx.tenantId,
            producerToken: 'tok-1',
            intentKey: 'order:1',
            eventTimestampMs: 2000,
            prompt: 'Process order 1',
          });
          assert.equal(first.status, 'accepted');
          assert.ok(first.taskId);

          const dup = await intake.admit(ctx, {
            source: 'hook',
            eventId: 'ev-10',
            declaredTenantId: ctx.tenantId,
            producerToken: 'tok-1',
            intentKey: 'order:1',
            eventTimestampMs: 2000,
            prompt: 'Process order 1',
          });
          assert.equal(dup.status, 'deduplicated');
          assert.equal(dup.taskId, first.taskId);

          const stale = await intake.admit(ctx, {
            source: 'hook',
            eventId: 'ev-09',
            declaredTenantId: ctx.tenantId,
            producerToken: 'tok-1',
            intentKey: 'order:1',
            eventTimestampMs: 1000,
            prompt: 'Stale order 1',
          });
          assert.equal(stale.status, 'rejected_stale');
          assert.equal(stale.code, 'STALE_EVENT');
        }),
    },
  ];
}
