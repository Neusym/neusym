import { ARTIFACTS_PORT, type ArtifactsPort } from '@neusym/contract-artifacts';
import { GOALS_PORT, type GoalsPort } from '@neusym/contract-goals';
import type { ReviewArtifactDigest } from '@neusym/contract-review';
import { compareText, type RuntimeContext } from '@neusym/sdk';
import { REVIEW_GOAL_ID } from './constants.js';
import { codedError } from './helpers.js';
import type { IndependentReviewRuntime } from './types.js';

export const ensureReviewGoal = async (rt: IndependentReviewRuntime, ctx: RuntimeContext): Promise<string | undefined> => {
  const { handles } = rt;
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

export const loadArtifactDigests = async (
  rt: IndependentReviewRuntime,
  ctx: RuntimeContext,
  artifactIds: readonly string[],
  requirePresent: boolean
): Promise<ReviewArtifactDigest[]> => {
  const { handles } = rt;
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
