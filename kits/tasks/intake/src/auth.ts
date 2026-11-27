import { TRIGGER_CONTEXT_SOURCE_PREFIX, type TriggerInput } from '@nsym/contract-intake';
import type { ContextItem, RuntimeContext, StoredEvent } from '@nsym/sdk';
import { MAX_THROTTLE_CAS_RETRIES, TRIGGER_STATE_COLLECTION } from './constants.js';
import { constantTimeEqual, isCasConflict, triggerStateId } from './helpers.js';
import { EVENT_TRIGGER_SOURCE_PREFIX, extractTriggerGroupKey, type TriggerRule } from './triggers.js';
import type { IntakeRuntime, StoredTriggerState } from './types.js';

/**
 * Context carried by a trigger is whatever the producer sent. Its `source` is replaced by the
 * producer's identity so the content cannot present itself as `system` or `user`, and it is
 * marked `tainted`, so no label the producer chose (a `kind`, a `tainted: false`) can make it
 * read as trusted. Producers the host lists in `trustedContextProducers` keep what they declare,
 * but only when they authenticated with their registered token: a name alone proves nothing
 * (with `requireTrustedProducer: false`, anyone can send under any unregistered name).
 */
export const stampContextItems = (
  rt: IntakeRuntime,
  trigger: TriggerInput,
  authenticated: boolean,
  allowCleanEnvelope: boolean
): ContextItem[] =>
  (trigger.contextItems ?? []).map((item) =>
    (authenticated && rt.trustedContextProducers.has(trigger.source)) ||
    (allowCleanEnvelope && item.kind === 'event_envelope' && item.tainted === false)
      ? item
      : {
          ...item,
          source: `${TRIGGER_CONTEXT_SOURCE_PREFIX}${trigger.source}`,
          tainted: true,
          meta: { ...item.meta, declaredSource: item.source },
        }
  );

/**
 * Checks and updates durable per-rule `cooldownMs` and `rateLimit` state. Returns `true` if
 * the rule may fire for `(rule, ev)` at `ctx.nowMs()`, or `false` if throttled.
 */
export const claimTriggerThrottleSlot = async (
  rt: IntakeRuntime,
  ctx: RuntimeContext,
  rule: TriggerRule,
  ev: StoredEvent
): Promise<boolean> => {
  const { handles } = rt;
  if (rule.cooldownMs === undefined && rule.rateLimit === undefined) return true;
  const store = handles.storeFor(ctx);
  const groupKey = extractTriggerGroupKey(rule, ev);
  const stateId = triggerStateId(rule.id, groupKey);
  const nowMs = ctx.nowMs();

  for (let attempt = 0; attempt < MAX_THROTTLE_CAS_RETRIES; attempt++) {
    const existing = await store.get<StoredTriggerState>(TRIGGER_STATE_COLLECTION, stateId);
    const prev = existing?.data;

    if (prev && rule.cooldownMs !== undefined && rule.cooldownMs > 0) {
      if (nowMs - prev.lastFiredAtMs < rule.cooldownMs) return false;
    }

    let nextWindowStart = nowMs;
    let nextWindowCount = 1;
    if (rule.rateLimit !== undefined) {
      if (prev && nowMs - prev.windowStartMs < rule.rateLimit.windowMs) {
        if (prev.windowCount >= rule.rateLimit.maxEvents) return false;
        nextWindowStart = prev.windowStartMs;
        nextWindowCount = prev.windowCount + 1;
      }
    }

    const nextState: StoredTriggerState = {
      id: stateId,
      ruleId: rule.id,
      groupKey,
      lastFiredAtMs: nowMs,
      windowStartMs: nextWindowStart,
      windowCount: nextWindowCount,
    };
    try {
      await store.commit({
        writes: [
          {
            kind: 'put',
            collection: TRIGGER_STATE_COLLECTION,
            id: stateId,
            data: nextState as unknown as Record<string, unknown>,
            expectedVersion: existing?.version ?? 0,
          },
        ],
      });
      return true;
    } catch (err) {
      if (!isCasConflict(err) || attempt + 1 >= MAX_THROTTLE_CAS_RETRIES) throw err;
    }
  }
  return false;
};

export const verifyProducerAuth = (
  rt: IntakeRuntime,
  source: string,
  producerToken: unknown
): { ok: true; authenticated: boolean } | { ok: false; code: string; reason: string } => {
  const { requireTrustedProducer, trustedProducers } = rt;
  if (source.startsWith(EVENT_TRIGGER_SOURCE_PREFIX)) {
    return {
      ok: false,
      code: 'RESERVED_SOURCE',
      reason: `Source "${source}" is reserved for intake's own event triggers.`,
    };
  }
  const expectedToken = trustedProducers.get(source);
  if (expectedToken === undefined) {
    if (requireTrustedProducer) {
      return {
        ok: false,
        code: 'UNKNOWN_PRODUCER',
        reason: `Event producer "${source}" is not a registered producer.`,
      };
    }
    return { ok: true, authenticated: false };
  }
  if (typeof producerToken !== 'string' || !constantTimeEqual(producerToken, expectedToken)) {
    return {
      ok: false,
      code: 'SPOOFED_PRODUCER',
      reason: `Event producer "${source}" failed authentication.`,
    };
  }
  return { ok: true, authenticated: true };
};
