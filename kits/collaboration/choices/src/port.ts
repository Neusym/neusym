import {
  CHOICE_SIGNAL_KIND,
  CODE_CHOICE_NOT_FOUND,
  CODE_CHOICE_NOT_PENDING,
  CODE_CHOICE_OPTION_UNKNOWN,
  CODE_CHOICE_ROLE_FORBIDDEN,
  CODE_CHOICE_SELF_ANSWER_FORBIDDEN,
  CODE_INVALID_CHOICE_REQUEST,
  EVENT_CHOICE_ANSWERED,
  EVENT_CHOICE_EXPIRED,
  EVENT_CHOICE_REQUESTED,
  MAX_CHOICE_NOTE_CHARS,
  type AnswerChoiceInput,
  type CancelChoiceInput,
  type ChoiceAnsweredPayload,
  type ChoiceExpiredPayload,
  type ChoiceRecord,
  type ChoiceRequestedPayload,
  type ChoicesPort,
  type ListChoicesFilter,
  type RequestChoiceInput,
} from '@neusym/contract-choices';
import { NOTIFIER_PORT, type NotifierKitPort } from '@neusym/contract-notifier';
import { SCHEDULER_PORT, type SchedulerPort } from '@neusym/contract-scheduler';
import { SCOPES_PORT, type ScopesPort } from '@neusym/contract-scopes';
import { EVENT_SIGNAL_RESOLVED, TASKS_PORT, type SignalResolvedPayload, type TasksPort } from '@neusym/contract-tasks';
import { compareText, StoreError, type RuntimeContext } from '@neusym/sdk';
import { CHOICE_WAIT_TIMER_PREFIX, CHOICES_COLLECTION, CHOICES_KIT } from './constants.js';
import type { ChoicesRuntime } from './types.js';

const CHOICE_STATUSES = ['pending', 'answered', 'expired', 'cancelled'] as const satisfies readonly ChoiceRecord['status'][];
import { codedError, validateRequest } from './validation.js';

type StoreEvent = { type: string; source: string; traceId: string; payload: unknown };

const isCasConflict = (err: unknown): boolean =>
  (err instanceof StoreError && err.code === 'CAS_CONFLICT') || (err as { code?: unknown } | null)?.code === 'CAS_CONFLICT';

const signalEvent = (ctx: RuntimeContext, record: ChoiceRecord, outcome: string, byClock: boolean): StoreEvent => ({
  type: EVENT_SIGNAL_RESOLVED,
  source: CHOICES_KIT.id,
  traceId: ctx.traceId,
  payload: {
    kind: CHOICE_SIGNAL_KIND,
    ref: record.id,
    ...(record.taskId !== undefined ? { taskId: record.taskId } : {}),
    outcome,
    ...(byClock ? { byClock: true } : {}),
  } satisfies SignalResolvedPayload,
});

const answeredEvent = (ctx: RuntimeContext, record: ChoiceRecord): StoreEvent => ({
  type: EVENT_CHOICE_ANSWERED,
  source: CHOICES_KIT.id,
  traceId: ctx.traceId,
  payload: {
    choiceId: record.id,
    optionId: record.chosenOptionId!,
    usedDefault: record.usedDefault === true,
    ...(record.answeredBy !== undefined ? { answeredBy: record.answeredBy } : {}),
    ...(record.taskId !== undefined ? { taskId: record.taskId } : {}),
    ...(record.goalId !== undefined ? { goalId: record.goalId } : {}),
  } satisfies ChoiceAnsweredPayload,
});

/**
 * Moves a pending request to the state `next` gives, with its events, in one commit (the wake signal
 * among them, so the waiting task never wakes to a request that is not settled). Returns the stored
 * record and whether this call settled it; a request no longer pending is returned as it is.
 */
async function settle(
  rt: ChoicesRuntime,
  ctx: RuntimeContext,
  choiceId: string,
  next: (pending: ChoiceRecord) => { readonly record: ChoiceRecord; readonly events: readonly StoreEvent[] } | undefined
): Promise<{ readonly record: ChoiceRecord; readonly settled: boolean }> {
  const store = rt.handles.storeFor(ctx);
  for (let attempt = 0; ; attempt++) {
    const doc = await store.get<ChoiceRecord>(CHOICES_COLLECTION, choiceId);
    if (!doc) throw codedError(CODE_CHOICE_NOT_FOUND, `Choice "${choiceId}" was not found.`);
    if (doc.data.status !== 'pending') return { record: doc.data, settled: false };
    const planned = next(doc.data);
    if (planned === undefined) return { record: doc.data, settled: false };
    try {
      await store.commit({
        writes: [
          {
            kind: 'put',
            collection: CHOICES_COLLECTION,
            id: choiceId,
            data: planned.record as unknown as Record<string, unknown>,
            expectedVersion: doc.version,
          },
        ],
        events: [...planned.events],
      });
      if (planned.record.deadlineAtMs !== undefined) {
        // The wait timer has nothing left to do (best effort: a late timer finds it settled).
        await rt.handles.getPort<SchedulerPort>(SCHEDULER_PORT)?.cancelTimer(ctx, `${CHOICE_WAIT_TIMER_PREFIX}${choiceId}`).catch(() => undefined);
      }
      return { record: planned.record, settled: true };
    } catch (err) {
      if (!isCasConflict(err) || attempt >= 5) throw err;
    }
  }
}

/**
 * Settles a request whose wait has passed: its default is taken (`answered`, `usedDefault`), or it
 * expires. The request's own deadline decides, so no timer can settle it early.
 */
export async function settleIfDue(rt: ChoicesRuntime, ctx: RuntimeContext, choiceId: string): Promise<ChoiceRecord> {
  const now = ctx.nowIso();
  const { record } = await settle(rt, ctx, choiceId, (pending) => {
    if (pending.deadlineAtMs === undefined || ctx.nowMs() < pending.deadlineAtMs) return undefined;
    if (pending.defaultOptionId !== undefined) {
      const answered: ChoiceRecord = {
        ...pending,
        status: 'answered',
        chosenOptionId: pending.defaultOptionId,
        usedDefault: true,
        updatedAt: now,
        settledAt: now,
      };
      return { record: answered, events: [answeredEvent(ctx, answered), signalEvent(ctx, answered, 'answered', true)] };
    }
    const expired: ChoiceRecord = { ...pending, status: 'expired', updatedAt: now, settledAt: now };
    return {
      record: expired,
      events: [
        {
          type: EVENT_CHOICE_EXPIRED,
          source: CHOICES_KIT.id,
          traceId: ctx.traceId,
          payload: {
            choiceId: expired.id,
            ...(expired.taskId !== undefined ? { taskId: expired.taskId } : {}),
            ...(expired.goalId !== undefined ? { goalId: expired.goalId } : {}),
          } satisfies ChoiceExpiredPayload,
        },
        signalEvent(ctx, expired, 'expired', true),
      ],
    };
  });
  return record;
}

/** The roles `actorId` holds for answering: the configured ones, and its active scopes when scopes@1 is bound. */
async function actorRoles(rt: ChoicesRuntime, ctx: RuntimeContext, actorId: string): Promise<Set<string>> {
  const roles = new Set<string>(rt.answererRolesByActor[actorId] ?? []);
  const scopes = rt.handles.getPort<ScopesPort>(SCOPES_PORT);
  if (scopes) {
    for (const s of (await scopes.listActorScopes(ctx, actorId)).filter((sc) => !sc.revoked)) {
      roles.add(s.id);
      if (s.id.startsWith('role:')) roles.add(s.id.slice('role:'.length));
    }
  }
  return roles;
}

export function createChoicesPort(rt: ChoicesRuntime): ChoicesPort {
  const { handles } = rt;
  return {
    async requestChoice(ctx: RuntimeContext, input: RequestChoiceInput): Promise<ChoiceRecord> {
      const valid = validateRequest(input);
      const waitMs = valid.waitMs ?? (rt.defaultWaitMs > 0 ? rt.defaultWaitMs : undefined);
      const allowedRoles = valid.allowedRoles ?? (rt.defaultAllowedRoles.length > 0 ? rt.defaultAllowedRoles : undefined);
      const taskId = input.taskId ?? ctx.taskId;
      const runId = input.runId ?? ctx.runId;
      let goalId = input.goalId;
      if (goalId === undefined && taskId !== undefined) {
        goalId = (await handles.getPort<TasksPort>(TASKS_PORT)?.getTask(ctx, taskId))?.goalId;
      }
      const now = ctx.nowIso();
      const record: ChoiceRecord = {
        id: ctx.nextId('choice'),
        tenantId: ctx.tenantId,
        question: valid.question,
        options: valid.options,
        recommendedOptionId: valid.recommendedOptionId,
        ...(valid.defaultOptionId !== undefined ? { defaultOptionId: valid.defaultOptionId } : {}),
        ...(waitMs !== undefined ? { deadlineAtMs: ctx.nowMs() + waitMs } : {}),
        ...(allowedRoles !== undefined ? { allowedRoles: [...allowedRoles] } : {}),
        status: 'pending',
        authorKind: valid.authorKind,
        ...(ctx.actorId !== undefined ? { requestedBy: ctx.actorId } : {}),
        ...(taskId !== undefined ? { taskId } : {}),
        ...(runId !== undefined ? { runId } : {}),
        ...(goalId !== undefined ? { goalId } : {}),
        ...(input.callId !== undefined ? { callId: input.callId } : {}),
        createdAt: now,
        updatedAt: now,
      };
      await handles.storeFor(ctx).commit({
        writes: [
          { kind: 'put', collection: CHOICES_COLLECTION, id: record.id, data: record as unknown as Record<string, unknown>, expectedVersion: 0 },
        ],
        events: [
          {
            type: EVENT_CHOICE_REQUESTED,
            source: CHOICES_KIT.id,
            traceId: ctx.traceId,
            payload: {
              choiceId: record.id,
              optionCount: record.options.length,
              authorKind: record.authorKind,
              ...(taskId !== undefined ? { taskId } : {}),
              ...(runId !== undefined ? { runId } : {}),
              ...(goalId !== undefined ? { goalId } : {}),
            } satisfies ChoiceRequestedPayload,
          },
        ],
      });
      // Ids only: the question and the options may be an agent's text, read where the answer is given.
      await handles
        .getPort<NotifierKitPort>(NOTIFIER_PORT)
        ?.notify(ctx, {
          tenantId: ctx.tenantId,
          kind: 'choice_requested',
          ref: record.id,
          title: 'A choice awaits an answer',
          summary: `Choice ${record.id} (${record.options.length} options) awaits an answer.`,
          ...(taskId !== undefined ? { taskId } : {}),
          ...(goalId !== undefined ? { goalId } : {}),
          metadata: { choiceId: record.id, optionCount: record.options.length, authorKind: record.authorKind },
        })
        .catch(() => undefined);
      if (record.deadlineAtMs !== undefined) {
        // With a scheduler the wait ends on time; without one, when someone next tries to answer.
        await handles
          .getPort<SchedulerPort>(SCHEDULER_PORT)
          ?.scheduleTimer(ctx, { id: `${CHOICE_WAIT_TIMER_PREFIX}${record.id}`, dueAtMs: record.deadlineAtMs, purpose: 'choice-wait' })
          .catch(() => undefined);
      }
      return record;
    },

    async answerChoice(ctx: RuntimeContext, choiceId: string, input: AnswerChoiceInput): Promise<ChoiceRecord> {
      // A wait that has passed settles first, so a late answer never overrides the default.
      const current = await settleIfDue(rt, ctx, choiceId);
      if (current.status !== 'pending') {
        throw codedError(CODE_CHOICE_NOT_PENDING, `Choice "${choiceId}" is ${current.status}, not pending.`);
      }
      const optionId = typeof input?.optionId === 'string' ? input.optionId.trim() : '';
      if (!current.options.some((o) => o.id === optionId)) {
        throw codedError(CODE_CHOICE_OPTION_UNKNOWN, `Choice "${choiceId}" has no option "${String(input?.optionId)}".`);
      }
      if (input.note !== undefined && (typeof input.note !== 'string' || input.note.length > MAX_CHOICE_NOTE_CHARS)) {
        throw codedError(CODE_INVALID_CHOICE_REQUEST, `An answer's note is a string of at most ${MAX_CHOICE_NOTE_CHARS} characters.`);
      }
      // The answer is the context's own actor's: never one named in the input.
      const actorId = ctx.actorId;
      if (actorId === undefined || (!rt.allowSelfAnswer && actorId === current.requestedBy)) {
        throw codedError(
          CODE_CHOICE_SELF_ANSWER_FORBIDDEN,
          actorId === undefined
            ? `Choice "${choiceId}" takes an answer only from a named actor.`
            : `Actor "${actorId}" asked choice "${choiceId}" and cannot answer it.`
        );
      }
      if (current.allowedRoles !== undefined && current.allowedRoles.length > 0) {
        const roles = await actorRoles(rt, ctx, actorId);
        if (!current.allowedRoles.some((r) => roles.has(r))) {
          throw codedError(
            CODE_CHOICE_ROLE_FORBIDDEN,
            `Actor "${actorId}" holds none of the roles [${current.allowedRoles.join(', ')}] that may answer choice "${choiceId}".`
          );
        }
      }
      const now = ctx.nowIso();
      const note = input.note?.trim();
      const { record, settled } = await settle(rt, ctx, choiceId, (pending) => {
        const answered: ChoiceRecord = {
          ...pending,
          status: 'answered',
          chosenOptionId: optionId,
          answeredBy: actorId,
          usedDefault: false,
          ...(note ? { answerNote: note } : {}),
          updatedAt: now,
          settledAt: now,
        };
        return { record: answered, events: [answeredEvent(ctx, answered), signalEvent(ctx, answered, 'answered', false)] };
      });
      if (!settled) throw codedError(CODE_CHOICE_NOT_PENDING, `Choice "${choiceId}" is ${record.status}, not pending.`);
      return record;
    },

    async getChoice(ctx: RuntimeContext, choiceId: string): Promise<ChoiceRecord | undefined> {
      return (await handles.storeFor(ctx).get<ChoiceRecord>(CHOICES_COLLECTION, choiceId))?.data;
    },

    async listChoices(ctx: RuntimeContext, filter: ListChoicesFilter = {}): Promise<readonly ChoiceRecord[]> {
      const store = handles.storeFor(ctx);
      const byIndex = (index: string, value: string) => store.query<ChoiceRecord>(CHOICES_COLLECTION, { index, values: [value] });
      const docs =
        filter.taskId !== undefined
          ? await byIndex('by_task', filter.taskId)
          : filter.goalId !== undefined
            ? await byIndex('by_goal', filter.goalId)
            : filter.status !== undefined
              ? await byIndex('by_status', filter.status)
              : (await Promise.all(CHOICE_STATUSES.map((status) => byIndex('by_status', status)))).flat();
      return docs
        .map((d) => d.data)
        .filter(
          (c) =>
            (filter.status === undefined || c.status === filter.status) &&
            (filter.taskId === undefined || c.taskId === filter.taskId) &&
            (filter.goalId === undefined || c.goalId === filter.goalId)
        )
        .sort((a, b) => compareText(a.createdAt, b.createdAt) || compareText(a.id, b.id));
    },

    async cancelChoice(ctx: RuntimeContext, choiceId: string, input: CancelChoiceInput = {}): Promise<ChoiceRecord> {
      const now = ctx.nowIso();
      const reason = typeof input.reason === 'string' ? input.reason.trim().slice(0, MAX_CHOICE_NOTE_CHARS) : undefined;
      const { record, settled } = await settle(rt, ctx, choiceId, (pending) => {
        const cancelled: ChoiceRecord = { ...pending, status: 'cancelled', ...(reason ? { cancelReason: reason } : {}), updatedAt: now, settledAt: now };
        return { record: cancelled, events: [signalEvent(ctx, cancelled, 'cancelled', false)] };
      });
      if (!settled) throw codedError(CODE_CHOICE_NOT_PENDING, `Choice "${choiceId}" is ${record.status}, not pending.`);
      return record;
    },
  };
}
