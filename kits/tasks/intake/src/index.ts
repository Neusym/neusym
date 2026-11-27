import {
  EVENT_EXTERNAL_EVENT_RECEIVED,
  EVENT_INTAKE_ACCEPTED,
  EVENT_INTAKE_REJECTED,
  CODE_EVENT_TIMESTAMP_IN_FUTURE,
  INTAKE_CONTRACT,
  INTAKE_EVENTS,
  INTAKE_POINTS,
  INTAKE_PORT,
  POINT_TRIGGER_ADMIT,
  TRIGGER_CONTEXT_SOURCE_PREFIX,
  type ExternalEventDecision,
  type ExternalEventInput,
  type ExternalEventReceivedPayload,
  type IntakeAcceptedPayload,
  type IntakeDecision,
  type IntakePort,
  type IntakeRejectedPayload,
  type TriggerAdmitInput,
  type TriggerInput,
} from '@nsym/contract-intake';
import {
  TASKS_CONTRACT,
  TASKS_PORT,
  isTaskCreateRefusal,
  type CreateTaskInput,
  type TaskRecord,
  type TasksPort,
} from '@nsym/contract-tasks';
import {
  EVENT_WILDCARD,
  StoreError,
  type ContextItem,
  type KitDefinition,
  type KitManifest,
  type RuntimeContext,
  type StoredEvent,
} from '@nsym/sdk';
import kitJson from '../kit.json' with { type: 'json' };
import {
  envelopeOnlyContextItem,
  eventContextItem,
  EVENT_TRIGGER_SOURCE_PREFIX,
  extractTriggerEventTimestampMs,
  extractTriggerGroupKey,
  extractTriggerIntentKey,
  matchesTrigger,
  parseTriggerRules,
  renderTriggerPrompt,
  type TriggerRule,
} from './triggers.js';

export { EVENT_TRIGGER_SOURCE_PREFIX, type TriggerRateLimit, type TriggerRule } from './triggers.js';

export const INTAKE_KIT: KitManifest = kitJson as KitManifest;

/** The span of one admission (accepted, deduplicated or refused). */
const ADMIT_SPAN = 'intake.admit';
const INGEST_SPAN = 'intake.ingest_event';
const TRIGGER_STATE_COLLECTION = 'trigger_state' as const;
const MAX_THROTTLE_CAS_RETRIES = 6;

interface StoredIntakeRecord {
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

interface StoredTriggerState {
  readonly id: string;
  readonly ruleId: string;
  readonly groupKey: string;
  readonly lastFiredAtMs: number;
  readonly windowStartMs: number;
  readonly windowCount: number;
}

/**
 * One record per (source, eventId), under an id derived from that pair. The create-only write of
 * this record is the claim that makes admission happen once: a duplicate delivery, concurrent or
 * after a crash, meets the existing record instead of creating a second task.
 */
function intakeRecordId(source: string, eventId: string): string {
  return JSON.stringify([source, eventId]);
}

function externalEventRecordId(source: string, eventId: string): string {
  return JSON.stringify(['ext', source, eventId]);
}

function triggerStateId(ruleId: string, groupKey: string): string {
  return JSON.stringify([ruleId, groupKey]);
}

/** Compares without stopping at the first difference, so timing does not reveal the token. */
function constantTimeEqual(a: string, b: string): boolean {
  let diff = a.length ^ b.length;
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i++) {
    diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }
  return diff === 0;
}

function isCasConflict(err: unknown): boolean {
  return err instanceof StoreError && err.code === 'CAS_CONFLICT';
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

interface AdmitInternalOptions {
  readonly verifyProducer: boolean;
  /** True ONLY when an internal `envelope_only` trigger rule attaches strictly kernel-stamped scalar metadata. */
  readonly allowCleanEnvelope?: boolean;
}

export const intakeKit: KitDefinition = {
  manifest: INTAKE_KIT,
  contracts: {
    ports: [INTAKE_CONTRACT, TASKS_CONTRACT],
    points: INTAKE_POINTS,
    events: INTAKE_EVENTS,
  },
  create(handles, config) {
    const requireTrustedProducer = config.requireTrustedProducer as boolean;
    /** contract review #9: how far ahead of this receiver a producer's event timestamp may be. */
    const maxEventClockSkewMs = ((config.maxEventClockSkewSeconds as number | undefined) ?? 300) * 1000;
    const rawTrustedContextProducers = config.trustedContextProducers as readonly string[];
    for (const producer of rawTrustedContextProducers) {
      if (producer.startsWith(EVENT_TRIGGER_SOURCE_PREFIX)) {
        throw new Error(
          `intake: trustedContextProducers cannot include reserved event-trigger prefix "${producer}".`
        );
      }
    }
    const trustedContextProducers = new Set(rawTrustedContextProducers);
    const triggerRules = parseTriggerRules(config.triggers);
    const trustedProducers = new Map<string, string>();

    /**
     * Context carried by a trigger is whatever the producer sent. Its `source` is replaced by the
     * producer's identity so the content cannot present itself as `system` or `user`, and it is
     * marked `tainted`, so no label the producer chose (a `kind`, a `tainted: false`) can make it
     * read as trusted. Producers the host lists in `trustedContextProducers` keep what they declare,
     * but only when they authenticated with their registered token: a name alone proves nothing
     * (with `requireTrustedProducer: false`, anyone can send under any unregistered name).
     */
    const stampContextItems = (
      trigger: TriggerInput,
      authenticated: boolean,
      allowCleanEnvelope: boolean
    ): ContextItem[] =>
      (trigger.contextItems ?? []).map((item) =>
        (authenticated && trustedContextProducers.has(trigger.source)) ||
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
    const claimTriggerThrottleSlot = async (
      ctx: RuntimeContext,
      rule: TriggerRule,
      ev: StoredEvent
    ): Promise<boolean> => {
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

    const verifyProducerAuth = (
      source: string,
      producerToken: unknown
    ): { ok: true; authenticated: boolean } | { ok: false; code: string; reason: string } => {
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

    const intakePort: Omit<IntakePort, 'admit' | 'ingestEvent'> & {
      admit(ctx: RuntimeContext, trigger: TriggerInput, opts: AdmitInternalOptions): Promise<IntakeDecision>;
      ingestEvent(ctx: RuntimeContext, event: ExternalEventInput): Promise<ExternalEventDecision>;
    } = {
      registerTrustedProducer(producerId, token) {
        if (!isNonEmptyString(producerId) || !isNonEmptyString(token)) {
          throw new Error('registerTrustedProducer requires a non-empty producerId and token.');
        }
        trustedProducers.set(producerId, token);
      },

      async admit(
        ctx: RuntimeContext,
        trigger: TriggerInput,
        opts: AdmitInternalOptions
      ): Promise<IntakeDecision> {
        const store = handles.storeFor(ctx);
        const tasks = handles.requirePort<TasksPort>(TASKS_PORT);
        /** Set once the producer presented its registered token (never for event triggers). */
        let authenticated = false;

        const reject = async (
          code: string,
          reason: string | undefined,
          status: 'rejected_guard' | 'rejected_stale' = 'rejected_guard'
        ): Promise<IntakeDecision> => {
          const payload: IntakeRejectedPayload = {
            source: trigger?.source,
            eventId: trigger?.eventId,
            intentKey: trigger?.intentKey,
            code,
            reason,
          };
          await store.commit({
            events: [
              {
                type: EVENT_INTAKE_REJECTED,
                source: INTAKE_KIT.id,
                traceId: ctx.traceId,
                payload,
              },
            ],
          });
          return { status, code, reason };
        };

        const taskInput = (taskId?: string): CreateTaskInput => ({
          ...(taskId !== undefined ? { id: taskId } : {}),
          prompt: trigger.prompt,
          contextItems: stampContextItems(trigger, authenticated, opts.allowCleanEnvelope === true),
          goalId: trigger.goalId,
          ...(trigger.workerRole !== undefined ? { workerRole: trigger.workerRole } : {}),
          ...(trigger.agentDefId !== undefined ? { agentDefId: trigger.agentDefId } : {}),
          ...(trigger.procedureInput !== undefined ? { procedureInput: trigger.procedureInput } : {}),
          ...(trigger.outputSchema !== undefined ? { outputSchema: trigger.outputSchema } : {}),
        });

        const createTaskOnce = async (taskId: string): Promise<TaskRecord> => {
          try {
            return await tasks.createTask(ctx, taskInput(taskId));
          } catch (err) {
            if (isCasConflict(err)) {
              const existingTask = await tasks.getTask(ctx, taskId);
              if (existingTask) return existingTask;
            }
            throw err;
          }
        };

        /** Answers a duplicate delivery, creating the task first if an earlier attempt stopped short of it. */
        const deduplicated = async (record: StoredIntakeRecord): Promise<IntakeDecision> => {
          const recTaskId = record.taskId;
          if (recTaskId !== undefined && !(await tasks.getTask(ctx, recTaskId))) {
            try {
              await createTaskOnce(recTaskId);
            } catch (err) {
              // An event claimed before its input was checked: redelivering it fails the same way.
              if (isTaskCreateRefusal(err)) return reject(err.code, err.message);
              throw err;
            }
          }
          return {
            status: 'deduplicated',
            ...(recTaskId !== undefined ? { taskId: recTaskId } : {}),
            code: 'DUPLICATE_EVENT',
            reason: `Duplicate event "${trigger.source}:${trigger.eventId}" already accepted as task "${recTaskId ?? ''}".`,
          };
        };

        // 0. The envelope comes from outside: check its shape before trusting any field
        const contextItemsInvalid =
          trigger?.contextItems !== undefined &&
          (!Array.isArray(trigger.contextItems) ||
            trigger.contextItems.some((item) => item === null || typeof item !== 'object' || Array.isArray(item)));
        if (
          trigger === null ||
          typeof trigger !== 'object' ||
          !isNonEmptyString(trigger.source) ||
          !isNonEmptyString(trigger.eventId) ||
          typeof trigger.prompt !== 'string' ||
          (trigger.eventTimestampMs !== undefined && !Number.isFinite(trigger.eventTimestampMs)) ||
          // contract review #1: a blank goal id would stand in for the task's own budget scope.
          (trigger.goalId !== undefined && (typeof trigger.goalId !== 'string' || trigger.goalId.trim().length === 0)) ||
          contextItemsInvalid
        ) {
          return reject(
            'MALFORMED_TRIGGER',
            'Trigger must carry a non-empty source and eventId, a prompt, a numeric eventTimestampMs if any, a non-blank goalId if any, and contextItems as a list of objects if any.'
          );
        }

        // 1. Producer identity check (unknown or spoofed producer rejected; v5-13). Admissions by this
        //    kit's own trigger rules come from the event log, not a producer, and skip it; an outside
        //    producer can never use their reserved source.
        if (opts.verifyProducer) {
          const auth = verifyProducerAuth(trigger.source, trigger.producerToken);
          if (!auth.ok) return reject(auth.code, auth.reason);
          authenticated = auth.authenticated;
        }

        // 2. Run `trigger.admit` guards (tenancy check, admission rules; v5-13). The producer's token
        //    was checked above and stays here: no guard ever holds it.
        const { producerToken: _checkedToken, ...admitInput } = trigger;
        const guardRes = await handles.runGuards<TriggerAdmitInput>(POINT_TRIGGER_ADMIT, ctx, admitInput);
        if (guardRes.decision !== 'allow') {
          return reject(guardRes.code ?? 'TRIGGER_REJECTED', guardRes.reason);
        }

        const nowMs = ctx.nowMs();
        const eventTs = trigger.eventTimestampMs ?? nowMs;

        // 3. Duplicate delivery check by (source, eventId) (v5-06). An event id is unique for its
        //    source, so a repeat is the same event however late it comes: a producer retrying for days,
        //    or a dead-letter redelivery long after the event, never admits a second task (review #53).
        const recId = intakeRecordId(trigger.source, trigger.eventId);
        const existing = await store.get<StoredIntakeRecord>('intake_records', recId);
        if (existing) {
          return deduplicated(existing.data);
        }

        // contract review #9: a timestamp far ahead of this receiver, once accepted, would mark
        // every later event of its intent stale. Ordinary clock skew is allowed.
        if (trigger.eventTimestampMs !== undefined && trigger.eventTimestampMs > nowMs + maxEventClockSkewMs) {
          return reject(
            CODE_EVENT_TIMESTAMP_IN_FUTURE,
            `Event timestamp ${trigger.eventTimestampMs} is more than ${maxEventClockSkewMs} ms ahead of the receiver.`
          );
        }

        // 4. Stale out-of-order event check for the same intentKey (v5-06). contract review #9: only
        //    against the same producer's events, whose timestamps come from the same clock.
        const intentKey = trigger.intentKey ?? `${trigger.source}:${trigger.eventId}`;
        if (trigger.intentKey) {
          const intentDocs = await store.query<StoredIntakeRecord>('intake_records', {
            index: 'by_intent',
            values: [trigger.intentKey],
          });
          const newest = intentDocs
            .filter((d) => d.data.source === trigger.source && d.data.kind !== 'external_event')
            .reduce((max, d) => (d.data.eventTimestampMs > max ? d.data.eventTimestampMs : max), -Infinity);
          if (eventTs < newest) {
            return reject(
              'STALE_EVENT',
              `Stale event timestamp ${eventTs} < latest accepted ${newest} for intent "${trigger.intentKey}".`,
              'rejected_stale'
            );
          }
        }

        // The task input must be creatable before the event is claimed: a refusal found after the claim
        // would leave an accepted event with no task, failing again on every redelivery.
        try {
          await tasks.checkCreateTask(ctx, taskInput());
        } catch (err) {
          if (isTaskCreateRefusal(err)) return reject(err.code, err.message);
          throw err;
        }

        // 5. Claim the event: a create-only write of its record. Exactly one delivery wins; the task
        //    id is fixed here, before the task exists.
        const taskId = ctx.nextId('task');
        const record: StoredIntakeRecord = {
          id: recId,
          kind: 'task',
          source: trigger.source,
          eventId: trigger.eventId,
          intentKey,
          eventTimestampMs: eventTs,
          acceptedAtMs: nowMs,
          taskId,
        };
        const acceptedPayload: IntakeAcceptedPayload = {
          intakeId: recId,
          taskId,
          source: trigger.source,
          eventId: trigger.eventId,
        };
        try {
          await store.commit({
            writes: [
              {
                kind: 'put',
                collection: 'intake_records',
                id: recId,
                data: record as unknown as Record<string, unknown>,
                expectedVersion: 0,
              },
            ],
            events: [
              {
                type: EVENT_INTAKE_ACCEPTED,
                source: INTAKE_KIT.id,
                traceId: ctx.traceId,
                payload: acceptedPayload,
              },
            ],
          });
        } catch (err) {
          if (!isCasConflict(err)) throw err;
          // Another delivery of the same event claimed it between our read and our write.
          const winner = await store.get<StoredIntakeRecord>('intake_records', recId);
          if (!winner) throw err;
          return deduplicated(winner.data);
        }

        // 6. Create the task under the claimed id. If the process stops here, the next delivery of
        //    the event finds the record and creates the missing task (see `deduplicated`).
        await createTaskOnce(taskId);

        return {
          status: 'accepted',
          taskId,
        };
      },

      async ingestEvent(ctx: RuntimeContext, event: ExternalEventInput): Promise<ExternalEventDecision> {
        const store = handles.storeFor(ctx);

        const reject = async (
          code: string,
          reason: string | undefined,
          status: 'rejected_guard' | 'rejected_stale' = 'rejected_guard'
        ): Promise<ExternalEventDecision> => {
          const payload: IntakeRejectedPayload = {
            source: event?.source,
            eventId: event?.eventId,
            intentKey: event?.intentKey,
            code,
            reason,
          };
          await store.commit({
            events: [
              {
                type: EVENT_INTAKE_REJECTED,
                source: INTAKE_KIT.id,
                traceId: ctx.traceId,
                payload,
              },
            ],
          });
          return { status, code, reason };
        };

        if (
          event === null ||
          typeof event !== 'object' ||
          !isNonEmptyString(event.source) ||
          !isNonEmptyString(event.eventId) ||
          !isNonEmptyString(event.eventType) ||
          !isNonEmptyString(event.declaredTenantId) ||
          (event.eventTimestampMs !== undefined && !Number.isFinite(event.eventTimestampMs))
        ) {
          return reject(
            'MALFORMED_EXTERNAL_EVENT',
            'External event must carry non-empty source, eventId, eventType, declaredTenantId, and a finite eventTimestampMs if any.'
          );
        }

        const auth = verifyProducerAuth(event.source, event.producerToken);
        if (!auth.ok) return reject(auth.code, auth.reason);

        const admitInput: TriggerAdmitInput = {
          source: event.source,
          eventId: event.eventId,
          declaredTenantId: event.declaredTenantId,
          ...(event.intentKey !== undefined ? { intentKey: event.intentKey } : {}),
          ...(event.eventTimestampMs !== undefined ? { eventTimestampMs: event.eventTimestampMs } : {}),
          prompt: `external:${event.eventType}`,
          ...(event.meta !== undefined ? { meta: event.meta } : {}),
        };
        const guardRes = await handles.runGuards<TriggerAdmitInput>(POINT_TRIGGER_ADMIT, ctx, admitInput);
        if (guardRes.decision !== 'allow') {
          return reject(guardRes.code ?? 'TRIGGER_REJECTED', guardRes.reason);
        }

        const nowMs = ctx.nowMs();
        const eventTs = event.eventTimestampMs ?? nowMs;
        const recId = externalEventRecordId(event.source, event.eventId);

        const existing = await store.get<StoredIntakeRecord>('intake_records', recId);
        if (existing) {
          return {
            status: 'deduplicated',
            ...(existing.data.storedEventId !== undefined ? { storedEventId: existing.data.storedEventId } : {}),
            code: 'DUPLICATE_EVENT',
            reason: `Duplicate external event "${event.source}:${event.eventId}" was already ingested.`,
          };
        }

        if (event.eventTimestampMs !== undefined && event.eventTimestampMs > nowMs + maxEventClockSkewMs) {
          return reject(
            CODE_EVENT_TIMESTAMP_IN_FUTURE,
            `Event timestamp ${event.eventTimestampMs} is more than ${maxEventClockSkewMs} ms ahead of the receiver.`
          );
        }

        const intentKey = event.intentKey ?? `${event.source}:${event.eventId}`;
        if (event.intentKey) {
          const intentDocs = await store.query<StoredIntakeRecord>('intake_records', {
            index: 'by_intent',
            values: [event.intentKey],
          });
          const newest = intentDocs
            .filter((d) => d.data.source === event.source && d.data.kind === 'external_event')
            .reduce((max, d) => (d.data.eventTimestampMs > max ? d.data.eventTimestampMs : max), -Infinity);
          if (eventTs < newest) {
            return reject(
              'STALE_EVENT',
              `Stale external event timestamp ${eventTs} < latest accepted ${newest} for intent "${event.intentKey}".`,
              'rejected_stale'
            );
          }
        }

        const trustedContext = auth.authenticated && trustedContextProducers.has(event.source);
        const receivedPayload: ExternalEventReceivedPayload = {
          intakeId: recId,
          source: event.source,
          eventId: event.eventId,
          eventType: event.eventType,
          ...(event.intentKey !== undefined ? { intentKey: event.intentKey } : {}),
          ...(event.eventTimestampMs !== undefined ? { eventTimestampMs: event.eventTimestampMs } : {}),
          ...(event.subjectId !== undefined ? { subjectId: event.subjectId } : {}),
          trustedContext,
          ...(event.payload !== undefined ? { payload: event.payload } : {}),
          ...(event.meta !== undefined ? { meta: event.meta } : {}),
        };
        const record: StoredIntakeRecord = {
          id: recId,
          kind: 'external_event',
          source: event.source,
          eventId: event.eventId,
          intentKey,
          eventTimestampMs: eventTs,
          acceptedAtMs: nowMs,
        };

        try {
          const committed = await store.commit({
            writes: [
              {
                kind: 'put',
                collection: 'intake_records',
                id: recId,
                data: record as unknown as Record<string, unknown>,
                expectedVersion: 0,
              },
            ],
            events: [
              {
                type: EVENT_EXTERNAL_EVENT_RECEIVED,
                source: INTAKE_KIT.id,
                traceId: ctx.traceId,
                payload: receivedPayload,
              },
            ],
          });
          const storedEventId = committed.events[0]?.id;
          return {
            status: 'accepted',
            ...(storedEventId !== undefined ? { storedEventId } : {}),
          };
        } catch (err) {
          if (!isCasConflict(err)) throw err;
          return {
            status: 'deduplicated',
            code: 'DUPLICATE_EVENT',
            reason: `Duplicate external event "${event.source}:${event.eventId}" was already ingested.`,
          };
        }
      },
    };

    /**
     * Every admission runs in its own span, so a refused, stale or duplicate trigger shows in its
     * trace (and its session) like an admitted one, and the task it creates nests under it.
     */
    const spannedAdmit = (
      ctx: RuntimeContext,
      trigger: TriggerInput,
      opts: AdmitInternalOptions
    ): Promise<IntakeDecision> =>
      handles.withSpan(ctx, ADMIT_SPAN, async (span) => {
        const decision = await intakePort.admit(span.ctx, trigger, opts);
        span.setAttributes({
          status: decision.status,
          ...(decision.code !== undefined ? { code: decision.code } : {}),
        });
        if (decision.status === 'rejected_guard' || decision.status === 'rejected_stale') {
          span.setError(decision.code ?? decision.status);
        }
        return decision;
      });

    const spannedIngest = (
      ctx: RuntimeContext,
      event: ExternalEventInput
    ): Promise<ExternalEventDecision> =>
      handles.withSpan(ctx, INGEST_SPAN, async (span) => {
        const decision = await intakePort.ingestEvent(span.ctx, event);
        span.setAttributes({
          status: decision.status,
          ...(decision.code !== undefined ? { code: decision.code } : {}),
        });
        if (decision.status === 'rejected_guard' || decision.status === 'rejected_stale') {
          span.setError(decision.code ?? decision.status);
        }
        return decision;
      });

    const spannedPort: IntakePort = {
      ...intakePort,
      admit: (ctx, trigger) => spannedAdmit(ctx, trigger, { verifyProducer: true }),
      ingestEvent: (ctx, event) => spannedIngest(ctx, event),
    };

    return {
      ports: { [INTAKE_PORT]: spannedPort },
      events: {
        /**
         * Event triggers: each rule matching a committed live event admits one task, with the event id
         * as the delivery id, so a repeated delivery is deduplicated like any producer's. The handler
         * runs in the event's delivery context: the task acts for the event's actor, names the event as
         * its cause, and sits one hop deeper in the chain (the kernel's depth limit ends loops).
         */
        [EVENT_WILDCARD]: async (ev, ctx) => {
          for (const rule of triggerRules) {
            if (!matchesTrigger(rule, ev)) continue;
            const allowedByThrottle = await claimTriggerThrottleSlot(ctx, rule, ev);
            if (!allowedByThrottle) continue;
            const intentKey = extractTriggerIntentKey(rule, ev);
            const eventTimestampMs = extractTriggerEventTimestampMs(rule, ev);
            const envelopeOnly = rule.contextMode === 'envelope_only';
            await spannedAdmit(
              ctx,
              {
                source: `${EVENT_TRIGGER_SOURCE_PREFIX}${rule.id}`,
                eventId: ev.id,
                declaredTenantId: ev.tenantId,
                ...(intentKey !== undefined ? { intentKey } : {}),
                ...(eventTimestampMs !== undefined ? { eventTimestampMs } : {}),
                prompt: renderTriggerPrompt(rule, ev),
                contextItems: [envelopeOnly ? envelopeOnlyContextItem(rule, ev) : eventContextItem(rule, ev)],
                ...(rule.goalId !== undefined ? { goalId: rule.goalId } : {}),
                ...(rule.workerRole !== undefined ? { workerRole: rule.workerRole } : {}),
                ...(rule.agentDefId !== undefined ? { agentDefId: rule.agentDefId } : {}),
                ...(rule.procedureInput !== undefined ? { procedureInput: rule.procedureInput } : {}),
                ...(rule.outputSchema !== undefined ? { outputSchema: rule.outputSchema } : {}),
              },
              { verifyProducer: false, allowCleanEnvelope: envelopeOnly }
            );
          }
        },
      },
    };
  },
};

export function createIntakeKit(): KitDefinition {
  return intakeKit;
}

export default intakeKit;
