import { TRIGGER_CONTEXT_SOURCE_PREFIX, type TriggerInput } from '@nsym/contract-intake';
import type { ContextItem, RuntimeContext, StoredEvent } from '@nsym/sdk';
import {
  INTAKE_RATE_BUCKETS_COLLECTION,
  MAX_THROTTLE_CAS_RETRIES,
  TRIGGER_STATE_COLLECTION,
} from './constants.js';
import { constantTimeEqual, isCasConflict, rateBucketId, triggerStateId } from './helpers.js';
import {
  EVENT_TRIGGER_SOURCE_PREFIX,
  extractTriggerDebounceKey,
  extractTriggerGroupKey,
  type TriggerRule,
} from './triggers.js';
import type { IntakeRuntime, StoredIntakeRateBucket, StoredTriggerState } from './types.js';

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

export const claimRateBucketSlot = async (
  rt: IntakeRuntime,
  ctx: RuntimeContext,
  input: {
    readonly scope: string;
    readonly bucketKey: string;
    readonly maxPerWindow?: number;
    readonly windowMs?: number;
    readonly debounceMs?: number;
  }
): Promise<{ allowed: true } | { allowed: false; code: 'RATE_LIMITED' | 'DEBOUNCED'; reason: string }> => {
  const { handles } = rt;
  const hasRate = input.maxPerWindow !== undefined && input.windowMs !== undefined;
  const hasDebounce = input.debounceMs !== undefined && input.debounceMs > 0;
  if (!hasRate && !hasDebounce) return { allowed: true };

  const store = handles.storeFor(ctx);
  const id = rateBucketId(input.scope, input.bucketKey);
  const nowMs = ctx.nowMs();

  for (let attempt = 0; attempt < MAX_THROTTLE_CAS_RETRIES; attempt++) {
    const existing = await store.get<StoredIntakeRateBucket>(INTAKE_RATE_BUCKETS_COLLECTION, id);
    const prev = existing?.data;

    if (prev && hasDebounce && nowMs - prev.lastAcceptedAtMs < input.debounceMs!) {
      return {
        allowed: false,
        code: 'DEBOUNCED',
        reason: `Debounced "${input.scope}:${input.bucketKey}" (${nowMs - prev.lastAcceptedAtMs}ms < ${input.debounceMs!}ms).`,
      };
    }

    let nextWindowStart = nowMs;
    let nextWindowCount = 1;
    if (hasRate) {
      if (prev && nowMs - prev.windowStartMs < input.windowMs!) {
        if (prev.windowCount >= input.maxPerWindow!) {
          return {
            allowed: false,
            code: 'RATE_LIMITED',
            reason: `Rate limit exceeded for "${input.scope}:${input.bucketKey}" (${prev.windowCount}/${input.maxPerWindow!} per ${input.windowMs!}ms).`,
          };
        }
        nextWindowStart = prev.windowStartMs;
        nextWindowCount = prev.windowCount + 1;
      }
    }

    const nextBucket: StoredIntakeRateBucket = {
      id,
      scope: input.scope,
      bucketKey: input.bucketKey,
      lastAcceptedAtMs: nowMs,
      windowStartMs: nextWindowStart,
      windowCount: nextWindowCount,
    };
    try {
      await store.commit({
        writes: [
          {
            kind: 'put',
            collection: INTAKE_RATE_BUCKETS_COLLECTION,
            id,
            data: nextBucket as unknown as Record<string, unknown>,
            expectedVersion: existing?.version ?? 0,
          },
        ],
      });
      return { allowed: true };
    } catch (err) {
      if (!isCasConflict(err) || attempt + 1 >= MAX_THROTTLE_CAS_RETRIES) throw err;
    }
  }
  return { allowed: false, code: 'RATE_LIMITED', reason: 'Concurrent intake rate bucket contention.' };
};

/**
 * Checks and updates durable per-rule `cooldownMs`, `debounceMs` and `rateLimit` state.
 */
export const claimTriggerThrottleSlot = async (
  rt: IntakeRuntime,
  ctx: RuntimeContext,
  rule: TriggerRule,
  ev: StoredEvent
): Promise<boolean> => {
  const { handles } = rt;
  const debounceKey = extractTriggerDebounceKey(rule, ev);
  if (debounceKey !== undefined && rule.debounceMs !== undefined && rule.debounceMs > 0) {
    const debounced = await claimRateBucketSlot(rt, ctx, {
      scope: `trigger:${rule.id}:debounce`,
      bucketKey: debounceKey,
      debounceMs: rule.debounceMs,
    });
    if (!debounced.allowed) return false;
  }

  if (rule.cooldownMs === undefined && rule.rateLimit === undefined) return true;
  const store = handles.storeFor(ctx);
  const groupKey = extractTriggerGroupKey(rule, ev);
  const stateId = triggerStateId(rule.id, groupKey);
  const nowMs = ctx.nowMs();
  const maxPerWindow = rule.rateLimit?.maxPerWindow ?? rule.rateLimit?.maxEvents;

  for (let attempt = 0; attempt < MAX_THROTTLE_CAS_RETRIES; attempt++) {
    const existing = await store.get<StoredTriggerState>(TRIGGER_STATE_COLLECTION, stateId);
    const prev = existing?.data;

    if (prev && rule.cooldownMs !== undefined && rule.cooldownMs > 0) {
      if (nowMs - prev.lastFiredAtMs < rule.cooldownMs) return false;
    }

    let nextWindowStart = nowMs;
    let nextWindowCount = 1;
    if (rule.rateLimit !== undefined && maxPerWindow !== undefined) {
      if (prev && nowMs - prev.windowStartMs < rule.rateLimit.windowMs) {
        if (prev.windowCount >= maxPerWindow) return false;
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

/**
 * Authenticates a producer in the context's tenant. A producer registered only for other tenants
 * counts as not registered here, so a token issued for one tenant proves nothing in another.
 */
export const verifyProducerAuth = (
  rt: IntakeRuntime,
  ctx: RuntimeContext,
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
  const entry = trustedProducers.get(source);
  const expectedToken =
    entry !== undefined && (entry.tenantIds === undefined || entry.tenantIds.has(ctx.tenantId)) ? entry.token : undefined;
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
