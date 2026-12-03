import { CODE_TRIGGER_COOLDOWN, TRIGGER_CONTEXT_SOURCE_PREFIX, type TriggerInput } from '@neusym/contract-intake';
import { findUntrustedEnvelopeContent, TASK_TRUSTED_ENVELOPE_CONTEXT_KIND } from '@neusym/contract-tasks';
import type { ContextItem, RuntimeContext, StoredEvent, WriteOp } from '@neusym/sdk';
import {
  INTAKE_RATE_BUCKETS_COLLECTION,
  MAX_LOCAL_PRODUCERS,
  MAX_THROTTLE_CAS_RETRIES,
  PRODUCERS_COLLECTION,
  TRIGGER_STATE_COLLECTION,
} from './constants.js';
import {
  constantTimeEqual,
  isCasConflict,
  producerKey,
  producerTokenHash,
  rateBucketId,
  touchBounded,
  triggerStateId,
} from './helpers.js';
import {
  EVENT_TRIGGER_SOURCE_PREFIX,
  extractTriggerDebounceKey,
  extractTriggerGroupKey,
  type TriggerRule,
} from './triggers.js';
import type {
  IntakeRuntime,
  StoredIntakeRateBucket,
  StoredTriggerState,
  StoredTrustedProducer,
  TriggerThrottlePlan,
} from './types.js';

export const stampContextItems = (
  rt: IntakeRuntime,
  trigger: TriggerInput,
  authenticated: boolean,
  allowCleanEnvelope: boolean
): ContextItem[] =>
  (trigger.contextItems ?? []).map((item) =>
    (authenticated && rt.trustedContextProducers.has(trigger.source)) ||
    (allowCleanEnvelope &&
      item.kind === TASK_TRUSTED_ENVELOPE_CONTEXT_KIND &&
      item.tainted === false &&
      findUntrustedEnvelopeContent(item.content).length === 0)
      ? item
      : {
          ...item,
          source: `${TRIGGER_CONTEXT_SOURCE_PREFIX}${trigger.source}`,
          tainted: true,
          meta: { ...item.meta, declaredSource: item.source },
        }
  );

type SlotDenial = { allowed: false; code: string; reason: string };

/**
 * Decides one rate-bucket slot without taking it: allowed with the write that takes it (none when
 * the bucket has no limit), or the refusal. The caller commits the write, so the slot is used only
 * by what that commit records.
 */
const planRateBucketSlot = async (
  rt: IntakeRuntime,
  ctx: RuntimeContext,
  input: {
    readonly scope: string;
    readonly bucketKey: string;
    readonly maxPerWindow?: number;
    readonly windowMs?: number;
    readonly debounceMs?: number;
  }
): Promise<{ allowed: true; write?: WriteOp } | SlotDenial> => {
  const hasRate = input.maxPerWindow !== undefined && input.windowMs !== undefined;
  const hasDebounce = input.debounceMs !== undefined && input.debounceMs > 0;
  if (!hasRate && !hasDebounce) return { allowed: true };

  const id = rateBucketId(input.scope, input.bucketKey);
  const nowMs = ctx.nowMs();
  const existing = await rt.handles.storeFor(ctx).get<StoredIntakeRateBucket>(INTAKE_RATE_BUCKETS_COLLECTION, id);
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
  if (hasRate && prev && nowMs - prev.windowStartMs < input.windowMs!) {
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

  const nextBucket: StoredIntakeRateBucket = {
    id,
    scope: input.scope,
    bucketKey: input.bucketKey,
    lastAcceptedAtMs: nowMs,
    windowStartMs: nextWindowStart,
    windowCount: nextWindowCount,
  };
  return {
    allowed: true,
    write: {
      kind: 'put',
      collection: INTAKE_RATE_BUCKETS_COLLECTION,
      id,
      data: nextBucket as unknown as Record<string, unknown>,
      expectedVersion: existing?.version ?? 0,
    },
  };
};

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
  const store = rt.handles.storeFor(ctx);
  for (let attempt = 0; attempt < MAX_THROTTLE_CAS_RETRIES; attempt++) {
    const slot = await planRateBucketSlot(rt, ctx, input);
    if (!slot.allowed) return slot as { allowed: false; code: 'RATE_LIMITED' | 'DEBOUNCED'; reason: string };
    if (slot.write === undefined) return { allowed: true };
    try {
      await store.commit({ writes: [slot.write] });
      return { allowed: true };
    } catch (err) {
      if (!isCasConflict(err) || attempt + 1 >= MAX_THROTTLE_CAS_RETRIES) throw err;
    }
  }
  return { allowed: false, code: 'RATE_LIMITED', reason: 'Concurrent intake rate bucket contention.' };
};

/**
 * Decides whether a trigger rule may fire for this event under its durable `debounceMs`,
 * `cooldownMs` and `rateLimit` state, without taking the slot: allowed with the writes that record
 * the firing, or the refusal (`DEBOUNCED`, `TRIGGER_COOLDOWN`, `RATE_LIMITED`). Admission commits
 * those writes with the event's claim, so a refused or failed admission never uses up a slot.
 */
export const planTriggerThrottle = async (
  rt: IntakeRuntime,
  ctx: RuntimeContext,
  rule: TriggerRule,
  ev: StoredEvent
): Promise<TriggerThrottlePlan> => {
  const writes: WriteOp[] = [];
  const debounceKey = extractTriggerDebounceKey(rule, ev);
  if (debounceKey !== undefined && rule.debounceMs !== undefined && rule.debounceMs > 0) {
    const debounced = await planRateBucketSlot(rt, ctx, {
      scope: `trigger:${rule.id}:debounce`,
      bucketKey: debounceKey,
      debounceMs: rule.debounceMs,
    });
    if (!debounced.allowed) return debounced;
    if (debounced.write !== undefined) writes.push(debounced.write);
  }

  if (rule.cooldownMs === undefined && rule.rateLimit === undefined) return { allowed: true, writes };
  const groupKey = extractTriggerGroupKey(rule, ev);
  const stateId = triggerStateId(rule.id, groupKey);
  const nowMs = ctx.nowMs();
  const maxPerWindow = rule.rateLimit?.maxPerWindow ?? rule.rateLimit?.maxEvents;
  const existing = await rt.handles.storeFor(ctx).get<StoredTriggerState>(TRIGGER_STATE_COLLECTION, stateId);
  const prev = existing?.data;

  if (prev && rule.cooldownMs !== undefined && rule.cooldownMs > 0 && nowMs - prev.lastFiredAtMs < rule.cooldownMs) {
    return {
      allowed: false,
      code: CODE_TRIGGER_COOLDOWN,
      reason: `Trigger "${rule.id}" (group "${groupKey}") fired ${nowMs - prev.lastFiredAtMs}ms ago, within its ${rule.cooldownMs}ms cooldown.`,
    };
  }

  let nextWindowStart = nowMs;
  let nextWindowCount = 1;
  if (rule.rateLimit !== undefined && maxPerWindow !== undefined && prev && nowMs - prev.windowStartMs < rule.rateLimit.windowMs) {
    if (prev.windowCount >= maxPerWindow) {
      return {
        allowed: false,
        code: 'RATE_LIMITED',
        reason: `Trigger "${rule.id}" (group "${groupKey}") fired ${prev.windowCount}/${maxPerWindow} times in its ${rule.rateLimit.windowMs}ms window.`,
      };
    }
    nextWindowStart = prev.windowStartMs;
    nextWindowCount = prev.windowCount + 1;
  }

  const nextState: StoredTriggerState = {
    id: stateId,
    ruleId: rule.id,
    groupKey,
    lastFiredAtMs: nowMs,
    windowStartMs: nextWindowStart,
    windowCount: nextWindowCount,
  };
  writes.push({
    kind: 'put',
    collection: TRIGGER_STATE_COLLECTION,
    id: stateId,
    data: nextState as unknown as Record<string, unknown>,
    expectedVersion: existing?.version ?? 0,
  });
  return { allowed: true, writes };
};

/**
 * Authenticates a producer in the context's tenant. A producer registered only in other tenants
 * counts as not registered here, so a token issued for one tenant proves nothing in another. The
 * token this process registered for the producer counts, and so does the one registered last by any
 * process sharing the store (`registerTrustedProducer`).
 */
export const verifyProducerAuth = async (
  rt: IntakeRuntime,
  ctx: RuntimeContext,
  source: string,
  producerToken: unknown
): Promise<{ ok: true; authenticated: boolean } | { ok: false; code: string; reason: string }> => {
  const { requireTrustedProducer, trustedProducers } = rt;
  if (source.startsWith(EVENT_TRIGGER_SOURCE_PREFIX)) {
    return {
      ok: false,
      code: 'RESERVED_SOURCE',
      reason: `Source "${source}" is reserved for intake's own event triggers.`,
    };
  }
  const key = producerKey(ctx.tenantId, source);
  const presented = typeof producerToken === 'string' ? producerTokenHash(ctx.tenantId, source, producerToken) : undefined;
  const local = trustedProducers.get(key);
  if (local !== undefined && presented !== undefined && constantTimeEqual(presented, local)) {
    touchBounded(trustedProducers, key, local, MAX_LOCAL_PRODUCERS);
    return { ok: true, authenticated: true };
  }
  const stored = (await rt.handles.storeFor(ctx).get<StoredTrustedProducer>(PRODUCERS_COLLECTION, source))?.data;
  if (local === undefined && (stored === undefined || stored.tokens.length === 0)) {
    if (requireTrustedProducer) {
      return {
        ok: false,
        code: 'UNKNOWN_PRODUCER',
        reason: `Event producer "${source}" is not a registered producer.`,
      };
    }
    return { ok: true, authenticated: false };
  }
  if (stored === undefined || presented === undefined || !stored.tokens.some((t) => constantTimeEqual(presented, t.tokenHash))) {
    return {
      ok: false,
      code: 'SPOOFED_PRODUCER',
      reason: `Event producer "${source}" failed authentication.`,
    };
  }
  return { ok: true, authenticated: true };
};
