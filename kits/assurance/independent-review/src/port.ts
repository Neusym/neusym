import { ARTIFACTS_PORT, type ArtifactsPort } from '@nsym/contract-artifacts';
import {
  CODE_REVIEW_ALREADY_SETTLED,
  CODE_REVIEW_NOT_FOUND,
  computeReviewBindingHash,
  EVENT_REVIEW_COMPLETED,
  REVIEW_SIGNAL_KIND,
  REVIEW_VERDICT_OUTPUT_SCHEMA,
  type RequestReviewInput,
  type ResolveReviewDisagreementInput,
  type ReviewArtifactDigest,
  type ReviewCompletedPayload,
  type ReviewPort,
  type ReviewRequestRecord,
  type ReviewStatus,
} from '@nsym/contract-review';
import { EVENT_SIGNAL_RESOLVED, TASKS_PORT, type SignalResolvedPayload, type TasksPort } from '@nsym/contract-tasks';
import { compareText, sha256Hex, stableJson, type ContextItem, type RuntimeContext } from '@nsym/sdk';
import { COLLECTION, INDEPENDENT_REVIEW_KIT, MAX_CAS_ATTEMPTS, VALID_SUBJECT_KINDS } from './constants.js';
import { codedError, isCasConflict, pickLatestForBinding } from './helpers.js';
import { ensureReviewGoal, loadArtifactDigests } from './reviews.js';
import type { IndependentReviewRuntime } from './types.js';

export function createReviewPort(rt: IndependentReviewRuntime): ReviewPort {
  const { handles, defaultReviewerCount, reviewerRole, reviewerAgentDefIds, defaultArbiterId } = rt;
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

      const artifactDigests = await loadArtifactDigests(rt, ctx, input.artifactIds ?? [], true);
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
      const reviewGoalId = await ensureReviewGoal(rt, ctx);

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
  return reviewPort;
}
