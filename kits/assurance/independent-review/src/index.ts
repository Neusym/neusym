import { ARTIFACTS_CONTRACT } from '@neusym/contract-artifacts';
import { CONVERGENCE_CONTRACT } from '@neusym/contract-convergence';
import { DELEGATION_CONTRACT } from '@neusym/contract-delegation';
import { DIAGNOSTICS_CONTRACT } from '@neusym/contract-diagnostics';
import { EXECUTOR_CONTRACT } from '@neusym/contract-executor';
import { GOALS_CONTRACT } from '@neusym/contract-goals';
import { NOTIFIER_CONTRACT } from '@neusym/contract-notifier';
import { REDACTOR_CONTRACT } from '@neusym/contract-redactor';
import { REVIEW_CONTRACT, REVIEW_EVENTS, REVIEW_PORT, type ReviewQuorumMode } from '@neusym/contract-review';
import { SCHEDULER_CONTRACT } from '@neusym/contract-scheduler';
import { TASKS_CONTRACT, TASKS_EVENTS, TASKS_POINTS } from '@neusym/contract-tasks';
import { TOOLS_CONTRACT, TOOLS_POINTS } from '@neusym/contract-tools';
import type { KitDefinition } from '@neusym/sdk';
import { DEFAULT_NO_RETRY_HALT_CODES, INDEPENDENT_REVIEW_KIT, MAX_REVIEWER_RETRIES, STOPPED_HALT_CODES } from './constants.js';
import { createIndependentReviewEvents } from './events.js';
import { createIndependentReviewGuards } from './guards.js';
import { createReviewPort } from './port.js';
import { registerIndependentReviewTools } from './tools.js';
import type { IndependentReviewRuntime } from './types.js';

export { INDEPENDENT_REVIEW_KIT } from './constants.js';

export const independentReviewKit: KitDefinition = {
  manifest: INDEPENDENT_REVIEW_KIT,
  contracts: {
    ports: [
      REVIEW_CONTRACT,
      TASKS_CONTRACT,
      ARTIFACTS_CONTRACT,
      DELEGATION_CONTRACT,
      EXECUTOR_CONTRACT,
      NOTIFIER_CONTRACT,
      TOOLS_CONTRACT,
      DIAGNOSTICS_CONTRACT,
      CONVERGENCE_CONTRACT,
      GOALS_CONTRACT,
      SCHEDULER_CONTRACT,
      REDACTOR_CONTRACT,
    ],
    points: [...TASKS_POINTS, ...TOOLS_POINTS],
    events: [...REVIEW_EVENTS, ...TASKS_EVENTS],
  },
  create(handles, config) {
    const defaultReviewerCount = Math.min(5, Math.max(1, (config.defaultReviewerCount as number | undefined) ?? 2));
    const quorumMode: ReviewQuorumMode =
      config.quorumMode === 'majority' || config.quorumMode === 'threshold' ? config.quorumMode : 'unanimous';
    const minApproveCount =
      typeof config.minApproveCount === 'number' && Number.isInteger(config.minApproveCount) && config.minApproveCount >= 1
        ? config.minApproveCount
        : undefined;
    const requireDistinctAgentDefs = config.requireDistinctAgentDefs === true;
    const requireDistinctModels = config.requireDistinctModels === true;
    const reviewTimeoutMs =
      typeof config.reviewTimeoutMs === 'number' && Number.isFinite(config.reviewTimeoutMs) && config.reviewTimeoutMs > 0
        ? Math.floor(config.reviewTimeoutMs)
        : 0;
    const reviewerRetries =
      typeof config.reviewerRetries === 'number' && Number.isInteger(config.reviewerRetries)
        ? Math.min(MAX_REVIEWER_RETRIES, Math.max(0, config.reviewerRetries))
        : 1;
    const noRetryEntries = Array.isArray(config.noRetryHaltCodes)
      ? (config.noRetryHaltCodes as unknown[]).filter((c): c is string => typeof c === 'string' && c.trim().length > 0).map((c) => c.trim())
      : DEFAULT_NO_RETRY_HALT_CODES;
    const noRetryExact = new Set(noRetryEntries.filter((c) => !c.endsWith('*')));
    const noRetryPrefixes = noRetryEntries.filter((c) => c.endsWith('*')).map((c) => c.slice(0, -1));
    const isNoRetryHaltCode = (haltCode: string | undefined): boolean =>
      haltCode !== undefined &&
      (STOPPED_HALT_CODES.has(haltCode) || noRetryExact.has(haltCode) || noRetryPrefixes.some((p) => haltCode.startsWith(p)));
    const onMissingVerdict = config.onMissingVerdict === 'reject' ? 'reject' : 'escalate';
    const saveApprovedFindings = config.saveFindings === 'always';
    const reviewerRole =
      typeof config.reviewerRole === 'string' && config.reviewerRole.trim().length > 0
        ? config.reviewerRole.trim()
        : undefined;
    const reviewerAgentDefIds = Array.isArray(config.reviewerAgentDefIds)
      ? (config.reviewerAgentDefIds as readonly string[]).map((s) => s.trim()).filter(Boolean)
      : [];
    const reviewerAgentDefNames = Array.isArray(config.reviewerAgentDefNames)
      ? (config.reviewerAgentDefNames as readonly string[]).map((s) => s.trim()).filter(Boolean)
      : [];
    if (reviewerAgentDefIds.length > 0 && reviewerAgentDefNames.length > 0) {
      throw new Error('independent-review: configure reviewerAgentDefIds or reviewerAgentDefNames, not both.');
    }
    const defaultArbiterId =
      typeof config.defaultArbiterId === 'string' && config.defaultArbiterId.trim().length > 0
        ? config.defaultArbiterId.trim()
        : undefined;
    const enforceOnTaskComplete = config.enforceOnTaskComplete === true;
    const requireReviewForTools = new Set<string>(
      (config.requireReviewForTools as readonly string[] | undefined) ?? []
    );

    const rt: IndependentReviewRuntime = {
      handles,
      defaultReviewerCount,
      quorumMode,
      minApproveCount,
      requireDistinctAgentDefs,
      requireDistinctModels,
      reviewTimeoutMs,
      reviewerRetries,
      isNoRetryHaltCode,
      onMissingVerdict,
      saveApprovedFindings,
      reviewerRole,
      reviewerAgentDefIds,
      reviewerAgentDefNames,
      defaultArbiterId,
      enforceOnTaskComplete,
      requireReviewForTools,
    };
    const reviewPort = createReviewPort(rt);

    return {
      ports: {
        [REVIEW_PORT]: reviewPort,
      },
      start() {
        return registerIndependentReviewTools(rt, reviewPort);
      },
      guards: createIndependentReviewGuards(rt),
      events: createIndependentReviewEvents(rt),
    };
  },
};

export function createIndependentReviewKit(): KitDefinition {
  return independentReviewKit;
}

export default independentReviewKit;
