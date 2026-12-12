import { HALT_LEASE_LOST } from '@neusym/contract-executor';
import { stripJsonCodeFence, type ModelRequest, type ModelResponse } from '@neusym/contract-model';
import { CODE_MODEL_ROUTE_REQUIREMENTS_UNMET } from '@neusym/contract-model-router';
import { TERMINAL_TASK_STATUSES, type RunCheckpoint, type TaskRecord } from '@neusym/contract-tasks';
import { validateJsonValue, type ActiveSpan } from '@neusym/sdk';
import { hydrateMessagesForModel } from './attachments.js';
import { estimateInputTokens } from './estimate.js';
import { callModel } from './model-call.js';
import { snapshot, type RunLoop } from './run-loop.js';
import { checkStep, failStep, persistUsageCheckpointBestEffort } from './step-guard.js';
import {
  pricingForStep,
  remainingTokenAllowance,
  resolveContextTokenBudget,
  selectStepRoute,
  unmetReason,
} from './step-model.js';
import { buildSynthesisMessages } from './synthesis.js';
import { requeueForModelLimit, waitForKnownModelLimit } from './provider-limit.js';

/**
 * The one tools-off step a run takes after reaching its step limit when `synthesizeOnMaxSteps` is
 * on: the model summarizes the run's findings into a final answer, under the same step guards and
 * completion gates as any step. Returns the task when that answer completed it (or the step was
 * refused or failed), or nothing when the run should halt with `MAX_STEPS_EXCEEDED`.
 */
export const synthesizeAnswer = async (loop: RunLoop, span: ActiveSpan): Promise<TaskRecord | undefined> => {
  const { task, tasks } = loop;
  const { maxSeenToolChars, keepRecentTurns } = loop.rt;
  const stepCtx = span.ctx;
  const maxContextTokens = await resolveContextTokenBudget(loop, stepCtx);
  const hydratedSynth = await hydrateMessagesForModel(
    loop,
    stepCtx,
    buildSynthesisMessages(loop.messages, maxSeenToolChars, {
      ...(maxContextTokens !== undefined ? { maxContextTokens } : {}),
      keepRecentTurns,
    })
  );
  if (!hydratedSynth.ok) {
    return failStep(loop, span, hydratedSynth.haltCode, hydratedSynth.haltReason);
  }
  const request: ModelRequest = {
    messages: hydratedSynth.messages,
    ...(task.outputSchema ? { responseSchema: task.outputSchema as Record<string, unknown> } : {}),
  };
  const synthEstimate = estimateInputTokens(request) + loop.inputUnderestimate;
  const synthRoute = await selectStepRoute(loop, stepCtx, {
    synthesis: true,
    requireTools: false,
    requireJsonSchema: task.outputSchema !== undefined,
    estimatedInputTokens: synthEstimate,
  });
  if (synthRoute?.unmetRequirements?.length) {
    return failStep(loop, span, CODE_MODEL_ROUTE_REQUIREMENTS_UNMET, unmetReason(synthRoute));
  }
  const synthPrices = await pricingForStep(loop, stepCtx, synthRoute);
  // review #48: the synthesis step is a step: token contention requeues it like any other.
  // A provider limit another run met on this model driver still holds: wait it out, call nothing.
  const heldBack = await waitForKnownModelLimit(loop, span);
  if (heldBack) return heldBack;
  const refused = await checkStep(loop, span, synthEstimate, synthPrices);
  if (refused) return refused;
  const maxTokens = await remainingTokenAllowance(loop, stepCtx);
  let response: ModelResponse;
  try {
    response = await callModel(
      loop,
      stepCtx,
      { ...request, ...(maxTokens !== undefined ? { maxTokens } : {}) },
      synthRoute
    );
  } catch (err) {
    const wKind = (err as { watchdogKind?: unknown } | null)?.watchdogKind;
    if (wKind === 'lease_lost') {
      span.setAttributes({ outcome: 'lease_lost', code: HALT_LEASE_LOST });
      span.setError(HALT_LEASE_LOST);
      throw Object.assign(new Error(err instanceof Error ? err.message : 'Run lease lost.'), {
        code: HALT_LEASE_LOST,
      });
    }
    // A provider's limit: the run waits in the queue for the reset instead of failing.
    const limited = await requeueForModelLimit(loop, span, err);
    if (limited) return limited;
    if (wKind === 'kill_switch' || wKind === 'budget') {
      const haltCode = (err as { code?: string }).code ?? 'WATCHDOG_ABORT';
      const haltReason = err instanceof Error ? err.message : String(err);
      await persistUsageCheckpointBestEffort(loop, stepCtx);
      span.setAttributes({ outcome: 'halted', code: haltCode });
      span.setError(haltCode);
      return tasks.transitionTask(stepCtx, task.id, 'halted', { haltCode, haltReason });
    }
    throw err;
  }
  // review #48: a summary cut off at the token limit is a truncated answer, as in any step.
  if (response.finishReason === 'length') {
    return failStep(loop, 
      span,
      'MODEL_OUTPUT_TRUNCATED',
      `Model "${response.modelId}" stopped at its token limit while synthesizing the final answer; the truncated summary was discarded.`
    );
  }
  if (response.toolCalls.length > 0) {
    span.setAttributes({ outcome: 'synthesis_discarded' });
    return undefined;
  }
  const text = response.text ?? '';
  if (text.trim().length === 0 && response.structured === undefined) {
    span.setAttributes({ outcome: 'synthesis_empty' });
    return undefined;
  }
  let structuredOutput = response.structured;
  if (task.outputSchema) {
    if (structuredOutput === undefined && text.trim().length > 0) {
      try {
        structuredOutput = JSON.parse(stripJsonCodeFence(text));
      } catch {
        // Invalid JSON falls back to HALT_MAX_STEPS_EXCEEDED below.
      }
    }
    const errors =
      structuredOutput === undefined
        ? ['$: the reply carried no JSON output.']
        : validateJsonValue(task.outputSchema, structuredOutput);
    if (errors.length > 0) {
      span.setAttributes({ outcome: 'synthesis_schema_invalid' });
      return undefined;
    }
  }
  const evidenceIds = loop.observations.filter((o) => o.status === 'ok').map((o) => o.id);
  const finalCheckpoint: RunCheckpoint = { ...snapshot(loop, text), step: loop.step + 1 };
  const completion = await tasks.completeTask(stepCtx, task.id, {
    output: response.text,
    structuredOutput,
    evidenceIds,
    finalCheckpoint,
  });
  if (
    completion.completed ||
    TERMINAL_TASK_STATUSES.has(completion.task.status) ||
    completion.task.status === 'reconciling'
  ) {
    span.setAttributes({ outcome: completion.completed ? 'synthesized' : completion.task.status });
    return completion.task;
  }
  return undefined;
};
