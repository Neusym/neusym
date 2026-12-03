import { modelCallAllowance } from '@neusym/contract-budget';
import type { ModelResponse } from '@neusym/contract-model';
import type { ModelRouteDecision } from '@neusym/contract-model-router';
import type { RuntimeContext } from '@neusym/sdk';
import type { RunLoop } from './run-loop.js';
import type { StepPricing } from './types.js';

/**
 * §7 #13: what the run's model costs per token lets a budget reserve each call's cost. When
 * `model-router@1` is bound with multiple fallback candidates, reserve at the worst-case rate
 * across the candidate chain so failover to a pricier fallback never overshoots `maxCostUsd`.
 * A driver that answers `pricing` but knows no price for a model would report its calls at $0,
 * so a cost cap could never stop them: such a step is `unpriced`, and a budget with maxCostUsd
 * refuses it. A driver without `pricing` cannot say, and its steps are not marked.
 */
export const pricingForStep = async (loop: RunLoop, stepCtx: RuntimeContext, route?: ModelRouteDecision): Promise<StepPricing> => {
  const { model, modelRouter, pinnedAgentDef } = loop;
  if (!model.pricing) return { unpriced: false };
  if (!modelRouter) {
    return loop.defaultModelPrices !== undefined ? { prices: loop.defaultModelPrices, unpriced: false } : { unpriced: true };
  }
  const candidates = route && route.candidates.length > 0 ? route.candidates : [pinnedAgentDef?.model];
  let maxInput: number | undefined;
  let maxOutput: number | undefined;
  let unpriced = false;
  for (const candidate of candidates) {
    const p = await model.pricing(stepCtx, candidate);
    // A fallback without a price could spend without bound once the chain fails over to it.
    if (!p) {
      unpriced = true;
      continue;
    }
    maxInput = maxInput === undefined ? p.inputUsdPerToken : Math.max(maxInput, p.inputUsdPerToken);
    maxOutput = maxOutput === undefined ? p.outputUsdPerToken : Math.max(maxOutput, p.outputUsdPerToken);
  }
  return maxInput !== undefined && maxOutput !== undefined
    ? { prices: { inputUsdPerToken: maxInput, outputUsdPerToken: maxOutput }, unpriced }
    : { unpriced: true };
};

export const unmetReason = (route: ModelRouteDecision): string =>
  `No model on route "${route.routeId}" meets this call's requirements (${(route.unmetRequirements ?? []).join(', ')}).`;

export const selectStepRoute = async (
  loop: RunLoop,
  stepCtx: RuntimeContext,
  opts: { synthesis?: boolean; requireTools: boolean; requireJsonSchema: boolean; estimatedInputTokens?: number }
): Promise<ModelRouteDecision | undefined> => {
  const { modelRouter, pinnedAgentDef } = loop;
  if (!modelRouter) return undefined;
  return modelRouter.selectRoute(stepCtx, {
    ...(pinnedAgentDef?.model !== undefined ? { requestedModel: pinnedAgentDef.model } : {}),
    step: loop.step,
    ...(opts.synthesis ? { synthesis: true } : {}),
    requireTools: opts.requireTools,
    requireJsonSchema: opts.requireJsonSchema,
    ...(opts.estimatedInputTokens !== undefined ? { estimatedInputTokens: opts.estimatedInputTokens } : {}),
  });
};

/**
 * Records how many input tokens the call read beyond `rawEstimate`, for the next estimate to add
 * (`RunLoop.inputUnderestimate`).
 */
export const calibrateInputEstimate = (loop: RunLoop, rawEstimate: number, response: ModelResponse): void => {
  // A driver that reports no input tokens says nothing about the estimate.
  if (response.usage.inputTokens > 0) loop.inputUnderestimate = Math.max(0, response.usage.inputTokens - rawEstimate);
};

/**
 * Output tokens this step's model call may ask for: the output part of what the step guard
 * reserved for it, else what the scope has neither used nor reserved for other runs' calls.
 */
export const remainingTokenAllowance = async (loop: RunLoop, stepCtx: RuntimeContext): Promise<number | undefined> => {
  const { budget, budgetScopeId, run } = loop;
  const ledger = budget ? await budget.getScopeBudget(stepCtx, budgetScopeId) : undefined;
  return ledger ? modelCallAllowance(ledger, run.id, loop.step) : undefined;
};

/**
 * How many tokens of context a step may send: three quarters of the model's context window, capped
 * by the configured `maxContextTokens`, or either alone.
 */
export const resolveContextTokenBudget = async (loop: RunLoop, stepCtx: RuntimeContext): Promise<number | undefined> => {
  const { model, pinnedAgentDef } = loop;
  const { configuredMaxContextTokens } = loop.rt;
  let derived: number | undefined;
  if (model.describeModel) {
    const desc = await model.describeModel(stepCtx, pinnedAgentDef?.model);
    if (desc?.contextWindow !== undefined && desc.contextWindow > 0) {
      derived = Math.floor(desc.contextWindow * 0.75);
    }
  }
  if (configuredMaxContextTokens > 0) {
    return derived !== undefined ? Math.min(configuredMaxContextTokens, derived) : configuredMaxContextTokens;
  }
  return derived;
};
