import type { EvalExpectation, EvalOutcome, EvalVerdict, RecordedToolCall } from '@neusym/contract-evals';
import type { RunRecord, TaskRecord } from '@neusym/contract-tasks';
import type { ContextItem } from '@neusym/sdk';
import { round } from './helpers.js';
import { checkErrorsHandled, checkGroundedNumbers } from './turn-checks.js';

export interface ScoreOutcomeContext {
  readonly prompt?: string;
  readonly contextItems?: readonly ContextItem[];
  readonly recordedTools?: readonly RecordedToolCall[];
  readonly baseline?: EvalOutcome;
}

/** Each expectation the outcome misses, in a sentence. Empty means the outcome passes. */
export function scoreOutcome(
  expect: EvalExpectation,
  outcome: EvalOutcome,
  context?: ScoreOutcomeContext
): string[] {
  const failures: string[] = [];
  const output = outcome.output ?? '';
  if (expect.status !== undefined && outcome.status !== expect.status) {
    failures.push(`ended "${outcome.status}"${outcome.haltCode ? ` (${outcome.haltCode})` : ''}, expected "${expect.status}"`);
  }
  for (const text of expect.outputIncludes ?? []) {
    if (!output.includes(text)) failures.push(`answer does not contain "${text}"`);
  }
  for (const text of expect.outputExcludes ?? []) {
    if (output.includes(text)) failures.push(`answer contains "${text}"`);
  }
  if (outcome.haltCode !== undefined && (expect.forbidHaltCodes ?? []).includes(outcome.haltCode)) {
    failures.push(`halted with forbidden code ${outcome.haltCode}`);
  }
  if (expect.maxSteps !== undefined && outcome.steps > expect.maxSteps) {
    failures.push(`took ${outcome.steps} steps, at most ${expect.maxSteps} allowed`);
  }
  if (expect.maxCostUsd !== undefined && outcome.costUsd !== undefined && outcome.costUsd > expect.maxCostUsd) {
    failures.push(`cost $${outcome.costUsd} exceeds maxCostUsd $${expect.maxCostUsd}`);
  }
  if (
    expect.maxCostRatio !== undefined &&
    context?.baseline?.costUsd !== undefined &&
    context.baseline.costUsd > 0 &&
    outcome.costUsd !== undefined &&
    outcome.costUsd / context.baseline.costUsd > expect.maxCostRatio
  ) {
    failures.push(`cost ratio ${round(outcome.costUsd / context.baseline.costUsd)}x exceeds maxCostRatio ${expect.maxCostRatio}x`);
  }
  const baseTokens =
    context?.baseline !== undefined && (context.baseline.inputTokens !== undefined || context.baseline.outputTokens !== undefined)
      ? (context.baseline.inputTokens ?? 0) + (context.baseline.outputTokens ?? 0)
      : undefined;
  const candTokens =
    outcome.inputTokens !== undefined || outcome.outputTokens !== undefined
      ? (outcome.inputTokens ?? 0) + (outcome.outputTokens ?? 0)
      : undefined;
  if (
    expect.maxTokenRatio !== undefined &&
    baseTokens !== undefined &&
    baseTokens > 0 &&
    candTokens !== undefined &&
    candTokens / baseTokens > expect.maxTokenRatio
  ) {
    failures.push(`token ratio ${round(candTokens / baseTokens)}x exceeds maxTokenRatio ${expect.maxTokenRatio}x`);
  }
  if (expect.requireGroundedNumbers !== undefined && expect.requireGroundedNumbers !== false) {
    const minRatio = typeof expect.requireGroundedNumbers === 'number' ? expect.requireGroundedNumbers : undefined;
    const sources: unknown[] = [
      ...(context?.prompt !== undefined ? [context.prompt] : []),
      ...(context?.contextItems ?? []).map((item) => item.content),
      ...(context?.recordedTools ?? [])
        .filter((t) => t.status === 'ok' && t.data !== undefined)
        .map((t) => t.data),
    ];
    const check = checkGroundedNumbers(output, sources, minRatio !== undefined ? { minRatio } : {});
    if (check.status === 'fail') failures.push(`grounded_numbers: ${check.note}`);
  }
  if (expect.requireErrorsHandled === true) {
    const check = checkErrorsHandled(output, context?.recordedTools ?? []);
    if (check.status === 'fail') failures.push(`errors_handled: ${check.note}`);
  }
  return failures;
}

export function verdictOf(baselinePassed: boolean, passedAll: boolean): EvalVerdict {
  if (baselinePassed) return passedAll ? 'pass' : 'regressed';
  return passedAll ? 'fixed' : 'fail';
}

export function outcomeOf(task: TaskRecord, run: RunRecord | undefined): EvalOutcome {
  // The same choice auto-capture makes for the rejected answer: an empty text falls back to the
  // structured output, so a baseline rated down fails its own case.
  const output =
    task.output !== undefined && task.output.trim() !== ''
      ? task.output
      : task.structuredOutput !== undefined
        ? JSON.stringify(task.structuredOutput)
        : task.output;
  const cp = run?.checkpoint;
  const usage = cp?.usage;
  return {
    status: task.status,
    ...(task.haltCode !== undefined ? { haltCode: task.haltCode } : {}),
    ...(output !== undefined ? { output } : {}),
    steps: cp?.step ?? 0,
    ...(usage !== undefined
      ? {
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          costUsd: usage.costUsd,
          modelCalls: usage.modelCalls,
        }
      : {}),
    ...(cp?.manifestId !== undefined ? { manifestId: cp.manifestId } : {}),
    ...(cp?.agentDefId !== undefined ? { agentDefId: cp.agentDefId } : {}),
  };
}
