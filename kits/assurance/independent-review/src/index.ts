import { ARTIFACTS_CONTRACT, ARTIFACTS_PORT, type ArtifactsPort } from '@nsym/contract-artifacts';
import { CONVERGENCE_CONTRACT, CONVERGENCE_PORT, type ConvergencePort } from '@nsym/contract-convergence';
import { DELEGATION_CONTRACT, DELEGATION_PORT, type DelegationPort } from '@nsym/contract-delegation';
import { DIAGNOSTICS_CONTRACT } from '@nsym/contract-diagnostics';
import { GOALS_CONTRACT, GOALS_PORT, type GoalsPort } from '@nsym/contract-goals';
import { NOTIFIER_CONTRACT, NOTIFIER_PORT, type NotifierKitPort } from '@nsym/contract-notifier';
import {
  CODE_INDEPENDENT_REVIEW_DISAGREED,
  CODE_INDEPENDENT_REVIEW_REJECTED,
  CODE_INDEPENDENT_REVIEW_REQUIRED,
  CODE_REVIEW_ALREADY_SETTLED,
  CODE_REVIEW_NOT_FOUND,
  computeReviewBindingHash,
  EVENT_REVIEW_COMPLETED,
  EVENT_REVIEW_DISAGREED,
  REVIEW_CONTRACT,
  REVIEW_EVENTS,
  REVIEW_PORT,
  REVIEW_REQUEST_TOOL,
  REVIEW_SIGNAL_KIND,
  REVIEW_VERDICT_OUTPUT_SCHEMA,
  type RequestReviewInput,
  type ResolveReviewDisagreementInput,
  type ReviewArtifactDigest,
  type ReviewCompletedPayload,
  type ReviewDisagreedPayload,
  type ReviewerVerdictRecord,
  type ReviewPort,
  type ReviewRequestRecord,
  type ReviewStatus,
  type ReviewSubjectKind,
  type ReviewVerdictOutput,
} from '@nsym/contract-review';
import {
  EVENT_SIGNAL_RESOLVED,
  EVENT_TASK_CHANGED,
  isTerminalTaskStatus,
  TASKS_CONTRACT,
  TASKS_EVENTS,
  TASKS_POINTS,
  TASKS_PORT,
  type SignalResolvedPayload,
  type TaskChangedPayload,
  type TaskCompleteInput,
  type TasksPort,
} from '@nsym/contract-tasks';
import {
  TOOLS_CONTRACT,
  TOOLS_POINTS,
  TOOLS_PORT,
  type ActionAuthorizeInput,
  type ToolsPort,
} from '@nsym/contract-tools';
import {
  compareText,
  sha256Hex,
  stableJson,
  StoreError,
  validateJsonValue,
  type ContextItem,
  type KitDefinition,
  type KitManifest,
  type RuntimeContext,
} from '@nsym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const INDEPENDENT_REVIEW_KIT: KitManifest = kitJson as KitManifest;

const COLLECTION = 'review_requests' as const;
const REVIEW_GOAL_ID = '__independent_review__' as const;
const MAX_CAS_ATTEMPTS = 6;
const VALID_SUBJECT_KINDS: ReadonlySet<string> = new Set(['task', 'action', 'artifact']);

function codedError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

function isCasConflict(err: unknown): boolean {
  return err instanceof StoreError && err.code === 'CAS_CONFLICT';
}

function extractActionArtifactIds(args: Readonly<Record<string, unknown>> | undefined): string[] {
  if (!args) return [];
  const ids: string[] = [];
  if (typeof args.archiveArtifactId === 'string' && args.archiveArtifactId.trim().length > 0) {
    ids.push(args.archiveArtifactId.trim());
  }
  if (Array.isArray(args.archiveArtifactIds)) {
    for (const item of args.archiveArtifactIds) {
      if (typeof item === 'string' && item.trim().length > 0) ids.push(item.trim());
    }
  }
  if (Array.isArray(args.artifactIds)) {
    for (const item of args.artifactIds) {
      if (typeof item === 'string' && item.trim().length > 0) ids.push(item.trim());
    }
  }
  return [...new Set(ids)].sort(compareText);
}

export const independentReviewKit: KitDefinition = {
  manifest: INDEPENDENT_REVIEW_KIT,
  contracts: {
    ports: [
      REVIEW_CONTRACT,
      TASKS_CONTRACT,
      ARTIFACTS_CONTRACT,
      DELEGATION_CONTRACT,
      NOTIFIER_CONTRACT,
      TOOLS_CONTRACT,
      DIAGNOSTICS_CONTRACT,
      CONVERGENCE_CONTRACT,
      GOALS_CONTRACT,
    ],
    points: [...TASKS_POINTS, ...TOOLS_POINTS],
    events: [...REVIEW_EVENTS, ...TASKS_EVENTS],
  },
  create(handles, config) {
    const defaultReviewerCount = Math.min(5, Math.max(1, (config.defaultReviewerCount as number | undefined) ?? 2));
    const reviewerRole =
      typeof config.reviewerRole === 'string' && config.reviewerRole.trim().length > 0
        ? config.reviewerRole.trim()
        : undefined;
    const reviewerAgentDefIds = Array.isArray(config.reviewerAgentDefIds)
      ? (config.reviewerAgentDefIds as readonly string[]).map((s) => s.trim()).filter(Boolean)
      : [];
    const defaultArbiterId =
      typeof config.defaultArbiterId === 'string' && config.defaultArbiterId.trim().length > 0
        ? config.defaultArbiterId.trim()
        : undefined;
    const enforceOnTaskComplete = config.enforceOnTaskComplete === true;
    const requireReviewForTools = new Set<string>(
      (config.requireReviewForTools as readonly string[] | undefined) ?? []
    );

    const ensureReviewGoal = async (ctx: RuntimeContext): Promise<string | undefined> => {
      const goals = handles.getPort<GoalsPort>(GOALS_PORT);
      if (!goals) return undefined;
      const existing = await goals.getGoal(ctx, REVIEW_GOAL_ID);
      if (existing) return existing.id;
      try {
        const created = await goals.createGoal(ctx, {
          id: REVIEW_GOAL_ID,
          title: 'Independent review verdicts',
          kind: 'continuous',
          requireEvidence: false,
        });
        return created.id;
      } catch {
        const retry = await goals.getGoal(ctx, REVIEW_GOAL_ID);
        return retry?.id;
      }
    };

    const loadArtifactDigests = async (
      ctx: RuntimeContext,
      artifactIds: readonly string[],
      requirePresent: boolean
    ): Promise<ReviewArtifactDigest[]> => {
      const artifacts = handles.requirePort<ArtifactsPort>(ARTIFACTS_PORT);
      const unique = [...new Set(artifactIds.map((id) => id.trim()).filter(Boolean))].sort(compareText);
      const out: ReviewArtifactDigest[] = [];
      for (const id of unique) {
        const art = await artifacts.getArtifact(ctx, id);
        if (!art) {
          if (requirePresent) {
            throw codedError('ARTIFACT_NOT_FOUND', `Review target artifact "${id}" was not found.`);
          }
          continue;
        }
        out.push({ artifactId: art.id, sha256: art.sha256 });
      }
      return out;
    };

    const pickLatestForBinding = (records: readonly ReviewRequestRecord[]): ReviewRequestRecord | undefined => {
      if (records.length === 0) return undefined;
      return [...records].sort(
        (a, b) => compareText(b.updatedAt, a.updatedAt) || compareText(b.createdAt, a.createdAt) || compareText(b.id, a.id)
      )[0];
    };

    const reviewPort: ReviewPort = {
      async requestReview(ctx: RuntimeContext, input: RequestReviewInput): Promise<ReviewRequestRecord> {
        if (!VALID_SUBJECT_KINDS.has(input.subjectKind)) {
          throw codedError('INVALID_REVIEW_REQUEST', `Invalid subjectKind "${String(input.subjectKind)}".`);
        }
        const subjectId = typeof input.subjectId === 'string' ? input.subjectId.trim() : '';
        if (subjectId.length === 0) {
          throw codedError('INVALID_REVIEW_REQUEST', 'Review subjectId must be a non-empty string.');
        }
        const reviewerCount =
          input.reviewerCount !== undefined
            ? Math.min(5, Math.max(1, Math.floor(input.reviewerCount)))
            : defaultReviewerCount;

        const artifacts = handles.requirePort<ArtifactsPort>(ARTIFACTS_PORT);
        const tasks = handles.requirePort<TasksPort>(TASKS_PORT);

        const artifactDigests = await loadArtifactDigests(ctx, input.artifactIds ?? [], true);
        // Evidence artifacts passed to independent reviewers MUST be platform-vouched (`trusted: true`).
        const trustedEvidenceIds: string[] = [];
        const evidenceDigests: ReviewArtifactDigest[] = [];
        for (const evId of [...new Set((input.evidenceArtifactIds ?? []).map((x) => x.trim()).filter(Boolean))]) {
          const evArt = await artifacts.getArtifact(ctx, evId);
          if (evArt && evArt.trusted === true) {
            trustedEvidenceIds.push(evArt.id);
            evidenceDigests.push({ artifactId: evArt.id, sha256: evArt.sha256 });
          }
        }

        const argsHash =
          input.argsHash !== undefined
            ? input.argsHash
            : input.args !== undefined
              ? sha256Hex(stableJson(input.args))
              : undefined;
        const bindingHash = computeReviewBindingHash({
          subjectKind: input.subjectKind,
          subjectId,
          artifactDigests,
          ...(argsHash !== undefined ? { argsHash } : {}),
        });

        const reviewId = ctx.nextId('rev');
        const reviewGoalId = await ensureReviewGoal(ctx);

        // Zero producer conversation history: reviewers receive ONLY immutable artifact digests,
        // trusted evidence digests, args digest, and explicit review instructions.
        const reviewContextItems: ContextItem[] = [
          {
            id: `review-subject:${reviewId}`,
            source: 'policy',
            tenantId: ctx.tenantId,
            kind: 'review_subject',
            tainted: false,
            content: {
              reviewId,
              subjectKind: input.subjectKind,
              subjectId,
              bindingHash,
              artifactDigests,
              trustedEvidence: evidenceDigests,
              ...(argsHash !== undefined ? { argsHash } : {}),
            },
          },
        ];

        const basePrompt =
          input.instructions !== undefined && input.instructions.trim().length > 0
            ? input.instructions.trim()
            : `Independently review ${input.subjectKind} "${subjectId}" (binding ${bindingHash.slice(0, 12)}) and return a structured JSON verdict.`;

        const reviewerTaskIds: string[] = [];
        for (let idx = 0; idx < reviewerCount; idx++) {
          const agentDefId =
            reviewerAgentDefIds.length > 0 ? reviewerAgentDefIds[idx % reviewerAgentDefIds.length] : undefined;
          const child = await tasks.createTask(ctx, {
            id: `${reviewId}-r${idx + 1}`,
            prompt: `${basePrompt}\nYou are independent reviewer #${idx + 1} of ${reviewerCount}.`,
            contextItems: reviewContextItems,
            outputSchema: REVIEW_VERDICT_OUTPUT_SCHEMA,
            ...(reviewGoalId !== undefined ? { goalId: reviewGoalId } : {}),
            ...(reviewerRole !== undefined ? { workerRole: reviewerRole } : {}),
            ...(agentDefId !== undefined ? { agentDefId } : {}),
          });
          reviewerTaskIds.push(child.id);
        }

        const parentTaskId =
          input.parentTaskId !== undefined
            ? input.parentTaskId
            : ctx.taskId !== undefined
              ? ctx.taskId
              : undefined;
        let resolvedGoalId = input.goalId;
        if (resolvedGoalId === undefined && parentTaskId !== undefined) {
          const parentTask = await tasks.getTask(ctx, parentTaskId);
          resolvedGoalId = parentTask?.goalId;
        }
        const resolvedArbiterId =
          typeof input.arbiterId === 'string' && input.arbiterId.trim().length > 0
            ? input.arbiterId.trim()
            : defaultArbiterId;

        const now = ctx.nowIso();
        const record: ReviewRequestRecord = {
          id: reviewId,
          tenantId: ctx.tenantId,
          subjectKind: input.subjectKind,
          subjectId,
          bindingHash,
          artifactDigests,
          ...(trustedEvidenceIds.length > 0 ? { evidenceArtifactIds: trustedEvidenceIds } : {}),
          ...(argsHash !== undefined ? { argsHash } : {}),
          ...(parentTaskId !== undefined ? { parentTaskId } : {}),
          ...(resolvedGoalId !== undefined ? { goalId: resolvedGoalId } : {}),
          ...(input.instructions !== undefined ? { instructions: input.instructions } : {}),
          ...(resolvedArbiterId !== undefined ? { arbiterId: resolvedArbiterId } : {}),
          reviewerCount,
          reviewerTaskIds,
          reviewerVerdicts: [],
          status: 'pending',
          createdAt: now,
          updatedAt: now,
        };

        await handles.storeFor(ctx).commit({
          writes: [
            {
              kind: 'put',
              collection: COLLECTION,
              id: record.id,
              data: record as unknown as Record<string, unknown>,
              expectedVersion: 0,
            },
          ],
        });
        return record;
      },

      async getReview(ctx: RuntimeContext, reviewId: string): Promise<ReviewRequestRecord | undefined> {
        const doc = await handles.storeFor(ctx).get<ReviewRequestRecord>(COLLECTION, reviewId);
        return doc?.data;
      },

      async getLatestForBinding(ctx: RuntimeContext, bindingHash: string): Promise<ReviewRequestRecord | undefined> {
        const docs = await handles.storeFor(ctx).query<ReviewRequestRecord>(COLLECTION, {
          index: 'by_binding',
          values: [bindingHash],
        });
        return pickLatestForBinding(docs.map((d) => d.data));
      },

      async listReviews(
        ctx: RuntimeContext,
        filter?: { readonly status?: ReviewStatus; readonly subjectId?: string }
      ): Promise<readonly ReviewRequestRecord[]> {
        const store = handles.storeFor(ctx);
        const docs =
          filter?.status !== undefined
            ? await store.query<ReviewRequestRecord>(COLLECTION, { index: 'by_status', values: [filter.status] })
            : filter?.subjectId !== undefined
              ? await store.query<ReviewRequestRecord>(COLLECTION, { index: 'by_subject', values: [filter.subjectId] })
              : await store.query<ReviewRequestRecord>(COLLECTION, { index: 'by_tenant', values: [ctx.tenantId] });
        return docs
          .map((d) => d.data)
          .filter((r) => {
            if (filter?.status !== undefined && r.status !== filter.status) return false;
            if (filter?.subjectId !== undefined && r.subjectId !== filter.subjectId) return false;
            return true;
          })
          .sort((a, b) => compareText(b.createdAt, a.createdAt) || compareText(b.id, a.id));
      },

      async resolveDisagreement(
        ctx: RuntimeContext,
        reviewId: string,
        input: ResolveReviewDisagreementInput
      ): Promise<ReviewRequestRecord> {
        if (input.decision !== 'approved' && input.decision !== 'rejected') {
          throw codedError('INVALID_DECISION', 'Resolution decision must be "approved" or "rejected".');
        }
        const store = handles.storeFor(ctx);
        for (let attempt = 1; ; attempt++) {
          const doc = await store.get<ReviewRequestRecord>(COLLECTION, reviewId);
          if (!doc) {
            throw codedError(CODE_REVIEW_NOT_FOUND, `Review "${reviewId}" was not found.`);
          }
          const curr = doc.data;
          if (curr.status !== 'disagreed') {
            throw codedError(
              CODE_REVIEW_ALREADY_SETTLED,
              `Review "${reviewId}" is "${curr.status}" and cannot be resolved as a disagreement.`
            );
          }
          const now = ctx.nowIso();
          const next: ReviewRequestRecord = {
            ...curr,
            status: input.decision,
            ...(ctx.actorId !== undefined ? { resolvedBy: ctx.actorId } : {}),
            ...(input.note !== undefined ? { resolutionNote: input.note.trim().slice(0, 1000) } : {}),
            settledAt: now,
            updatedAt: now,
          };
          const completedPayload: ReviewCompletedPayload = {
            reviewId: next.id,
            subjectKind: next.subjectKind,
            subjectId: next.subjectId,
            bindingHash: next.bindingHash,
            status: input.decision,
            reviewerCount: next.reviewerCount,
            resolvedByHuman: true,
          };
          const signalPayload: SignalResolvedPayload = {
            kind: REVIEW_SIGNAL_KIND,
            ref: next.id,
            ...(next.parentTaskId !== undefined ? { taskId: next.parentTaskId } : {}),
            outcome: input.decision,
          };
          try {
            await store.commit({
              writes: [
                {
                  kind: 'put',
                  collection: COLLECTION,
                  id: next.id,
                  data: next as unknown as Record<string, unknown>,
                  expectedVersion: doc.version,
                },
              ],
              events: [
                {
                  type: EVENT_REVIEW_COMPLETED,
                  source: INDEPENDENT_REVIEW_KIT.id,
                  traceId: ctx.traceId,
                  payload: completedPayload,
                },
                {
                  type: EVENT_SIGNAL_RESOLVED,
                  source: INDEPENDENT_REVIEW_KIT.id,
                  traceId: ctx.traceId,
                  payload: signalPayload,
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

    const evaluateBindingGuard = async (
      store: { query<T>(collection: string, query: { index: string; values: readonly unknown[] }): Promise<readonly { data: T }[]> },
      bindingHash: string,
      subjectLabel: string
    ) => {
      const docs = await store.query<ReviewRequestRecord>(COLLECTION, {
        index: 'by_binding',
        values: [bindingHash],
      });
      const latest = pickLatestForBinding(docs.map((d) => d.data));
      if (!latest || latest.status === 'pending') {
        return {
          decision: 'deny' as const,
          code: CODE_INDEPENDENT_REVIEW_REQUIRED,
          reason: `${subjectLabel} requires an approved independent review (binding ${bindingHash.slice(0, 12)}).`,
        };
      }
      if (latest.status === 'rejected') {
        return {
          decision: 'deny' as const,
          code: CODE_INDEPENDENT_REVIEW_REJECTED,
          reason: `Independent review "${latest.id}" rejected ${subjectLabel}.`,
        };
      }
      if (latest.status === 'disagreed') {
        return {
          decision: 'deny' as const,
          code: CODE_INDEPENDENT_REVIEW_DISAGREED,
          reason: `Independent review "${latest.id}" disagreed on ${subjectLabel} and awaits human arbitration.`,
        };
      }
      return { decision: 'abstain' as const };
    };

    return {
      ports: {
        [REVIEW_PORT]: reviewPort,
      },
      start() {
        const tools = handles.getPort<ToolsPort>(TOOLS_PORT);
        if (!tools || tools.getTool(REVIEW_REQUEST_TOOL)) return;
        tools.registerTool({
          name: REVIEW_REQUEST_TOOL,
          description:
            'Request an independent context-isolated review bound to target artifacts or action arguments; parks on a wakeable review signal until settled.',
          effect: 'draft',
          inputSchema: {
            type: 'object',
            required: ['subjectKind', 'subjectId'],
            additionalProperties: false,
            properties: {
              subjectKind: { type: 'string', enum: ['task', 'action', 'artifact'] },
              subjectId: { type: 'string', minLength: 1 },
              artifactIds: { type: 'array' },
              evidenceArtifactIds: { type: 'array' },
              args: { type: 'object' },
              instructions: { type: 'string' },
              reviewerCount: { type: 'integer', minimum: 1, maximum: 5 },
            },
          },
          async execute(args, env) {
            if ((env.ctx.mode ?? 'live') !== 'live') {
              return { untrusted: false, data: { status: 'skipped' } };
            }
            const review = await reviewPort.requestReview(env.ctx, {
              subjectKind: args.subjectKind as ReviewSubjectKind,
              subjectId: args.subjectId as string,
              ...(Array.isArray(args.artifactIds) ? { artifactIds: args.artifactIds as string[] } : {}),
              ...(Array.isArray(args.evidenceArtifactIds)
                ? { evidenceArtifactIds: args.evidenceArtifactIds as string[] }
                : {}),
              ...(args.args !== undefined && typeof args.args === 'object' && args.args !== null
                ? { args: args.args as Record<string, unknown> }
                : {}),
              ...(typeof args.instructions === 'string' ? { instructions: args.instructions } : {}),
              ...(typeof args.reviewerCount === 'number' ? { reviewerCount: args.reviewerCount } : {}),
              ...(env.ctx.taskId !== undefined ? { parentTaskId: env.ctx.taskId } : {}),
            });
            return {
              untrusted: false,
              data: {
                reviewId: review.id,
                status: review.status,
                bindingHash: review.bindingHash,
                reviewerTaskIds: review.reviewerTaskIds,
              },
              ...(review.status === 'pending'
                ? { wait: { kind: REVIEW_SIGNAL_KIND, ref: review.id } }
                : {}),
            };
          },
        });
      },
      guards: {
        'independent-review-gate': async ({ ctx, store }, input: TaskCompleteInput | ActionAuthorizeInput) => {
          // Distinguish action.authorize vs task.complete cleanly by presence of `toolName` & `effect`.
          if ('toolName' in input && 'effect' in input) {
            const proposal = input as ActionAuthorizeInput;
            if (!requireReviewForTools.has(proposal.toolName)) return { decision: 'abstain' };
            const artifactIds = extractActionArtifactIds(proposal.args);
            const artifactDigests =
              artifactIds.length > 0 ? await loadArtifactDigests(ctx, artifactIds, false) : [];
            const bindingHash = computeReviewBindingHash({
              subjectKind: 'action',
              subjectId: proposal.toolName,
              artifactDigests,
              argsHash: sha256Hex(stableJson(proposal.args ?? {})),
            });
            return evaluateBindingGuard(store, bindingHash, `Action "${proposal.toolName}"`);
          }

          const completeInput = input as TaskCompleteInput;
          if (!enforceOnTaskComplete) return { decision: 'abstain' };
          // Never gate the internal independent reviewer tasks themselves (even if goals@1 is unbound).
          if (completeInput.goalId === REVIEW_GOAL_ID) return { decision: 'abstain' };
          const pendingReviews = await store.query<ReviewRequestRecord>(COLLECTION, {
            index: 'by_status',
            values: ['pending'],
          });
          if (pendingReviews.some((d) => d.data.reviewerTaskIds.includes(completeInput.taskId))) {
            return { decision: 'abstain' };
          }
          const artifacts = handles.requirePort<ArtifactsPort>(ARTIFACTS_PORT);
          const taskArts = await artifacts.listArtifacts(ctx, { taskId: completeInput.taskId });
          const digests = taskArts
            .filter((a) => a.kind !== 'data')
            .map((a) => ({ artifactId: a.id, sha256: a.sha256 }))
            .sort((a, b) => compareText(a.artifactId, b.artifactId));
          const bindingHash = computeReviewBindingHash({
            subjectKind: 'task',
            subjectId: completeInput.taskId,
            artifactDigests: digests,
          });
          return evaluateBindingGuard(store, bindingHash, `Task "${completeInput.taskId}"`);
        },
      },
      events: {
        [EVENT_TASK_CHANGED]: async (ev, ctx) => {
          const payload = (ev.payload ?? {}) as Partial<TaskChangedPayload>;
          if (typeof payload.taskId !== 'string' || payload.status === undefined) return;
          if (!isTerminalTaskStatus(payload.status)) return;

          const store = handles.storeFor(ctx);
          const pendingDocs = await store.query<ReviewRequestRecord>(COLLECTION, {
            index: 'by_status',
            values: ['pending'],
          });
          const matchedDoc = pendingDocs.find((d) => d.data.reviewerTaskIds.includes(payload.taskId!));
          if (!matchedDoc) return;

          const tasks = handles.requirePort<TasksPort>(TASKS_PORT);
          const reviewerTask = await tasks.getTask(ctx, payload.taskId);
          let parsedVerdict: ReviewVerdictOutput;
          if (
            payload.status === 'completed' &&
            reviewerTask?.structuredOutput !== undefined &&
            validateJsonValue(REVIEW_VERDICT_OUTPUT_SCHEMA, reviewerTask.structuredOutput).length === 0
          ) {
            parsedVerdict = reviewerTask.structuredOutput as ReviewVerdictOutput;
          } else {
            parsedVerdict = {
              verdict: 'escalate',
              findings: [
                {
                  severity: 'high',
                  summary: `Reviewer task did not complete cleanly: ${reviewerTask?.haltCode ?? payload.status}`,
                },
              ],
            };
          }

          let settledRecord: ReviewRequestRecord | undefined;
          for (let attempt = 1; ; attempt++) {
            const doc = await store.get<ReviewRequestRecord>(COLLECTION, matchedDoc.id);
            if (!doc || doc.data.status !== 'pending') return;
            const curr = doc.data;
            if (curr.reviewerVerdicts.some((v) => v.taskId === payload.taskId)) return;

            const reviewerIndex = curr.reviewerTaskIds.indexOf(payload.taskId);
            if (reviewerIndex < 0) return;

            const now = ctx.nowIso();
            const nextVerdict: ReviewerVerdictRecord = {
              reviewerIndex,
              taskId: payload.taskId,
              verdict: parsedVerdict.verdict,
              findings: parsedVerdict.findings,
              recordedAt: now,
            };
            const verdicts = [...curr.reviewerVerdicts, nextVerdict].sort((a, b) => a.reviewerIndex - b.reviewerIndex);
            let nextStatus: ReviewStatus = 'pending';
            const events: Array<{ type: string; source: string; traceId: string; payload: unknown }> = [];

            if (verdicts.length === curr.reviewerCount) {
              const allApprove = verdicts.every((v) => v.verdict === 'approve');
              const allReject = verdicts.every((v) => v.verdict === 'reject');
              if (allApprove) {
                nextStatus = 'approved';
                events.push(
                  {
                    type: EVENT_REVIEW_COMPLETED,
                    source: INDEPENDENT_REVIEW_KIT.id,
                    traceId: ctx.traceId,
                    payload: {
                      reviewId: curr.id,
                      subjectKind: curr.subjectKind,
                      subjectId: curr.subjectId,
                      bindingHash: curr.bindingHash,
                      status: 'approved',
                      reviewerCount: curr.reviewerCount,
                      resolvedByHuman: false,
                    } satisfies ReviewCompletedPayload,
                  },
                  {
                    type: EVENT_SIGNAL_RESOLVED,
                    source: INDEPENDENT_REVIEW_KIT.id,
                    traceId: ctx.traceId,
                    payload: {
                      kind: REVIEW_SIGNAL_KIND,
                      ref: curr.id,
                      ...(curr.parentTaskId !== undefined ? { taskId: curr.parentTaskId } : {}),
                      outcome: 'approved',
                    } satisfies SignalResolvedPayload,
                  }
                );
              } else if (allReject) {
                nextStatus = 'rejected';
                events.push(
                  {
                    type: EVENT_REVIEW_COMPLETED,
                    source: INDEPENDENT_REVIEW_KIT.id,
                    traceId: ctx.traceId,
                    payload: {
                      reviewId: curr.id,
                      subjectKind: curr.subjectKind,
                      subjectId: curr.subjectId,
                      bindingHash: curr.bindingHash,
                      status: 'rejected',
                      reviewerCount: curr.reviewerCount,
                      resolvedByHuman: false,
                    } satisfies ReviewCompletedPayload,
                  },
                  {
                    type: EVENT_SIGNAL_RESOLVED,
                    source: INDEPENDENT_REVIEW_KIT.id,
                    traceId: ctx.traceId,
                    payload: {
                      kind: REVIEW_SIGNAL_KIND,
                      ref: curr.id,
                      ...(curr.parentTaskId !== undefined ? { taskId: curr.parentTaskId } : {}),
                      outcome: 'rejected',
                    } satisfies SignalResolvedPayload,
                  }
                );
              } else {
                nextStatus = 'disagreed';
                events.push({
                  type: EVENT_REVIEW_DISAGREED,
                  source: INDEPENDENT_REVIEW_KIT.id,
                  traceId: ctx.traceId,
                  payload: {
                    reviewId: curr.id,
                    subjectKind: curr.subjectKind,
                    subjectId: curr.subjectId,
                    bindingHash: curr.bindingHash,
                    reviewerCount: curr.reviewerCount,
                  } satisfies ReviewDisagreedPayload,
                });
              }
            }

            const updated: ReviewRequestRecord = {
              ...curr,
              reviewerVerdicts: verdicts,
              status: nextStatus,
              ...(nextStatus === 'approved' || nextStatus === 'rejected' ? { settledAt: now } : {}),
              updatedAt: now,
            };

            try {
              await store.commit({
                writes: [
                  {
                    kind: 'put',
                    collection: COLLECTION,
                    id: curr.id,
                    data: updated as unknown as Record<string, unknown>,
                    expectedVersion: doc.version,
                  },
                ],
                events,
              });
              settledRecord = updated;
              break;
            } catch (err) {
              if (!isCasConflict(err) || attempt >= MAX_CAS_ATTEMPTS) throw err;
            }
          }

          if (!settledRecord) return;
          if (settledRecord.status === 'rejected') {
            const convergence = handles.getPort<ConvergencePort>(CONVERGENCE_PORT);
            const scopeId = settledRecord.goalId ?? settledRecord.parentTaskId;
            if (convergence && scopeId) {
              const findings = settledRecord.reviewerVerdicts.flatMap((v) => v.findings);
              const sigs = findings.map((f) => `${f.severity}:${f.summary.slice(0, 80)}`);
              await convergence
                .recordAttempt(ctx, {
                  scopeId,
                  attemptKey: `review:${settledRecord.id}`,
                  ...(settledRecord.parentTaskId !== undefined ? { taskId: settledRecord.parentTaskId } : {}),
                  stageReached: 'independent_review',
                  failureSignatures: sigs.length > 0 ? sigs : ['REVIEW_REJECTED'],
                  saw: findings.map((f) => `[${f.severity}] ${f.summary}`).join('; ') || 'Rejected by independent reviewers.',
                })
                .catch(() => undefined);
            }
          } else if (settledRecord.status === 'disagreed') {
            const delegation = handles.getPort<DelegationPort>(DELEGATION_PORT);
            const arbiterId = settledRecord.arbiterId ?? defaultArbiterId;
            if (delegation && settledRecord.parentTaskId !== undefined && arbiterId !== undefined) {
              const dispute = await delegation
                .raiseDispute(ctx, {
                  taskId: settledRecord.parentTaskId,
                  topic: `Independent review disagreement on ${settledRecord.subjectKind}:${settledRecord.subjectId}`,
                  arbiterId,
                  positions: settledRecord.reviewerVerdicts.map((v) => ({
                    agentId: `reviewer-${v.reviewerIndex + 1}`,
                    proposal: v.verdict,
                    rationale: v.findings.map((f) => f.summary).join('; ') || v.verdict,
                  })),
                })
                .catch(() => undefined);
              if (dispute?.id !== undefined) {
                for (let attempt = 1; attempt <= MAX_CAS_ATTEMPTS; attempt++) {
                  const latestDoc = await store.get<ReviewRequestRecord>(COLLECTION, settledRecord.id);
                  if (!latestDoc || latestDoc.data.disputeId !== undefined) break;
                  const withDispute: ReviewRequestRecord = {
                    ...latestDoc.data,
                    disputeId: dispute.id,
                    updatedAt: ctx.nowIso(),
                  };
                  try {
                    await store.commit({
                      writes: [
                        {
                          kind: 'put',
                          collection: COLLECTION,
                          id: settledRecord.id,
                          data: withDispute as unknown as Record<string, unknown>,
                          expectedVersion: latestDoc.version,
                        },
                      ],
                    });
                    settledRecord = withDispute;
                    break;
                  } catch (err) {
                    if (!isCasConflict(err)) break;
                  }
                }
              }
            }
            const notifier = handles.getPort<NotifierKitPort>(NOTIFIER_PORT);
            if (notifier) {
              await notifier
                .notify(ctx, {
                  id: `review-disagreed:${settledRecord.id}`,
                  tenantId: ctx.tenantId,
                  kind: 'escalation',
                  ref: settledRecord.id,
                  title: `Independent review disagreed on ${settledRecord.subjectId}`,
                  summary: `Review ${settledRecord.id} split across ${settledRecord.reviewerCount} reviewers and requires human arbitration.`,
                  metadata: {
                    reviewId: settledRecord.id,
                    subjectKind: settledRecord.subjectKind,
                    subjectId: settledRecord.subjectId,
                    bindingHash: settledRecord.bindingHash,
                  },
                })
                .catch(() => undefined);
            }
          }
        },
      },
    };
  },
};

export function createIndependentReviewKit(): KitDefinition {
  return independentReviewKit;
}

export default independentReviewKit;
