import { ARTIFACTS_PORT, type ArtifactsPort } from '@neusym/contract-artifacts';
import {
  actionArchiveArtifactIds,
  CODE_INDEPENDENT_REVIEW_DISAGREED,
  CODE_INDEPENDENT_REVIEW_REJECTED,
  CODE_INDEPENDENT_REVIEW_REQUIRED,
  CODE_INDEPENDENT_REVIEW_TIMED_OUT,
  computeReviewBindingHash,
  isReviewerGoalId,
  type ReviewRequestRecord,
} from '@neusym/contract-review';
import type { TaskCompleteInput } from '@neusym/contract-tasks';
import type { ActionAuthorizeInput } from '@neusym/contract-tools';
import { compareText, sha256Hex, stableJson, type KitInstance } from '@neusym/sdk';
import { COLLECTION } from './constants.js';
import { pickLatestForBinding } from './helpers.js';
import { loadArtifactDigests } from './reviews.js';
import type { IndependentReviewRuntime } from './types.js';

export const evaluateBindingGuard = async (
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
  if (latest.status === 'timed_out') {
    return {
      decision: 'deny' as const,
      code: CODE_INDEPENDENT_REVIEW_TIMED_OUT,
      reason: `Independent review "${latest.id}" timed out on ${subjectLabel} and awaits human arbitration.`,
    };
  }
  if (latest.status !== 'approved') {
    return {
      decision: 'deny' as const,
      code: CODE_INDEPENDENT_REVIEW_REQUIRED,
      reason: `${subjectLabel} requires an approved independent review.`,
    };
  }
  return { decision: 'abstain' as const };
};

export function createIndependentReviewGuards(rt: IndependentReviewRuntime): NonNullable<KitInstance['guards']> {
  const { handles, enforceOnTaskComplete, requireReviewForTools } = rt;
  return {
    'independent-review-gate': async ({ ctx, store }, input: TaskCompleteInput | ActionAuthorizeInput) => {
      // Distinguish action.authorize vs task.complete cleanly by presence of `toolName` & `effect`.
      if ('toolName' in input && 'effect' in input) {
        const proposal = input as ActionAuthorizeInput;
        if (!requireReviewForTools.has(proposal.toolName)) return { decision: 'abstain' };
        const artifactIds = actionArchiveArtifactIds(proposal.args);
        const artifactDigests =
          artifactIds.length > 0 ? await loadArtifactDigests(rt, ctx, artifactIds, false) : [];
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
      if (isReviewerGoalId(completeInput.goalId)) return { decision: 'abstain' };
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
  };
}
