import type { FeedbackInput, RunSummary } from '@neusym/contract-diagnostics';
import {
  captureAllows,
  captureOf,
  type RuntimeContext,
  type StoredDoc,
  type StoredEvent,
  type WriteOp,
} from '@neusym/sdk';
import { classifyRun, emptySession, emptySummary, trackSessionId } from './classification.js';
import { DEDUPE_TTL_MS, MAX_CAS_ATTEMPTS, RUN_KIND, RUNS, SESSIONS } from './constants.js';
import { addId, isCasConflict, lowerCapture } from './helpers.js';
import type { DiagnosticsRuntime, EventEffects, StoredSession, StoredSummary } from './types.js';

/**
 * Applies one event to its run's summary and its session's, in one commit. The commit carries the
 * event id as its dedupe key, so an event delivered again (delivery is at-least-once) changes
 * nothing. Work captured at `none` is not summarized; replays count for their run, not their session.
 */
export const apply = async (rt: DiagnosticsRuntime, ctx: RuntimeContext, ev: StoredEvent, effects: EventEffects): Promise<void> => {
  const { handles } = rt;
  if (!captureAllows(captureOf(ctx), 'metadata')) return;
  const runId = effects.run ? effects.runId : undefined;
  const sessionId = effects.session && ev.sessionId !== undefined && (ev.mode ?? 'live') === 'live' ? ev.sessionId : undefined;
  if (runId === undefined && sessionId === undefined) return;
  const store = handles.storeFor(ctx);
  for (let attempt = 1; ; attempt++) {
    const writes: WriteOp[] = [];
    const existing = runId !== undefined ? await store.get<StoredSummary>(RUNS, runId) : undefined;
    if (runId !== undefined && (existing || !effects.existingRunOnly)) {
      const summary = existing ? structuredClone(existing.data) : emptySummary(runId, ev);
      summary.refusals ??= 0;
      summary.refusedBy ??= {};
      if (ev.sessionId !== undefined) summary.sessionId ??= ev.sessionId;
      const capture = lowerCapture(summary.capture, ev);
      if (capture !== undefined) summary.capture = capture;
      effects.run!(summary);
      if (ev.occurredAt > summary.lastEventAt) summary.lastEventAt = ev.occurredAt;
      summary.category = classifyRun(
        summary.status,
        summary.haltCode,
        summary.interrupted,
        summary.lastModelError !== undefined
      );
      writes.push({
        kind: 'put',
        collection: RUNS,
        id: runId,
        data: summary as unknown as Record<string, unknown>,
        expectedVersion: existing?.version ?? 0,
      });
    }
    if (sessionId !== undefined) {
      const existingSession = await store.get<StoredSession>(SESSIONS, sessionId);
      const session = existingSession ? structuredClone(existingSession.data) : emptySession(sessionId, ev);
      session._seenTraceIds ??= [...session.traceIds];
      session._seenTaskIds ??= [...session.taskIds];
      session._seenRunIds ??= [...session.runIds];
      if (trackSessionId(session.traceIds, session._seenTraceIds, ev.traceId)) session.traces++;
      if (ev.actorId !== undefined) addId(session.actorIds, ev.actorId);
      const capture = lowerCapture(session.capture, ev);
      if (capture !== undefined) session.capture = capture;
      effects.session!(session);
      if (ev.occurredAt > session.lastEventAt) session.lastEventAt = ev.occurredAt;
      writes.push({
        kind: 'put',
        collection: SESSIONS,
        id: sessionId,
        data: session as unknown as Record<string, unknown>,
        expectedVersion: existingSession?.version ?? 0,
      });
    }
    try {
      await store.commit({ writes, dedupeKey: { key: `diagnostics:${ev.id}`, ttlMs: DEDUPE_TTL_MS } });
      return;
    } catch (err) {
      if (!isCasConflict(err) || attempt >= MAX_CAS_ATTEMPTS) throw err;
    }
  }
};

export const allSummaries = async (rt: DiagnosticsRuntime, ctx: RuntimeContext): Promise<StoredSummary[]> => {
  const { handles } = rt;
  const docs = await handles.storeFor(ctx).query<StoredSummary>(RUNS, { index: 'by_kind', values: [RUN_KIND] });
  return docs.map((d) => d.data);
};

export const recentFirst = (a: RunSummary, b: RunSummary): number =>
  a.lastEventAt === b.lastEventAt ? (a.runId < b.runId ? 1 : -1) : a.lastEventAt < b.lastEventAt ? 1 : -1;

export const resolveRun = async (
  rt: DiagnosticsRuntime,
  ctx: RuntimeContext,
  input: Pick<FeedbackInput, 'runId' | 'taskId'>
): Promise<StoredDoc<StoredSummary> | undefined> => {
  const { handles } = rt;
  const store = handles.storeFor(ctx);
  if (input.runId !== undefined) return store.get<StoredSummary>(RUNS, input.runId);
  if (input.taskId === undefined) return undefined;
  const runs = await store.query<StoredSummary>(RUNS, { index: 'by_task', values: [input.taskId] });
  return [...runs].sort((a, b) => recentFirst(a.data, b.data))[0];
};
