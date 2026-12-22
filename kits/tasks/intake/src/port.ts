import {
  CODE_EVENT_TIMESTAMP_IN_FUTURE,
  CODE_TENANT_MISMATCH,
  CODE_UNTRUSTED_SCOPE_ID,
  EVENT_EXTERNAL_EVENT_RECEIVED,
  EVENT_INTAKE_ACCEPTED,
  EVENT_INTAKE_REJECTED,
  MAX_LIVE_PRODUCER_TOKENS,
  POINT_TRIGGER_ADMIT,
  type ExternalEventDecision,
  type ExternalEventInput,
  type ExternalEventReceivedPayload,
  type IntakeAcceptedPayload,
  type IntakeDecision,
  type IntakePort,
  type IntakeRejectedPayload,
  type TriggerAdmitInput,
  type TriggerInput,
} from '@neusym/contract-intake';
import {
  isTaskCreateRefusal,
  TASKS_PORT,
  type CreateTaskInput,
  type TaskRecord,
  type TasksPort,
} from '@neusym/contract-tasks';
import { withCasRetry } from '@neusym/lib-kit-helpers';
import type { RuntimeContext } from '@neusym/sdk';
import { claimRateBucketSlot, stampContextItems, verifyProducerAuth } from './auth.js';
import {
  ADMIT_SPAN,
  INGEST_SPAN,
  INTAKE_KIT,
  INTAKE_RECORDS_COLLECTION,
  MAX_CLAIM_CAS_RETRIES,
  MAX_LOCAL_PRODUCERS,
  MAX_REGISTER_CAS_ATTEMPTS,
  PRODUCERS_COLLECTION,
} from './constants.js';
import { intentHeadWrite, readIntentHead } from './intent.js';
import {
  externalEventRecordId,
  intakeRecordId,
  isCasConflict,
  isNonEmptyString,
  producerKey,
  producerTokenHash,
  touchBounded,
} from './helpers.js';
import type {
  AdmitInternalOptions,
  IntakeRuntime,
  InternalIntakePort,
  StoredIntakeRecord,
  StoredTrustedProducer,
} from './types.js';

const tenantMismatchReason = (declared: unknown, tenantId: string): string =>
  `Envelope declared tenant "${typeof declared === 'string' && declared.length > 0 ? declared : '(none)'}", not the tenant "${tenantId}" it was sent to.`;

export function createIntakePort(rt: IntakeRuntime): InternalIntakePort {
  const { handles, maxEventClockSkewMs, trustedContextProducers, trustedProducers } = rt;
  const intakePort: Omit<IntakePort, 'admit' | 'ingestEvent'> & {
    admit(ctx: RuntimeContext, trigger: TriggerInput, opts: AdmitInternalOptions): Promise<IntakeDecision>;
    ingestEvent(ctx: RuntimeContext, event: ExternalEventInput): Promise<ExternalEventDecision>;
  } = {
    async registerTrustedProducer(ctx, producerId, token, options) {
      if (!isNonEmptyString(producerId) || !isNonEmptyString(token)) {
        throw new Error('registerTrustedProducer requires a non-empty producerId and token.');
      }
      const store = handles.storeFor(ctx);
      const tokenHash = producerTokenHash(store.tenantId, producerId, token);
      // The producer's live tokens, this one newest: registered again, a token moves to the end.
      // Past MAX_LIVE_PRODUCER_TOKENS the oldest registration ends (a process's own token still
      // authenticates there, from `trustedProducers`).
      await withCasRetry({ attempts: MAX_REGISTER_CAS_ATTEMPTS, seed: `${ctx.traceId}:${producerId}` }, async () => {
        const existing = await store.get<StoredTrustedProducer>(PRODUCERS_COLLECTION, producerId);
        const kept = options?.replace === true ? [] : (existing?.data.tokens ?? []).filter((t) => t.tokenHash !== tokenHash);
        const tokens = [...kept, { tokenHash, registeredAtMs: ctx.nowMs() }].slice(-MAX_LIVE_PRODUCER_TOKENS);
        const doc: StoredTrustedProducer = { producerId, tokens };
        await store.commit({
          writes: [
            {
              kind: 'put',
              collection: PRODUCERS_COLLECTION,
              id: producerId,
              data: doc as unknown as Record<string, unknown>,
              expectedVersion: existing?.version ?? 0,
            },
          ],
        });
      });
      touchBounded(trustedProducers, producerKey(store.tenantId, producerId), tokenHash, MAX_LOCAL_PRODUCERS);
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
        contextItems: stampContextItems(rt, trigger, authenticated, opts.allowCleanEnvelope === true),
        goalId: trigger.goalId,
        ...(trigger.workerRole !== undefined ? { workerRole: trigger.workerRole } : {}),
        ...(trigger.priority !== undefined ? { priority: trigger.priority } : {}),
        ...(trigger.urgency !== undefined ? { urgency: trigger.urgency } : {}),
        ...(trigger.agentDefId !== undefined ? { agentDefId: trigger.agentDefId } : {}),
        ...(trigger.agentDefName !== undefined ? { agentDefName: trigger.agentDefName } : {}),
        ...(trigger.procedureInput !== undefined ? { procedureInput: trigger.procedureInput } : {}),
        ...(trigger.outputSchema !== undefined ? { outputSchema: trigger.outputSchema } : {}),
        ...(trigger.scopeId !== undefined ? { scopeId: trigger.scopeId } : {}),
        ...(trigger.acceptanceCriteria !== undefined ? { acceptanceCriteria: trigger.acceptanceCriteria } : {}),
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
        (trigger.scopeId !== undefined && (typeof trigger.scopeId !== 'string' || trigger.scopeId.trim().length === 0)) ||
        contextItemsInvalid
      ) {
        return reject(
          'MALFORMED_TRIGGER',
          'Trigger must carry a non-empty source and eventId, a prompt, a numeric eventTimestampMs if any, a non-blank goalId and scopeId if any, and contextItems as a list of objects if any.'
        );
      }

      // The envelope must declare the tenant it is admitted into, with or without a tenancy guard.
      if (trigger.declaredTenantId !== ctx.tenantId) {
        return reject(CODE_TENANT_MISMATCH, tenantMismatchReason(trigger.declaredTenantId, ctx.tenantId));
      }

      // 1. Producer identity check (unknown or spoofed producer rejected; v5-13). Admissions by this
      //    kit's own trigger rules come from the event log, not a producer, and skip it; an outside
      //    producer can never use their reserved source.
      if (opts.verifyProducer) {
        const auth = await verifyProducerAuth(rt, ctx, trigger.source, trigger.producerToken);
        if (!auth.ok) return reject(auth.code, auth.reason);
        authenticated = auth.authenticated;
      }
      // Choosing the budget a task is charged to is privileged: only a producer that proved it is
      // the one the host registered may, never an unauthenticated one nor a trigger rule.
      if (trigger.scopeId !== undefined && !authenticated) {
        return reject(
          CODE_UNTRUSTED_SCOPE_ID,
          `Trigger from "${trigger.source}" names a budget scope, which only an authenticated producer may.`
        );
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

      if (opts.verifyProducer && rt.producerRateLimit !== undefined) {
        const bucketKey = trigger.debounceKey ?? trigger.intentKey ?? trigger.source;
        const slot = await claimRateBucketSlot(rt, ctx, {
          scope: `producer:${trigger.source}`,
          bucketKey,
          maxPerWindow: rt.producerRateLimit.maxPerWindow,
          windowMs: rt.producerRateLimit.windowMs,
          ...(rt.producerRateLimit.debounceMs !== undefined ? { debounceMs: rt.producerRateLimit.debounceMs } : {}),
        });
        if (!slot.allowed) {
          return reject(slot.code, slot.reason);
        }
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
      //    The intent's head document holds its newest accepted timestamp, so the check reads one
      //    document however many events the intent has had; the claim moves the head.
      const intentKey = trigger.intentKey ?? `${trigger.source}:${trigger.eventId}`;
      const readHead = () =>
        trigger.intentKey !== undefined && trigger.intentKey.length > 0
          ? readIntentHead(rt, ctx, 'task', trigger.source, trigger.intentKey)
          : Promise.resolve(undefined);
      const rejectStale = (newest: number) =>
        reject(
          'STALE_EVENT',
          `Stale event timestamp ${eventTs} < latest accepted ${newest} for intent "${trigger.intentKey}".`,
          'rejected_stale'
        );
      let head = await readHead();
      if (head !== undefined && eventTs < head.newestMs) return rejectStale(head.newestMs);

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
      // A trigger rule's throttle is decided now, after every check that could refuse the event, and
      // its slot is taken in the same commit as the claim: a refused or failed admission uses none.
      for (let attempt = 0; ; attempt++) {
        if (attempt > 0 && head !== undefined) {
          head = await readHead();
          if (head !== undefined && eventTs < head.newestMs) return rejectStale(head.newestMs);
        }
        const throttle = opts.throttle !== undefined ? await opts.throttle() : undefined;
        if (throttle !== undefined && !throttle.allowed) return reject(throttle.code, throttle.reason);
        try {
          await store.commit({
            writes: [
              {
                kind: 'put',
                collection: INTAKE_RECORDS_COLLECTION,
                id: recId,
                data: record as unknown as Record<string, unknown>,
                expectedVersion: 0,
              },
              ...(head !== undefined
                ? [intentHeadWrite(ctx, head, 'task', trigger.source, trigger.intentKey!, eventTs)]
                : []),
              ...(throttle?.writes ?? []),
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
          break;
        } catch (err) {
          if (!isCasConflict(err)) throw err;
          // Another delivery of the same event claimed it between our read and our write.
          const winner = await store.get<StoredIntakeRecord>('intake_records', recId);
          if (winner) return deduplicated(winner.data);
          // Otherwise the intent's head or the rule's throttle state moved (another event of the
          // intent, or another match of the rule, was admitted): decide again.
          if ((throttle === undefined && head === undefined) || attempt + 1 >= MAX_CLAIM_CAS_RETRIES) throw err;
        }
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

      if (event.declaredTenantId !== ctx.tenantId) {
        return reject(CODE_TENANT_MISMATCH, tenantMismatchReason(event.declaredTenantId, ctx.tenantId));
      }

      const auth = await verifyProducerAuth(rt, ctx, event.source, event.producerToken);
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

      if (rt.producerRateLimit !== undefined) {
        const bucketKey = event.intentKey ?? event.subjectId ?? event.source;
        const slot = await claimRateBucketSlot(rt, ctx, {
          scope: `producer:${event.source}`,
          bucketKey,
          maxPerWindow: rt.producerRateLimit.maxPerWindow,
          windowMs: rt.producerRateLimit.windowMs,
          ...(rt.producerRateLimit.debounceMs !== undefined ? { debounceMs: rt.producerRateLimit.debounceMs } : {}),
        });
        if (!slot.allowed) {
          return reject(slot.code, slot.reason);
        }
      }

      if (event.eventTimestampMs !== undefined && event.eventTimestampMs > nowMs + maxEventClockSkewMs) {
        return reject(
          CODE_EVENT_TIMESTAMP_IN_FUTURE,
          `Event timestamp ${event.eventTimestampMs} is more than ${maxEventClockSkewMs} ms ahead of the receiver.`
        );
      }

      const intentKey = event.intentKey ?? `${event.source}:${event.eventId}`;
      const readHead = () =>
        event.intentKey !== undefined && event.intentKey.length > 0
          ? readIntentHead(rt, ctx, 'external_event', event.source, event.intentKey)
          : Promise.resolve(undefined);
      const rejectStale = (newest: number) =>
        reject(
          'STALE_EVENT',
          `Stale external event timestamp ${eventTs} < latest accepted ${newest} for intent "${event.intentKey}".`,
          'rejected_stale'
        );
      let head = await readHead();
      if (head !== undefined && eventTs < head.newestMs) return rejectStale(head.newestMs);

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

      for (let attempt = 0; ; attempt++) {
        if (attempt > 0 && head !== undefined) {
          head = await readHead();
          if (head !== undefined && eventTs < head.newestMs) return rejectStale(head.newestMs);
        }
        try {
          const committed = await store.commit({
            writes: [
              {
                kind: 'put',
                collection: INTAKE_RECORDS_COLLECTION,
                id: recId,
                data: record as unknown as Record<string, unknown>,
                expectedVersion: 0,
              },
              ...(head !== undefined
                ? [intentHeadWrite(ctx, head, 'external_event', event.source, event.intentKey!, eventTs)]
                : []),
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
          const winner = await store.get<StoredIntakeRecord>(INTAKE_RECORDS_COLLECTION, recId);
          if (winner || head === undefined) {
            return {
              status: 'deduplicated',
              ...(winner?.data.storedEventId !== undefined ? { storedEventId: winner.data.storedEventId } : {}),
              code: 'DUPLICATE_EVENT',
              reason: `Duplicate external event "${event.source}:${event.eventId}" was already ingested.`,
            };
          }
          // The intent's head moved (another event of the intent was ingested): check it again.
          if (attempt + 1 >= MAX_CLAIM_CAS_RETRIES) throw err;
        }
      }
    },
  };
  return intakePort;
}

/**
 * Every admission runs in its own span, so a refused, stale or duplicate trigger shows in its
 * trace (and its session) like an admitted one, and the task it creates nests under it.
 */
export const spannedAdmit = (
  rt: IntakeRuntime,
  intakePort: InternalIntakePort,
  ctx: RuntimeContext,
  trigger: TriggerInput,
  opts: AdmitInternalOptions
): Promise<IntakeDecision> =>
  rt.handles.withSpan(ctx, ADMIT_SPAN, async (span) => {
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

export const spannedIngest = (
  rt: IntakeRuntime,
  intakePort: InternalIntakePort,
  ctx: RuntimeContext,
  event: ExternalEventInput
): Promise<ExternalEventDecision> =>
  rt.handles.withSpan(ctx, INGEST_SPAN, async (span) => {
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

export function createSpannedIntakePort(rt: IntakeRuntime, intakePort: InternalIntakePort): IntakePort {
  const spannedPort: IntakePort = {
    ...intakePort,
    admit: (ctx, trigger) => spannedAdmit(rt, intakePort, ctx, trigger, { verifyProducer: true }),
    ingestEvent: (ctx, event) => spannedIngest(rt, intakePort, ctx, event),
  };
  return spannedPort;
}
