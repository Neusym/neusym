import {
  CODE_DEFECT_NOT_DEFINED,
  DEFECT_OWNER_LAYERS,
  DEFECT_SEVERITIES,
  DEFECT_SIGNAL_TIERS,
  EVENT_DEFECT_RECORDED,
  EVENT_DEFECT_TAGGED,
  EVENT_FEEDBACK_RECORDED,
  FEEDBACK_SOURCES,
  RUN_DEFECT_SOURCES,
  type DefectDefinition,
  type DefectRecordedPayload,
  type DefectSignalTier,
  type DefectTaggedPayload,
  type DiagnosticsPort,
  type FeedbackRecord,
  type FeedbackRecordedPayload,
  type ListRunDefectsFilter,
  type PruneFeedbackResult,
  type RegisterDefectDefinitionInput,
  type RunDefectRecord,
  type RunFilter,
  type SessionFilter,
  type TagRunDefectInput,
} from '@neusym/contract-diagnostics';
import { REDACTOR_PORT, type RedactorPort } from '@neusym/contract-redactor';
import { captureAllows, captureOf, narrowestCapture, stableHash, type EventInput, type WriteOp } from '@neusym/sdk';
import { toSession, toSummary } from './classification.js';
import {
  DEFAULT_DEFECT_LIST_LIMIT,
  DEFECT_DEF_KIND,
  DEFECT_DEFINITIONS,
  DIAGNOSTICS_KIT,
  FEEDBACK,
  MAX_CAS_ATTEMPTS,
  MAX_DEFECT_LIST_LIMIT,
  MAX_DEFECT_SUMMARY_CHARS,
  RUN_DEFECT_KEY_KIND,
  RUN_DEFECT_KIND,
  RUN_DEFECTS,
  RUN_KIND,
  RUNS,
  SESSION_KIND,
  SESSIONS,
} from './constants.js';
import {
  isCasConflict,
  resolvePruneCutoff,
  tagKeyId,
  timeOrderedDefectId,
  toDefectDefinition,
  toRunDefectRecord,
} from './helpers.js';
import { report } from './reports.js';
import { allSummaries, recentFirst, resolveRun } from './store.js';
import type {
  DiagnosticsRuntime,
  StoredDefectDefinition,
  StoredRunDefectKey,
  StoredRunDefectRecord,
  StoredSession,
  StoredSummary,
} from './types.js';

export function createDiagnosticsPort(rt: DiagnosticsRuntime): DiagnosticsPort {
  const { handles, maxListedRuns, maxListedSessions } = rt;
  const port: DiagnosticsPort = {
    async getRun(ctx, runId) {
      const doc = await handles.storeFor(ctx).get<StoredSummary>(RUNS, runId);
      return doc ? toSummary(doc.data) : undefined;
    },

    async listRuns(ctx, filter: RunFilter = {}) {
      return (await allSummaries(rt, ctx))
        .filter(
          (s) =>
            (filter.includeShadow === true || s.mode === 'live') &&
            (filter.includeTrials === true || s.evalRunId === undefined) &&
            (filter.status === undefined || s.status === filter.status) &&
            (filter.category === undefined || s.category === filter.category) &&
            (filter.manifestId === undefined || s.manifestId === filter.manifestId) &&
            (filter.feedback === undefined || s.feedback.last === filter.feedback)
        )
        .sort(recentFirst)
        .slice(0, filter.limit ?? maxListedRuns)
        .map(toSummary);
    },

    report(ctx, groupBy, options = {}) {
      return report(rt, ctx, groupBy, options);
    },

    async recordFeedback(ctx, input) {
      const source = input.source ?? 'person';
      if (!FEEDBACK_SOURCES.includes(source)) {
        throw new Error(`Feedback source must be one of ${FEEDBACK_SOURCES.join(', ')}, got "${String(source)}".`);
      }
      const secrets = handles.getPort<RedactorPort>(REDACTOR_PORT);
      const redact = (text: string | undefined): string | undefined =>
        text === undefined ? undefined : secrets ? secrets.redactText(ctx, text) : text;
      // A process that has leased nothing yet knows no secret values: warm the tenant before any
      // text is redacted, or the first feedback after a restart would be stored in the clear.
      if (input.comment !== undefined || input.correction !== undefined || (input.labels?.length ?? 0) > 0) {
        await secrets?.warmTenant(ctx);
      }

      for (let attempt = 1; ; attempt++) {
        const runDoc = await resolveRun(rt, ctx, input);
        if (!runDoc) {
          throw new Error(
            `No recorded run for ${input.runId !== undefined ? `run "${input.runId}"` : `task "${input.taskId ?? ''}"`}.`
          );
        }
        const run = structuredClone(runDoc.data);
        // Feedback text is content: kept only when both the rated run and this context allow it;
        // when capture is `none`, no feedback record may be persisted at all.
        const capture = narrowestCapture(captureOf(ctx), run.capture);
        if (!captureAllows(capture, 'metadata')) {
          throw Object.assign(
            new Error(`Cannot record feedback when capture is "${capture}".`),
            { code: 'CAPTURE_NOT_ALLOWED' }
          );
        }
        const keepText = captureAllows(capture, 'content');
        const comment = keepText ? redact(input.comment) : undefined;
        const correction = keepText ? redact(input.correction) : undefined;
        const withheld = keepText
          ? []
          : (['comment', 'correction'] as const).filter((field) => input[field] !== undefined);
        // review #94: with a dedupeKey the id is fixed per run and key, so a second (or concurrent)
        // recording finds the first instead of adding a duplicate.
        const feedbackId =
          input.dedupeKey !== undefined ? `fb_${stableHash([run.runId, input.dedupeKey])}` : ctx.nextId('fb');
        if (input.dedupeKey !== undefined) {
          const prior = await handles.storeFor(ctx).get<FeedbackRecord>(FEEDBACK, feedbackId);
          if (prior) return prior.data;
        }
        const record: FeedbackRecord = {
          id: feedbackId,
          runId: run.runId,
          ...(run.taskId !== undefined ? { taskId: run.taskId } : {}),
          ...(run.sessionId !== undefined ? { sessionId: run.sessionId } : {}),
          rating: input.rating,
          ...(comment !== undefined ? { comment } : {}),
          ...(correction !== undefined ? { correction } : {}),
          ...(withheld.length > 0 ? { withheld: [...withheld] } : {}),
          labels: [...new Set((input.labels ?? []).map((l) => redact(l) ?? l))],
          source,
          ...(ctx.actorId !== undefined ? { actorId: ctx.actorId } : {}),
          createdAt: ctx.nowIso(),
        };
        run.feedback = {
          up: run.feedback.up + (input.rating === 'up' ? 1 : 0),
          down: run.feedback.down + (input.rating === 'down' ? 1 : 0),
          last: input.rating,
        };
        const payload: FeedbackRecordedPayload = {
          feedbackId: record.id,
          runId: record.runId,
          ...(record.taskId !== undefined ? { taskId: record.taskId } : {}),
          rating: record.rating,
          labels: record.labels,
          hasCorrection: record.correction !== undefined,
          source,
        };
        const writes: WriteOp[] = [
          { kind: 'put', collection: FEEDBACK, id: record.id, data: record as unknown as Record<string, unknown>, expectedVersion: 0 },
          { kind: 'put', collection: RUNS, id: run.runId, data: run as unknown as Record<string, unknown>, expectedVersion: runDoc.version },
        ];
        // A live run's session counts its feedback too, in the same commit.
        if (run.sessionId !== undefined && run.mode === 'live') {
          const sessionDoc = await handles.storeFor(ctx).get<StoredSession>(SESSIONS, run.sessionId);
          if (sessionDoc) {
            const session = structuredClone(sessionDoc.data);
            session.feedback = {
              up: session.feedback.up + (input.rating === 'up' ? 1 : 0),
              down: session.feedback.down + (input.rating === 'down' ? 1 : 0),
            };
            if (record.createdAt > session.lastEventAt) session.lastEventAt = record.createdAt;
            writes.push({
              kind: 'put',
              collection: SESSIONS,
              id: session.sessionId,
              data: session as unknown as Record<string, unknown>,
              expectedVersion: sessionDoc.version,
            });
          }
        }
        const events: EventInput[] = [
          { type: EVENT_FEEDBACK_RECORDED, source: DIAGNOSTICS_KIT.id, traceId: run.traceId, payload },
        ];
        try {
          // Committed from the rated run's context (its run, task and session, at no more than its
          // capture), so the event names that run and a listener keeps no more than the run allowed.
          await handles
            .storeFor({
              ...ctx,
              runId: run.runId,
              ...(run.taskId !== undefined ? { taskId: run.taskId } : {}),
              sessionId: run.sessionId,
              capture,
            })
            .commit({ writes, events });
          return record;
        } catch (err) {
          if (!isCasConflict(err) || attempt >= MAX_CAS_ATTEMPTS) throw err;
        }
      }
    },

    async listFeedback(ctx, runId) {
      const docs = await handles.storeFor(ctx).query<FeedbackRecord>(FEEDBACK, { index: 'by_run', values: [runId] });
      return docs.map((d) => d.data).sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
    },

    async getSession(ctx, sessionId) {
      const doc = await handles.storeFor(ctx).get<StoredSession>(SESSIONS, sessionId);
      return doc ? toSession(doc.data) : undefined;
    },

    async listSessions(ctx, filter: SessionFilter = {}) {
      const docs = await handles.storeFor(ctx).query<StoredSession>(SESSIONS, { index: 'by_kind', values: [SESSION_KIND] });
      return docs
        .map((d) => d.data)
        .sort((a, b) =>
          a.lastEventAt === b.lastEventAt ? (a.sessionId < b.sessionId ? 1 : -1) : a.lastEventAt < b.lastEventAt ? 1 : -1
        )
        .slice(0, filter.limit ?? maxListedSessions)
        .map(toSession);
    },

    async pruneFeedback(ctx, options): Promise<PruneFeedbackResult> {
      const before = resolvePruneCutoff(ctx, options);
      const store = handles.storeFor(ctx);
      const runDocs = await store.query<StoredSummary>(RUNS, { index: 'by_kind', values: [RUN_KIND] });
      let removed = 0;
      let kept = 0;
      for (const runDoc of runDocs) {
        const feedbackDocs = await store.query<FeedbackRecord>(FEEDBACK, { index: 'by_run', values: [runDoc.id] });
        for (const doc of feedbackDocs) {
          if ((doc.data.createdAt ?? '') >= before) {
            kept++;
            continue;
          }
          try {
            await store.commit({
              writes: [{ kind: 'delete', collection: FEEDBACK, id: doc.id, expectedVersion: doc.version }],
            });
            removed++;
          } catch (err) {
            if (!isCasConflict(err)) throw err;
            kept++;
          }
        }
      }
      return { before, removed, kept };
    },

    async registerDefectDefinition(ctx, input: RegisterDefectDefinitionInput): Promise<DefectDefinition> {
      const id = typeof input?.id === 'string' ? input.id.trim() : '';
      if (id.length === 0) {
        throw new Error('Defect definition id must be a non-empty string.');
      }
      const title = typeof input?.title === 'string' ? input.title.trim() : '';
      if (title.length === 0) {
        throw new Error('Defect definition title must be a non-empty string.');
      }
      if (!DEFECT_SEVERITIES.includes(input.severity)) {
        throw new Error(
          `Defect severity must be one of ${DEFECT_SEVERITIES.join(', ')}, got "${String(input.severity)}".`
        );
      }
      if (input.ownerLayer !== undefined && !DEFECT_OWNER_LAYERS.includes(input.ownerLayer)) {
        throw new Error(
          `Defect ownerLayer must be one of ${DEFECT_OWNER_LAYERS.join(', ')}, got "${String(input.ownerLayer)}".`
        );
      }
      const store = handles.storeFor(ctx);
      for (let attempt = 1; ; attempt++) {
        const existing = await store.get<StoredDefectDefinition>(DEFECT_DEFINITIONS, id);
        const stored: StoredDefectDefinition = {
          kind: DEFECT_DEF_KIND,
          id,
          title,
          severity: input.severity,
          ...(input.ownerLayer !== undefined ? { ownerLayer: input.ownerLayer } : {}),
          ...(input.remediationTarget !== undefined ? { remediationTarget: input.remediationTarget } : {}),
          ...(input.description !== undefined ? { description: input.description } : {}),
          createdAt: existing?.data.createdAt ?? ctx.nowIso(),
          ...(existing?.data.createdBy !== undefined
            ? { createdBy: existing.data.createdBy }
            : ctx.actorId !== undefined
              ? { createdBy: ctx.actorId }
              : {}),
        };
        try {
          await store.commit({
            writes: [
              {
                kind: 'put',
                collection: DEFECT_DEFINITIONS,
                id,
                data: stored as unknown as Record<string, unknown>,
                expectedVersion: existing ? existing.version : 0,
              },
            ],
          });
          return toDefectDefinition(stored);
        } catch (err) {
          if (!isCasConflict(err) || attempt >= MAX_CAS_ATTEMPTS) throw err;
        }
      }
    },

    async listDefectDefinitions(ctx): Promise<readonly DefectDefinition[]> {
      const docs = await handles
        .storeFor(ctx)
        .query<StoredDefectDefinition>(DEFECT_DEFINITIONS, { index: 'by_kind', values: [DEFECT_DEF_KIND] });
      return docs
        .map((d) => toDefectDefinition(d.data))
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    },

    async tagRunDefect(ctx, input: TagRunDefectInput): Promise<RunDefectRecord> {
      return tagRunDefectWithOptions(rt, ctx, input, false, input.signalTier ?? 'verified');
    },

    async listRunDefects(ctx, filter: ListRunDefectsFilter = {}): Promise<readonly RunDefectRecord[]> {
      const limit = filter.limit ?? DEFAULT_DEFECT_LIST_LIMIT;
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_DEFECT_LIST_LIMIT) {
        throw new Error(`listRunDefects limit must be an integer between 1 and ${MAX_DEFECT_LIST_LIMIT}.`);
      }
      const store = handles.storeFor(ctx);
      const querySpec =
        filter.runId !== undefined
          ? { index: 'by_run', values: [filter.runId] as const }
          : filter.defectId !== undefined
            ? { index: 'by_defect', values: [filter.defectId] as const }
            : { index: 'by_kind', values: [RUN_DEFECT_KIND] as const };

      const hasSecondaryFilter = filter.runId !== undefined && filter.defectId !== undefined;
      const pageSize = hasSecondaryFilter ? Math.min(Math.max(limit * 2, 50), 256) : limit;
      const out: RunDefectRecord[] = [];
      let cursor = filter.afterId;

      for (;;) {
        const docs = await store.query<StoredRunDefectRecord>(RUN_DEFECTS, {
          index: querySpec.index,
          values: querySpec.values,
          order: 'desc',
          ...(cursor !== undefined ? { afterId: cursor } : {}),
          limit: pageSize,
        });
        if (docs.length === 0) break;
        for (const doc of docs) {
          const rec = toRunDefectRecord(doc.data);
          if (filter.runId !== undefined && rec.runId !== filter.runId) continue;
          if (filter.defectId !== undefined && rec.defectId !== filter.defectId) continue;
          out.push(rec);
          if (out.length >= limit) return out;
        }
        if (docs.length < pageSize) break;
        cursor = docs[docs.length - 1]!.id;
      }
      return out;
    },
  };
  return port;
}

/**
 * Defines `input` only when no definition with its id exists yet. An automatic rule uses it: the
 * rule's severity and owner layer are a default, and an operator who retuned the definition
 * (severity, owner layer, description, remediation target) keeps it, even when the operator's
 * write races the rule's (the rule's write then fails its version check and is dropped).
 */
export async function defineDefectIfAbsent(
  rt: DiagnosticsRuntime,
  ctx: Parameters<NonNullable<DiagnosticsPort['registerDefectDefinition']>>[0],
  input: RegisterDefectDefinitionInput
): Promise<void> {
  const store = rt.handles.storeFor(ctx);
  if (await store.get<StoredDefectDefinition>(DEFECT_DEFINITIONS, input.id)) return;
  const stored: StoredDefectDefinition = {
    kind: DEFECT_DEF_KIND,
    id: input.id,
    title: input.title,
    severity: input.severity,
    ...(input.ownerLayer !== undefined ? { ownerLayer: input.ownerLayer } : {}),
    createdAt: ctx.nowIso(),
    ...(ctx.actorId !== undefined ? { createdBy: ctx.actorId } : {}),
  };
  try {
    await store.commit({
      writes: [
        { kind: 'put', collection: DEFECT_DEFINITIONS, id: input.id, data: stored as unknown as Record<string, unknown>, expectedVersion: 0 },
      ],
    });
  } catch (err) {
    if (!isCasConflict(err)) throw err;
  }
}

export async function tagRunDefectWithOptions(
  rt: DiagnosticsRuntime,
  ctx: Parameters<NonNullable<DiagnosticsPort['tagRunDefect']>>[0],
  input: TagRunDefectInput,
  synthesized: boolean,
  signalTier?: DefectSignalTier
): Promise<RunDefectRecord> {
  const { handles } = rt;
  if (!RUN_DEFECT_SOURCES.includes(input.source)) {
    throw new Error(
      `Run defect source must be one of ${RUN_DEFECT_SOURCES.join(', ')}, got "${String(input.source)}".`
    );
  }
  const effectiveSignalTier: DefectSignalTier = signalTier ?? input.signalTier ?? (synthesized ? 'heuristic' : 'verified');
  if (!DEFECT_SIGNAL_TIERS.includes(effectiveSignalTier)) {
    throw new Error(
      `Run defect signalTier must be one of ${DEFECT_SIGNAL_TIERS.join(', ')}, got "${String(effectiveSignalTier)}".`
    );
  }
  const store = handles.storeFor(ctx);
  const runDoc = await store.get<StoredSummary>(RUNS, input.runId);
  if (!runDoc) {
    throw new Error(`No recorded run for run "${input.runId}".`);
  }
  const defDoc = await store.get<StoredDefectDefinition>(DEFECT_DEFINITIONS, input.defectId);
  if (!defDoc) {
    throw Object.assign(new Error(`Defect definition "${input.defectId}" is not registered.`), {
      code: CODE_DEFECT_NOT_DEFINED,
    });
  }
  const run = runDoc.data;
  const capture = narrowestCapture(captureOf(ctx), run.capture);
  if (!captureAllows(capture, 'metadata')) {
    throw Object.assign(new Error(`Cannot tag run defect when capture is "${capture}".`), {
      code: 'CAPTURE_NOT_ALLOWED',
    });
  }
  const keepText = captureAllows(capture, 'content');

  const keyHash = stableHash([input.runId, input.defectId, input.dedupeKey ?? input.source]);
  const keyId = tagKeyId(keyHash);
  const priorTag = async (): Promise<RunDefectRecord | undefined> => {
    const keyDoc = await store.get<StoredRunDefectRecord | StoredRunDefectKey>(RUN_DEFECTS, keyId);
    if (!keyDoc) return undefined;
    if (keyDoc.data.kind === RUN_DEFECT_KIND) return toRunDefectRecord(keyDoc.data);
    const rec = await store.get<StoredRunDefectRecord>(RUN_DEFECTS, keyDoc.data.recordId);
    return rec ? toRunDefectRecord(rec.data) : undefined;
  };
  const prior = await priorTag();
  if (prior) return prior;

  const secrets = handles.getPort<RedactorPort>(REDACTOR_PORT);
  let summary: string | undefined;
  if (keepText && input.summary !== undefined) {
    await secrets?.warmTenant(ctx);
    const redacted = secrets ? secrets.redactText(ctx, input.summary) : input.summary;
    summary = redacted.slice(0, MAX_DEFECT_SUMMARY_CHARS);
  }

  const recordId = timeOrderedDefectId(ctx.nowMs(), keyHash);
  const key: StoredRunDefectKey = { kind: RUN_DEFECT_KEY_KIND, recordId };
  const stored: StoredRunDefectRecord = {
    kind: RUN_DEFECT_KIND,
    id: recordId,
    runId: run.runId,
    ...(run.taskId !== undefined ? { taskId: run.taskId } : {}),
    defectId: defDoc.data.id,
    source: input.source,
    ...(synthesized ? { synthesized: true } : {}),
    signalTier: effectiveSignalTier,
    ...(summary !== undefined ? { summary } : {}),
    ...(input.evidenceArtifactId !== undefined ? { evidenceArtifactId: input.evidenceArtifactId } : {}),
    ...(run.manifestId !== undefined ? { manifestId: run.manifestId } : {}),
    ...(run.agentDefId !== undefined ? { agentDefId: run.agentDefId } : {}),
    ...(run.releaseId !== undefined ? { releaseId: run.releaseId } : {}),
    createdAt: ctx.nowIso(),
    ...(ctx.actorId !== undefined ? { createdBy: ctx.actorId } : {}),
  };

  const defectTaggedPayload: DefectTaggedPayload = {
    recordId,
    defectId: defDoc.data.id,
    runId: run.runId,
    ...(run.taskId !== undefined ? { taskId: run.taskId } : {}),
    severity: defDoc.data.severity,
    ...(defDoc.data.ownerLayer !== undefined ? { ownerLayer: defDoc.data.ownerLayer } : {}),
    source: input.source,
  };
  const defectRecordedPayload: DefectRecordedPayload = {
    ...defectTaggedPayload,
    ...(synthesized ? { synthesized: true } : {}),
    signalTier: effectiveSignalTier,
  };

  try {
    await store.commit({
      writes: [
        {
          kind: 'put',
          collection: RUN_DEFECTS,
          id: keyId,
          data: key as unknown as Record<string, unknown>,
          expectedVersion: 0,
        },
        {
          kind: 'put',
          collection: RUN_DEFECTS,
          id: recordId,
          data: stored as unknown as Record<string, unknown>,
          expectedVersion: 0,
        },
      ],
      events: [
        {
          type: EVENT_DEFECT_TAGGED,
          source: DIAGNOSTICS_KIT.id,
          traceId: run.traceId,
          payload: defectTaggedPayload,
        },
        {
          type: EVENT_DEFECT_RECORDED,
          source: DIAGNOSTICS_KIT.id,
          traceId: run.traceId,
          payload: defectRecordedPayload,
        },
      ],
    });
    return toRunDefectRecord(stored);
  } catch (err) {
    if (isCasConflict(err)) {
      const raced = await priorTag();
      if (raced) return raced;
    }
    throw err;
  }
}
