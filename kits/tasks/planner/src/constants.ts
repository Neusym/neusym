import { STEP_OUTPUT_REF_KEY, type PlanStatus } from '@neusym/contract-planner';
import type { KitManifest } from '@neusym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const PLANNER_KIT: KitManifest = kitJson as KitManifest;

export const PLANS_COLLECTION = 'plans' as const;
/**
 * One document per goal (id: the goal id) naming its latest plan. Every createPlan writes it against
 * the version it read, so of two concurrent createPlan calls for a goal only one commits.
 */
export const PLAN_GOAL_CLAIMS_COLLECTION = 'plan_goal_claims' as const;
export const MAX_CAS_RETRIES = 6;
/** The most attempts a step's `retry` may allow. */
export const MAX_STEP_ATTEMPTS = 10;
/**
 * Longest halt reason carried into a retried step's context. The retry limits only stop runaway
 * text: what a rerun step is not told (the reviewers' findings, most often) it cannot fix, and the
 * step reruns again.
 */
export const MAX_RETRY_REASON_CHARS = 20_000;
/** Longest diagnostic artifact excerpt carried into a retried step's tainted context (and a fan-out item's value). */
export const MAX_RETRY_DETAIL_CHARS = 40_000;
/** Largest diagnostic artifact read when building retry context (above the largest review findings document). */
export const MAX_RETRY_ARTIFACT_BYTES = 2_621_440;
export const TREE_DELTA_CONTENT_TYPE = 'application/vnd.neusym.tree-delta+json';

export const VALID_PLAN_STATUSES: readonly PlanStatus[] = ['active', 'completed', 'paused', 'cancelled'];
export const POLICY_SOURCE = 'policy' as const;
export const PLAN_CONTEXT_KIND = 'plan' as const;

export const STEP_OUTPUT_REF_FIELDS = new Set([STEP_OUTPUT_REF_KEY, 'select', 'contentType', 'kind', 'key', 'path', 'attempt', 'orElse']);
