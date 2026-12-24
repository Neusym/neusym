import { ARTIFACTS_PORT, type ArtifactsPort } from '@neusym/contract-artifacts';
import { EXECUTOR_PORT, type ExecutorPort } from '@neusym/contract-executor';
import { GOALS_PORT, type GoalsPort } from '@neusym/contract-goals';
import { CODE_REVIEW_DIVERSITY_UNSATISFIED, type ReviewArtifactDigest } from '@neusym/contract-review';
import { TASKS_PORT, type TasksPort } from '@neusym/contract-tasks';
import { compareText, type RuntimeContext } from '@neusym/sdk';
import { REVIEW_GOAL_ID } from './constants.js';
import { codedError } from './helpers.js';
import type { IndependentReviewRuntime } from './types.js';

/**
 * The reviewer goal `goalId` (`reviewerGoalIdFor`), created on first use: continuous, asking no
 * evidence of its tasks (a verdict is their output). Its id is the budget scope the reviewers spend on.
 */
export const ensureReviewGoal = async (
  rt: IndependentReviewRuntime,
  ctx: RuntimeContext,
  goalId: string = REVIEW_GOAL_ID
): Promise<string | undefined> => {
  const { handles } = rt;
  const goals = handles.getPort<GoalsPort>(GOALS_PORT);
  if (!goals) return undefined;
  const existing = await goals.getGoal(ctx, goalId);
  if (existing) return existing.id;
  const scope = goalId === REVIEW_GOAL_ID ? undefined : goalId.slice(REVIEW_GOAL_ID.length + 1);
  try {
    const created = await goals.createGoal(ctx, {
      id: goalId,
      title: scope === undefined ? 'Independent review verdicts' : `Independent review verdicts for ${scope}`,
      kind: 'continuous',
      requireEvidence: false,
    });
    return created.id;
  } catch {
    const retry = await goals.getGoal(ctx, goalId);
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

/** The model a definition names; a definition without one runs on the shared default model. */
const DEFAULT_MODEL = '(default model)';

/**
 * Refuses (`REVIEW_DIVERSITY_UNSATISFIED`) unless every reviewer's agent definition names a model no
 * other reviewer and not the producer uses. The producer is the parent task's agent definition (the
 * one its latest run pinned, else the task's own); without a parent task only the reviewers are
 * compared. Fails closed when a definition cannot be read.
 */
export const assertDistinctReviewerModels = async (
  rt: IndependentReviewRuntime,
  ctx: RuntimeContext,
  reviewers: readonly { readonly agentDefId?: string; readonly agentDefName?: string }[],
  producerTaskId: string | undefined
): Promise<void> => {
  const executor = rt.handles.getPort<ExecutorPort>(EXECUTOR_PORT);
  if (!executor?.getAgentDef) {
    throw codedError(
      CODE_REVIEW_DIVERSITY_UNSATISFIED,
      'requireDistinctModels needs executor@1 with versioned agent definitions to read each model.'
    );
  }
  const modelOf = async (agentDefId: string | undefined): Promise<string> => {
    if (agentDefId === undefined) return DEFAULT_MODEL;
    const def = await executor.getAgentDef!(ctx, agentDefId);
    if (!def) {
      throw codedError(CODE_REVIEW_DIVERSITY_UNSATISFIED, `Agent definition "${agentDefId}" was not found, so its model is unknown.`);
    }
    return def.model ?? DEFAULT_MODEL;
  };
  // A reviewer named by name runs on that name's active definition (read now; a canary may route a
  // run to its candidate later).
  const modelOfSpec = async (spec: { readonly agentDefId?: string; readonly agentDefName?: string }): Promise<string> => {
    if (spec.agentDefName === undefined) return modelOf(spec.agentDefId);
    const active = await executor.getActiveAgentDef?.(ctx, spec.agentDefName);
    if (!active) {
      throw codedError(CODE_REVIEW_DIVERSITY_UNSATISFIED, `No agent definition named "${spec.agentDefName}" is active, so its model is unknown.`);
    }
    return modelOf(active.agentDefId);
  };
  const reviewerModels = await Promise.all(reviewers.map(modelOfSpec));
  const seen = new Set<string>();
  for (const model of reviewerModels) {
    if (seen.has(model)) {
      throw codedError(CODE_REVIEW_DIVERSITY_UNSATISFIED, `Two reviewers would run on the same model (${model}).`);
    }
    seen.add(model);
  }
  if (producerTaskId === undefined) return;
  const tasks = rt.handles.requirePort<TasksPort>(TASKS_PORT);
  const producer = await tasks.getTask(ctx, producerTaskId);
  const pinned = (await tasks.getLatestRunForTask(ctx, producerTaskId))?.checkpoint.agentDefId;
  const producerModel =
    pinned === undefined && producer?.agentDefName !== undefined
      ? await modelOfSpec({ agentDefName: producer.agentDefName })
      : await modelOf(pinned ?? producer?.agentDefId);
  if (seen.has(producerModel)) {
    throw codedError(
      CODE_REVIEW_DIVERSITY_UNSATISFIED,
      `A reviewer would run on the producer's own model (${producerModel}).`
    );
  }
};

/**
 * At settle, for a review whose models could not be checked when it was requested: why its reviewers
 * did not each run on a model of their own, different from the producer's, judged by the models each
 * run used (`RunCheckpoint.usage.modelIds`, read through `tasks@1`, so it works wherever the store
 * is shared). Undefined when they did. Fails closed: a reviewer run that recorded no model fails.
 * The reviewers are the tasks that gave the verdicts (a replaced reviewer's last task).
 */
export const distinctModelsViolationAtSettle = async (
  rt: IndependentReviewRuntime,
  ctx: RuntimeContext,
  reviewers: readonly { readonly reviewerIndex: number; readonly taskId: string }[],
  producerTaskId: string | undefined
): Promise<string | undefined> => {
  const tasks = rt.handles.requirePort<TasksPort>(TASKS_PORT);
  const modelsOf = async (taskId: string): Promise<readonly string[]> =>
    (await tasks.getLatestRunForTask(ctx, taskId))?.checkpoint.usage?.modelIds ?? [];
  const usedBy = new Map<string, number>();
  for (const { reviewerIndex: i, taskId } of reviewers) {
    const models = await modelsOf(taskId);
    if (models.length === 0) return `Reviewer ${i + 1} (task ${taskId}) recorded no model, so its model is unknown.`;
    for (const model of new Set(models)) {
      const other = usedBy.get(model);
      if (other !== undefined) return `Reviewers ${other + 1} and ${i + 1} both ran on ${model}.`;
      usedBy.set(model, i);
    }
  }
  if (producerTaskId !== undefined) {
    for (const model of await modelsOf(producerTaskId)) {
      const reviewer = usedBy.get(model);
      if (reviewer !== undefined) return `Reviewer ${reviewer + 1} ran on the producer's model (${model}).`;
    }
  }
  return undefined;
};

/**
 * At settle, for a review whose reviewers were asked for by name: why the definitions their runs pinned
 * do not each name a model of their own, different from the producer's. The names were checked when the
 * review was requested, but each run resolves its name when it starts, and a canary or a promotion since
 * may have given it another definition. Undefined when every model still differs.
 */
export const namedReviewersViolationAtSettle = async (
  rt: IndependentReviewRuntime,
  ctx: RuntimeContext,
  reviewers: readonly { readonly taskId: string }[],
  producerTaskId: string | undefined
): Promise<string | undefined> => {
  const tasks = rt.handles.requirePort<TasksPort>(TASKS_PORT);
  const specs = await Promise.all(
    reviewers.map(async ({ taskId }) => {
      const agentDefId = (await tasks.getLatestRunForTask(ctx, taskId))?.checkpoint.agentDefId;
      if (agentDefId !== undefined) return { agentDefId };
      const agentDefName = (await tasks.getTask(ctx, taskId))?.agentDefName;
      return agentDefName !== undefined ? { agentDefName } : {};
    })
  );
  try {
    await assertDistinctReviewerModels(rt, ctx, specs, producerTaskId);
    return undefined;
  } catch (err) {
    if ((err as { code?: unknown }).code !== CODE_REVIEW_DIVERSITY_UNSATISFIED) throw err;
    return (err as Error).message.replace('would run', 'ran');
  }
};
