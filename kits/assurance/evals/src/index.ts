import { ARTIFACTS_CONTRACT } from '@neusym/contract-artifacts';
import { BUDGET_CONTRACT } from '@neusym/contract-budget';
import { CONSTRAINTS_CONTRACT } from '@neusym/contract-constraints';
import { DIAGNOSTICS_CONTRACT, DIAGNOSTICS_EVENTS } from '@neusym/contract-diagnostics';
import { EVALS_CONTRACT, EVALS_EVENTS, EVALS_PORT } from '@neusym/contract-evals';
import { EXECUTOR_POINTS } from '@neusym/contract-executor';
import { MODEL_CONTRACT } from '@neusym/contract-model';
import { MODEL_ROUTER_CONTRACT } from '@neusym/contract-model-router';
import { RULES_CONTRACT } from '@neusym/contract-rules';
import { SCHEDULER_CONTRACT } from '@neusym/contract-scheduler';
import { REDACTOR_CONTRACT } from '@neusym/contract-redactor';
import { SKILLS_CONTRACT } from '@neusym/contract-skills';
import { TASKS_CONTRACT, TASKS_EVENTS, WORKER_ROLE_RE } from '@neusym/contract-tasks';
import { TOOLS_POINTS } from '@neusym/contract-tools';
import type { KitDefinition } from '@neusym/sdk';
import { EVALS_KIT, SUITE_NAME } from './constants.js';
import { createEvalsEvents } from './events.js';
import { createEvalsIntercepts } from './intercepts.js';
import { createEvalsPort } from './port.js';
import {
  compareEvalCosts,
  evaluateAnswerScorer,
  scoreExact,
  scoreRule,
  scoreTokenOverlap,
  scoreWithModelJudge,
  type ModelJudgeInput,
} from './scorers.js';
import {
  checkErrorsHandled,
  checkGroundedNumbers,
  extractNumericClaims,
  flattenSourceText,
  runDeterministicTurnChecks,
  type TurnCheckInput,
} from './turn-checks.js';
import type { EvalsRuntime, JudgeCacheEntry } from './types.js';

export type { ScoreOutcomeContext } from './scoring.js';
export { EVALS_KIT } from './constants.js';
export { scoreOutcome } from './scoring.js';

export {
  checkErrorsHandled,
  checkGroundedNumbers,
  compareEvalCosts,
  evaluateAnswerScorer,
  extractNumericClaims,
  flattenSourceText,
  runDeterministicTurnChecks,
  scoreExact,
  scoreRule,
  scoreTokenOverlap,
  scoreWithModelJudge,
  type ModelJudgeInput,
  type TurnCheckInput,
};

export const evalsKit: KitDefinition = {
  manifest: EVALS_KIT,
  contracts: {
    ports: [
      EVALS_CONTRACT,
      TASKS_CONTRACT,
      REDACTOR_CONTRACT,
      DIAGNOSTICS_CONTRACT,
      MODEL_CONTRACT,
      BUDGET_CONTRACT,
      ARTIFACTS_CONTRACT,
      SCHEDULER_CONTRACT,
      SKILLS_CONTRACT,
      RULES_CONTRACT,
      MODEL_ROUTER_CONTRACT,
      CONSTRAINTS_CONTRACT,
    ],
    points: [...TOOLS_POINTS, ...EXECUTOR_POINTS],
    events: [...EVALS_EVENTS, ...DIAGNOSTICS_EVENTS, ...TASKS_EVENTS],
  },
  create(handles, config) {
    const autoCaptureSuite = config.autoCaptureSuite as string;
    if (autoCaptureSuite !== '' && !SUITE_NAME.test(autoCaptureSuite)) {
      throw new Error(`evals autoCaptureSuite "${autoCaptureSuite}" must be empty or match ${SUITE_NAME}.`);
    }
    const maxRepeats = config.maxRepeats as number;
    const liveReadsOnMiss = config.liveReadsOnMiss as boolean;
    const recordLiveCalls = config.recordLiveCalls as boolean;
    const recordingRetentionDays = config.recordingRetentionDays as number;
    const judgeCooldownMs = config.judgeCooldownMs as number;
    const maxJudgeCallsPerRun = config.maxJudgeCallsPerRun as number;
    const judgeEstimatedCostPerCallUsd = config.judgeEstimatedCostPerCallUsd as number;
    const costRegressionRatio = config.costRegressionRatio as number;
    const autoCaptureScorerFeedback = config.autoCaptureScorerFeedback as boolean;
    const trialRole = (config.trialRole as string | undefined) ?? 'eval';
    if (!WORKER_ROLE_RE.test(trialRole)) {
      throw new Error(`evals trialRole "${trialRole}" must match ${WORKER_ROLE_RE}.`);
    }
    const verifyRole = (config.verifyRole as string | undefined) ?? 'verifier';
    if (!WORKER_ROLE_RE.test(verifyRole)) {
      throw new Error(`evals verifyRole "${verifyRole}" must match ${WORKER_ROLE_RE}.`);
    }
    const trialDeadlineMs = (config.trialDeadlineMs as number | undefined) ?? 3_600_000;
    /**
     * Judge verdicts for `judgeCooldownMs`, in this process only: the cooldown saves judge calls, and
     * a process that has not seen a verdict judges again (each run's call and cost caps still hold).
     */
    const judgeCache = new Map<string, JudgeCacheEntry>();
    /** Serializes per-run recording appends in-process so parallel tool batches never drop or race entries. */
    const recordingQueues = new Map<string, Promise<void>>();

    const rt: EvalsRuntime = {
      handles,
      autoCaptureSuite,
      maxRepeats,
      liveReadsOnMiss,
      recordLiveCalls,
      recordingRetentionDays,
      judgeCooldownMs,
      maxJudgeCallsPerRun,
      judgeEstimatedCostPerCallUsd,
      costRegressionRatio,
      autoCaptureScorerFeedback,
      trialRole,
      verifyRole,
      trialDeadlineMs,
      judgeCache,
      recordingQueues,
    };
    const port = createEvalsPort(rt);

    return {
      ports: { [EVALS_PORT]: port },
      intercepts: createEvalsIntercepts(rt),
      events: createEvalsEvents(rt),
    };
  },
};

export function createEvalsKit(): KitDefinition {
  return evalsKit;
}

export default evalsKit;
