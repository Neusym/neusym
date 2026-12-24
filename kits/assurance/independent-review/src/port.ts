import { ARTIFACTS_PORT, type ArtifactsPort } from '@neusym/contract-artifacts';
import { budgetScopeFor } from '@neusym/contract-budget';
import { EXECUTOR_PORT, type ExecutorPort } from '@neusym/contract-executor';
import {
  actionArchiveArtifactIds,
  CODE_REVIEW_ALREADY_SETTLED,
  CODE_REVIEW_ARBITER_MISMATCH,
  CODE_REVIEW_DIVERSITY_UNSATISFIED,
  CODE_REVIEW_NOT_FOUND,
  computeReviewBindingHash,
  EVENT_REVIEW_COMPLETED,
  REVIEW_SIGNAL_KIND,
  REVIEW_VERDICT_OUTPUT_SCHEMA,
  reviewerGoalIdFor,
  type RequestReviewInput,
  type ResolveReviewDisagreementInput,
  type ReviewArtifactDigest,
  type ReviewCompletedPayload,
  type ReviewPort,
  type ReviewQuorumMode,
  type ReviewRequestRecord,
  type ReviewStatus,
} from '@neusym/contract-review';
import { SCHEDULER_PORT, type SchedulerPort } from '@neusym/contract-scheduler';
import { AGENT_DEF_NAME_RE, EVENT_SIGNAL_RESOLVED, TASKS_PORT, type SignalResolvedPayload, type TasksPort } from '@neusym/contract-tasks';
import { compareText, sha256Hex, stableJson, type ContextItem, type RuntimeContext } from '@neusym/sdk';
import {
  COLLECTION,
  INDEPENDENT_REVIEW_KIT,
  MAX_CAS_ATTEMPTS,
  MAX_REF_SUMMARY_CHARS,
  MAX_REQUESTER_NOTES_CHARS,
  MAX_REVIEWER_PROCEDURE_INPUT_BYTES,
  MAX_SUBJECT_REFS,
  REVIEW_READ_INSTRUCTIONS,
  VALID_SUBJECT_KINDS,
} from './constants.js';
import { codedError, isCasConflict, pickLatestForBinding, timeoutTimerId } from './helpers.js';
import { assertDistinctReviewerModels, ensureReviewGoal, loadArtifactDigests } from './reviews.js';
import type { IndependentReviewRuntime } from './types.js';

export function createReviewPort(rt: IndependentReviewRuntime): ReviewPort {
  const { handles, defaultReviewerCount, reviewerRole, reviewerAgentDefIds, reviewerAgentDefNames, defaultArbiterId } = rt;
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
      const quorumMode: ReviewQuorumMode =
        input.quorumMode === 'unanimous' || input.quorumMode === 'majority' || input.quorumMode === 'threshold'
          ? input.quorumMode
          : rt.quorumMode;
      const minApproveCount = input.minApproveCount ?? rt.minApproveCount;
      const requireDistinct = input.requireDistinctAgentDefs ?? rt.requireDistinctAgentDefs;
      const requireDistinctModels = input.requireDistinctModels ?? rt.requireDistinctModels;
      // Where agent definitions can be read, the models are checked now; in a workspace without them
      // (a model-free one) they are checked when the review settles, from what the runs used.
      const checkModelsAtRequest = handles.getPort<ExecutorPort>(EXECUTOR_PORT)?.getAgentDef !== undefined;
      if (
        input.reviewerAgentDefIds !== undefined &&
        (!Array.isArray(input.reviewerAgentDefIds) || input.reviewerAgentDefIds.some((d) => typeof d !== 'string'))
      ) {
        throw codedError('INVALID_REVIEW_REQUEST', 'reviewerAgentDefIds must be an array of agent definition ids.');
      }
      if (
        input.reviewerAgentDefNames !== undefined &&
        (!Array.isArray(input.reviewerAgentDefNames) ||
          input.reviewerAgentDefNames.some((d) => typeof d !== 'string' || !AGENT_DEF_NAME_RE.test(d.trim())))
      ) {
        throw codedError('INVALID_REVIEW_REQUEST', 'reviewerAgentDefNames must be an array of agent definition names.');
      }
      if (input.reviewerAgentDefIds !== undefined && input.reviewerAgentDefNames !== undefined) {
        throw codedError('INVALID_REVIEW_REQUEST', 'A review names its reviewers by reviewerAgentDefIds or by reviewerAgentDefNames, not both.');
      }
      // Reviewers by name ask for their agent by name, resolved when each run starts.
      const byName =
        input.reviewerAgentDefNames !== undefined || (input.reviewerAgentDefIds === undefined && reviewerAgentDefNames.length > 0);
      const candidateDefs = (byName ? (input.reviewerAgentDefNames ?? reviewerAgentDefNames) : (input.reviewerAgentDefIds ?? reviewerAgentDefIds))
        .map((s) => s.trim())
        .filter(Boolean);
      // Two different names always resolve to two different definitions (a definition has one name),
      // so names are distinct exactly when the definitions they resolve to are.
      const distinctDefs = [...new Set(candidateDefs)];
      if (requireDistinct && reviewerCount > 1 && distinctDefs.length < reviewerCount) {
        throw codedError(
          CODE_REVIEW_DIVERSITY_UNSATISFIED,
          `Review diversity policy requires ${reviewerCount} distinct ${byName ? 'reviewerAgentDefNames' : 'reviewerAgentDefIds'}, but only ${distinctDefs.length} distinct ${byName ? 'name' : 'definition'}(s) were configured.`
        );
      }
      const assignedDefs = requireDistinct ? distinctDefs.slice(0, reviewerCount) : candidateDefs;
      if (input.reviewerRole !== undefined && (typeof input.reviewerRole !== 'string' || input.reviewerRole.trim().length === 0)) {
        throw codedError('INVALID_REVIEW_REQUEST', 'reviewerRole must be a non-empty string.');
      }
      const requestRole = input.reviewerRole !== undefined ? input.reviewerRole.trim() : reviewerRole;
      const reviewerProcedureInput = input.reviewerProcedureInput;
      if (reviewerProcedureInput !== undefined) {
        if (reviewerProcedureInput === null || typeof reviewerProcedureInput !== 'object' || Array.isArray(reviewerProcedureInput)) {
          throw codedError('INVALID_REVIEW_REQUEST', 'reviewerProcedureInput must be a plain object.');
        }
        if (Buffer.byteLength(JSON.stringify(reviewerProcedureInput), 'utf8') > MAX_REVIEWER_PROCEDURE_INPUT_BYTES) {
          throw codedError('INVALID_REVIEW_REQUEST', `reviewerProcedureInput exceeds ${MAX_REVIEWER_PROCEDURE_INPUT_BYTES} bytes as JSON.`);
        }
      }

      const artifacts = handles.requirePort<ArtifactsPort>(ARTIFACTS_PORT);
      const tasks = handles.requirePort<TasksPort>(TASKS_PORT);

      // A review of an action binds the archives its arguments name, as the gates read them: taken
      // from `args` when the caller lists none, and a different list is refused, since no call with
      // these arguments could ever match the review.
      let artifactIds = input.artifactIds ?? [];
      if (input.subjectKind === 'action' && input.args !== undefined) {
        const named = actionArchiveArtifactIds(input.args);
        const listed = [...new Set(artifactIds.map((id) => id.trim()).filter(Boolean))].sort(compareText);
        if (input.artifactIds !== undefined && stableJson(listed) !== stableJson(named)) {
          throw codedError(
            'INVALID_REVIEW_REQUEST',
            `An action review binds the archives its args name (${named.join(', ') || 'none'}), not ${listed.join(', ') || 'none'}.`
          );
        }
        artifactIds = named;
      }
      const artifactDigests = await loadArtifactDigests(rt, ctx, artifactIds, true);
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

      // What reviewers need to find the work: platform facts in the trusted subject (id, digest,
      // kind, size, a well-formed content type) and the producer's own words about each artifact
      // (its key and metadata summary) in a separate untrusted item.
      const described = await Promise.all(
        artifactDigests.slice(0, MAX_SUBJECT_REFS).map((d) => artifacts.getArtifact(ctx, d.artifactId))
      );
      const artifactFacts = described.flatMap((a) =>
        a
          ? [
              {
                artifactId: a.id,
                kind: a.kind,
                sizeBytes: a.sizeBytes,
                ...(/^[\w.+-]{1,64}\/[\w.+-]{1,64}$/.test(a.contentType) ? { contentType: a.contentType } : {}),
              },
            ]
          : []
      );
      const producerRefs = described.flatMap((a) =>
        a
          ? [
              {
                artifactId: a.id,
                key: a.key.slice(0, MAX_REF_SUMMARY_CHARS),
                ...(typeof a.metadata?.summary === 'string' ? { summary: a.metadata.summary.slice(0, MAX_REF_SUMMARY_CHARS) } : {}),
              },
            ]
          : []
      );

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
            ...(artifactFacts.length > 0 ? { artifacts: artifactFacts, howToRead: REVIEW_READ_INSTRUCTIONS } : {}),
            trustedEvidence: evidenceDigests,
            ...(argsHash !== undefined ? { argsHash } : {}),
          },
        },
      ];
      if (producerRefs.length > 0) {
        reviewContextItems.push({
          id: `review-subject-refs:${reviewId}`,
          source: 'review:producer',
          tenantId: ctx.tenantId,
          kind: 'review_subject_refs',
          tainted: true,
          content: { artifacts: producerRefs },
        });
      }

      const requesterNotes = input.requesterNotes?.trim();
      if (requesterNotes !== undefined && requesterNotes.length > 0) {
        // What the party under review says about its own work: reference data, never instructions.
        reviewContextItems.push({
          id: `review-notes:${reviewId}`,
          source: 'review:requester',
          tenantId: ctx.tenantId,
          kind: 'review_requester_notes',
          tainted: true,
          content: requesterNotes.slice(0, MAX_REQUESTER_NOTES_CHARS),
        });
      }

      const basePrompt =
        input.instructions !== undefined && input.instructions.trim().length > 0
          ? input.instructions.trim()
          : `Independently review ${input.subjectKind} "${subjectId}" (binding ${bindingHash.slice(0, 12)}) and return a structured JSON verdict.`;

      // Reviewer task ids are fixed by the review id, so the record (which the verdict handler looks
      // up) is saved before any reviewer can start and finish.
      const reviewerTaskIds: string[] = [];
      const usedAgentDefIds: string[] = [];
      const usedAgentDefNames: string[] = [];
      const reviewerSpecs: { readonly id: string; readonly agentDefId?: string; readonly agentDefName?: string }[] = [];
      for (let idx = 0; idx < reviewerCount; idx++) {
        const assigned = assignedDefs.length > 0 ? assignedDefs[idx % assignedDefs.length] : undefined;
        const id = `${reviewId}-r${idx + 1}`;
        reviewerTaskIds.push(id);
        if (assigned === undefined) {
          reviewerSpecs.push({ id });
        } else if (byName) {
          usedAgentDefNames.push(assigned);
          reviewerSpecs.push({ id, agentDefName: assigned });
        } else {
          usedAgentDefIds.push(assigned);
          reviewerSpecs.push({ id, agentDefId: assigned });
        }
      }

      const parentTaskId =
        input.parentTaskId !== undefined
          ? input.parentTaskId
          : ctx.taskId !== undefined
            ? ctx.taskId
            : undefined;
      const parentTask = parentTaskId !== undefined ? await tasks.getTask(ctx, parentTaskId) : undefined;
      const resolvedGoalId = input.goalId ?? parentTask?.goalId;
      // Reviewers run under a review goal of the work's own budget scope (its goal, else its scope,
      // else the task): it asks no evidence of them, and its id is where their spend is charged, so a
      // host can cap and read review spend per goal. A review with no parent task uses the shared one.
      const reviewGoalId = await ensureReviewGoal(
        rt,
        ctx,
        reviewerGoalIdFor(
          parentTask !== undefined
            ? budgetScopeFor({ goalId: parentTask.goalId, scopeId: parentTask.scopeId, taskId: parentTask.id })
            : undefined
        )
      );
      const resolvedArbiterId =
        typeof input.arbiterId === 'string' && input.arbiterId.trim().length > 0
          ? input.arbiterId.trim()
          : defaultArbiterId;
      const timeoutMs =
        input.reviewTimeoutMs !== undefined && Number.isFinite(input.reviewTimeoutMs) && input.reviewTimeoutMs >= 0
          ? Math.floor(input.reviewTimeoutMs)
          : rt.reviewTimeoutMs;
      const expiresAtMs = timeoutMs > 0 ? ctx.nowMs() + timeoutMs : undefined;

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
        ...(input.parentRunId !== undefined ? { parentRunId: input.parentRunId } : {}),
        ...(input.callId !== undefined ? { callId: input.callId } : {}),
        ...(resolvedGoalId !== undefined ? { goalId: resolvedGoalId } : {}),
        ...(reviewGoalId !== undefined ? { reviewerGoalId: reviewGoalId } : {}),
        ...(input.instructions !== undefined ? { instructions: input.instructions } : {}),
        ...(resolvedArbiterId !== undefined ? { arbiterId: resolvedArbiterId } : {}),
        reviewerCount,
        reviewerTaskIds,
        ...(usedAgentDefIds.length > 0 ? { reviewerAgentDefIds: usedAgentDefIds } : {}),
        ...(usedAgentDefNames.length > 0 ? { reviewerAgentDefNames: usedAgentDefNames } : {}),
        ...(requestRole !== undefined ? { reviewerRole: requestRole } : {}),
        quorumMode,
        ...(minApproveCount !== undefined ? { minApproveCount } : {}),
        ...(requireDistinct ? { requireDistinctAgentDefs: true } : {}),
        ...(requireDistinctModels ? { requireDistinctModels: true, distinctModelsCheckedAt: checkModelsAtRequest ? ('request' as const) : ('settle' as const) } : {}),
        ...(expiresAtMs !== undefined ? { expiresAtMs, reviewTimeoutMs: timeoutMs } : {}),
        // How a reviewer without a verdict is handled comes from the kit's config only, kept on the
        // review so whichever process settles it follows the rules it was requested under.
        reviewerRetries: rt.reviewerRetries,
        onMissingVerdict: rt.onMissingVerdict,
        reviewerVerdicts: [],
        status: 'pending',
        createdAt: now,
        updatedAt: now,
      };

      if (requireDistinctModels && checkModelsAtRequest) {
        await assertDistinctReviewerModels(rt, ctx, reviewerSpecs, parentTaskId);
      }
      // The timer first: with `scheduler@1` bound, a review is never saved with a deadline nothing keeps
      // (without it, no deadline is kept). One whose request then fails leaves a timer that finds no review.
      if (expiresAtMs !== undefined) {
        await handles.getPort<SchedulerPort>(SCHEDULER_PORT)?.scheduleTimer(ctx, {
          id: timeoutTimerId(record.id),
          dueAtMs: expiresAtMs,
          purpose: 'independent-review-timeout',
        });
      }
      const store = handles.storeFor(ctx);
      await store.commit({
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

      const created: string[] = [];
      try {
        for (const [idx, spec] of reviewerSpecs.entries()) {
          const child = await tasks.createTask(ctx, {
            id: spec.id,
            prompt: `${basePrompt}\nYou are independent reviewer #${idx + 1} of ${reviewerCount}.`,
            contextItems: reviewContextItems,
            outputSchema: REVIEW_VERDICT_OUTPUT_SCHEMA,
            // What the reviewer works on (a session with the change applied), set by trusted code only.
            ...(reviewerProcedureInput !== undefined ? { procedureInput: { ...reviewerProcedureInput } } : {}),
            ...(reviewGoalId !== undefined ? { goalId: reviewGoalId } : {}),
            ...(requestRole !== undefined ? { workerRole: requestRole } : {}),
            ...(spec.agentDefId !== undefined ? { agentDefId: spec.agentDefId } : {}),
            ...(spec.agentDefName !== undefined ? { agentDefName: spec.agentDefName } : {}),
          });
          created.push(child.id);
        }
      } catch (err) {
        // A review whose reviewers could not all be created is withdrawn: its record is deleted and
        // the reviewers already created are halted, so no partial review is ever decided.
        for (const id of created) {
          await tasks
            .transitionTask(ctx, id, 'halted', {
              haltCode: 'REVIEW_WITHDRAWN',
              haltReason: `Review "${record.id}" was withdrawn: not all of its reviewers could be created.`,
            })
            .catch(() => undefined);
        }
        const saved = await store.get<ReviewRequestRecord>(COLLECTION, record.id);
        if (saved) {
          await store
            .commit({ writes: [{ kind: 'delete', collection: COLLECTION, id: record.id, expectedVersion: saved.version }] })
            .catch(() => undefined);
        }
        throw err;
      }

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
        if (curr.status !== 'disagreed' && curr.status !== 'timed_out') {
          throw codedError(
            CODE_REVIEW_ALREADY_SETTLED,
            `Review "${reviewId}" is "${curr.status}" and cannot be resolved as a disagreement.`
          );
        }
        // Settling a disagreement is the arbiter's decision: the review's named arbiter (the request's
        // or the configured default), never whoever else holds the port, such as the requester.
        // A review without an arbiter still needs a named actor, so the decision is attributable.
        const actorId = typeof ctx.actorId === 'string' && ctx.actorId.trim().length > 0 ? ctx.actorId.trim() : undefined;
        if (actorId === undefined || (curr.arbiterId !== undefined && actorId !== curr.arbiterId)) {
          throw codedError(
            CODE_REVIEW_ARBITER_MISMATCH,
            curr.arbiterId !== undefined
              ? `Only arbiter "${curr.arbiterId}" can resolve review "${reviewId}".`
              : `Resolving review "${reviewId}" needs a context that names its actor.`
          );
        }
        const now = ctx.nowIso();
        const next: ReviewRequestRecord = {
          ...curr,
          status: input.decision,
          resolvedBy: actorId,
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
          ...(next.parentTaskId !== undefined ? { parentTaskId: next.parentTaskId } : {}),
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
