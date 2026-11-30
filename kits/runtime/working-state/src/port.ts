import {
  CODE_WORKING_STATE_FULL,
  CODE_WORKING_STATE_INVALID,
  WORKING_ATTEMPT_OUTCOMES,
  type SetWorkingStateFrameInput,
  type UpdateWorkingStateInput,
  type WorkingAttempt,
  type WorkingAttemptOutcome,
  type WorkingStatePort,
  type WorkingStateRecord,
} from '@neusym/contract-working-state';
import { compareText, type RuntimeContext } from '@neusym/sdk';
import { COLLECTION, MAX_CAS_ATTEMPTS, VALID_OUTCOMES } from './constants.js';
import { codedError, dedupeNewest, dedupeStrings, isCasConflict, requireScopeId } from './helpers.js';
import { sanitizeList, sanitizeText } from './sanitize.js';
import type { WorkingStateRuntime } from './types.js';

export function createWorkingStatePort(rt: WorkingStateRuntime): WorkingStatePort {
  const { handles, maxEntries } = rt;
  const workingStatePort: WorkingStatePort = {
    async getState(ctx: RuntimeContext, scopeId: string): Promise<WorkingStateRecord | undefined> {
      const cleaned = scopeId.trim();
      if (cleaned.length === 0) return undefined;
      const doc = await handles.storeFor(ctx).get<WorkingStateRecord>(COLLECTION, cleaned);
      return doc?.data;
    },

    async listStates(
      ctx: RuntimeContext,
      filter?: { readonly goalId?: string }
    ): Promise<readonly WorkingStateRecord[]> {
      const store = handles.storeFor(ctx);
      const docs =
        filter?.goalId !== undefined
          ? await store.query<WorkingStateRecord>(COLLECTION, { index: 'by_goal', values: [filter.goalId] })
          : await store.query<WorkingStateRecord>(COLLECTION, { index: 'by_tenant', values: [ctx.tenantId] });
      return docs
        .map((d) => d.data)
        .sort((a, b) => compareText(a.scopeId, b.scopeId));
    },

    async setFrame(ctx: RuntimeContext, input: SetWorkingStateFrameInput): Promise<WorkingStateRecord> {
      const scopeId = requireScopeId(input.scopeId);
      const goalSummary =
        input.goalSummary !== undefined ? sanitizeText(rt, ctx, input.goalSummary, 'goalSummary') : undefined;
      const fence =
        input.fence !== undefined ? dedupeStrings(sanitizeList(rt, ctx, input.fence, 'fence'), maxEntries) : undefined;
      const goalId = typeof input.goalId === 'string' && input.goalId.trim().length > 0 ? input.goalId.trim() : undefined;
      const taskId = typeof input.taskId === 'string' && input.taskId.trim().length > 0 ? input.taskId.trim() : undefined;

      const store = handles.storeFor(ctx);
      for (let attempt = 1; ; attempt++) {
        const existing = await store.get<WorkingStateRecord>(COLLECTION, scopeId);
        const now = ctx.nowIso();
        const prev = existing?.data;
        const next: WorkingStateRecord = {
          scopeId,
          tenantId: ctx.tenantId,
          ...(goalId !== undefined ? { goalId } : prev?.goalId !== undefined ? { goalId: prev.goalId } : {}),
          ...(taskId !== undefined ? { taskId } : prev?.taskId !== undefined ? { taskId: prev.taskId } : {}),
          ...(goalSummary !== undefined
            ? { operatorGoalSummary: goalSummary }
            : prev?.operatorGoalSummary !== undefined
              ? { operatorGoalSummary: prev.operatorGoalSummary }
              : {}),
          ...(fence !== undefined ? { fence } : prev?.fence !== undefined ? { fence: prev.fence } : {}),
          goalSummary:
            prev?.goalSummary !== undefined && prev.goalSummary.length > 0
              ? prev.goalSummary
              : (goalSummary ?? ''),
          known: prev?.known ?? [],
          tried: prev?.tried ?? [],
          next: prev?.next ?? [],
          never: prev?.never ?? [],
          modelWritten: prev?.modelWritten ?? false,
          version: (prev?.version ?? 0) + 1,
          createdAt: prev?.createdAt ?? now,
          updatedAt: now,
        };
        try {
          await store.commit({
            writes: [
              {
                kind: 'put',
                collection: COLLECTION,
                id: scopeId,
                data: next as unknown as Record<string, unknown>,
                expectedVersion: existing?.version ?? 0,
              },
            ],
          });
          return next;
        } catch (err) {
          if (!isCasConflict(err) || attempt >= MAX_CAS_ATTEMPTS) throw err;
        }
      }
    },

    async updateState(ctx: RuntimeContext, input: UpdateWorkingStateInput): Promise<WorkingStateRecord> {
      const scopeId = requireScopeId(input.scopeId);
      const goalId = typeof input.goalId === 'string' && input.goalId.trim().length > 0 ? input.goalId.trim() : undefined;
      const taskId = typeof input.taskId === 'string' && input.taskId.trim().length > 0 ? input.taskId.trim() : undefined;
      const goalSummary =
        input.goalSummary !== undefined ? sanitizeText(rt, ctx, input.goalSummary, 'goalSummary') : undefined;
      const knownReplace = input.known !== undefined ? sanitizeList(rt, ctx, input.known, 'known') : undefined;
      const knownAdd = input.addKnown !== undefined ? sanitizeList(rt, ctx, input.addKnown, 'addKnown') : undefined;
      const nextReplace = input.next !== undefined ? sanitizeList(rt, ctx, input.next, 'next') : undefined;
      const neverAdd = input.appendNever !== undefined ? sanitizeList(rt, ctx, input.appendNever, 'appendNever') : undefined;

      const incomingTried: Array<Omit<WorkingAttempt, 'attempt' | 'recordedAt'>> = [];
      if (input.appendTried !== undefined) {
        if (!Array.isArray(input.appendTried)) {
          throw codedError(CODE_WORKING_STATE_INVALID, 'appendTried must be an array.');
        }
        for (let i = 0; i < input.appendTried.length; i++) {
          const raw = input.appendTried[i] as Record<string, unknown> | null;
          if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
            throw codedError(CODE_WORKING_STATE_INVALID, `appendTried[${i}] must be an object.`);
          }
          const approach = sanitizeText(rt, ctx, raw.approach, `appendTried[${i}].approach`);
          if (approach.length === 0) {
            throw codedError(CODE_WORKING_STATE_INVALID, `appendTried[${i}].approach must be non-empty.`);
          }
          if (typeof raw.outcome !== 'string' || !VALID_OUTCOMES.has(raw.outcome)) {
            throw codedError(
              CODE_WORKING_STATE_INVALID,
              `appendTried[${i}].outcome must be one of ${WORKING_ATTEMPT_OUTCOMES.join(', ')}.`
            );
          }
          const sawHash =
            raw.sawHash !== undefined ? sanitizeText(rt, ctx, raw.sawHash, `appendTried[${i}].sawHash`) : undefined;
          const note = raw.note !== undefined ? sanitizeText(rt, ctx, raw.note, `appendTried[${i}].note`) : undefined;
          const entryTaskId =
            raw.taskId !== undefined ? sanitizeText(rt, ctx, raw.taskId, `appendTried[${i}].taskId`) : undefined;
          incomingTried.push({
            approach,
            outcome: raw.outcome as WorkingAttemptOutcome,
            ...(sawHash !== undefined && sawHash.length > 0 ? { sawHash } : {}),
            ...(note !== undefined && note.length > 0 ? { note } : {}),
            ...(entryTaskId !== undefined && entryTaskId.length > 0 ? { taskId: entryTaskId } : {}),
          });
        }
      }

      // Untrusted unless the caller vouches for the text: only an operator's own edit passes
      // `fromModel: false`. A kit relaying a model's, a tool's or a failed run's words that forgets
      // to say so must not land them in the trusted ledger (and so in the harness system role).
      const fromModel = input.fromModel !== false;
      const touchedContent =
        goalSummary !== undefined ||
        knownReplace !== undefined ||
        (knownAdd !== undefined && knownAdd.length > 0) ||
        nextReplace !== undefined ||
        incomingTried.length > 0 ||
        (neverAdd !== undefined && neverAdd.length > 0);

      const store = handles.storeFor(ctx);
      for (let attempt = 1; ; attempt++) {
        const existing = await store.get<WorkingStateRecord>(COLLECTION, scopeId);
        const now = ctx.nowIso();
        const prev = existing?.data;

        const baseKnown = knownReplace !== undefined ? knownReplace : [...(prev?.known ?? [])];
        // A full list makes room for a new fact by dropping the oldest, as `tried` does.
        const mergedKnown = dedupeNewest([...baseKnown, ...(knownAdd ?? [])], maxEntries);
        // `next` is a queue: the first steps are the ones that matter.
        const mergedNext =
          nextReplace !== undefined ? dedupeStrings(nextReplace, maxEntries) : [...(prev?.next ?? [])];
        // `never` is append-only: a rule is neither dropped to make room nor lost for lack of it.
        // An update whose new rules do not fit is refused whole, so its caller knows.
        const prevNever = prev?.never ?? [];
        const mergedNever = dedupeStrings([...prevNever, ...(neverAdd ?? [])]);
        if (mergedNever.length > prevNever.length && mergedNever.length > maxEntries) {
          throw codedError(
            CODE_WORKING_STATE_FULL,
            `The "never" list of "${scopeId}" holds ${prevNever.length} of at most ${maxEntries} rules; ${mergedNever.length - prevNever.length} new rule(s) do not fit, so nothing was recorded.`
          );
        }

        const prevTried = [...(prev?.tried ?? [])];
        let nextAttemptNo = prevTried.reduce((m, t) => Math.max(m, t.attempt), 0);
        for (const entry of incomingTried) {
          nextAttemptNo++;
          prevTried.push({
            ...entry,
            attempt: nextAttemptNo,
            recordedAt: now,
          });
        }
        const mergedTried = prevTried.length > maxEntries ? prevTried.slice(prevTried.length - maxEntries) : prevTried;

        const next: WorkingStateRecord = {
          scopeId,
          tenantId: ctx.tenantId,
          ...(goalId !== undefined ? { goalId } : prev?.goalId !== undefined ? { goalId: prev.goalId } : {}),
          ...(taskId !== undefined ? { taskId } : prev?.taskId !== undefined ? { taskId: prev.taskId } : {}),
          ...(prev?.operatorGoalSummary !== undefined ? { operatorGoalSummary: prev.operatorGoalSummary } : {}),
          ...(prev?.fence !== undefined ? { fence: prev.fence } : {}),
          goalSummary: goalSummary !== undefined ? goalSummary : (prev?.goalSummary ?? ''),
          known: mergedKnown,
          tried: mergedTried,
          next: mergedNext,
          never: mergedNever,
          modelWritten: (prev?.modelWritten ?? false) || (fromModel && touchedContent),
          version: (prev?.version ?? 0) + 1,
          createdAt: prev?.createdAt ?? now,
          updatedAt: now,
        };

        try {
          await store.commit({
            writes: [
              {
                kind: 'put',
                collection: COLLECTION,
                id: scopeId,
                data: next as unknown as Record<string, unknown>,
                expectedVersion: existing?.version ?? 0,
              },
            ],
          });
          return next;
        } catch (err) {
          if (!isCasConflict(err) || attempt >= MAX_CAS_ATTEMPTS) throw err;
        }
      }
    },
  };
  return workingStatePort;
}
