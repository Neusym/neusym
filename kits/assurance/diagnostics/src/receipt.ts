import type { RunCategory, RunSummary } from '@neusym/contract-diagnostics';

export const DEFAULT_RUN_BUDGET_USD = 1.0;

export interface RunReceipt {
  readonly runId: string;
  readonly taskId?: string;
  readonly status: string;
  readonly category: RunCategory;
  readonly steps: number;
  readonly modelCalls: number;
  readonly modelErrors: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly estimatedCostUsd: number;
  readonly chargedCostUsd?: number;
  readonly totalCostUsd: number;
  readonly costSource: 'charged' | 'estimated';
  readonly toolCalls: number;
  readonly toolFailures: number;
  readonly refusals: number;
  readonly manifestId?: string;
  readonly budgetUsd: number;
  readonly underBudget: boolean;
}

export interface BuildRunReceiptOptions {
  /** Actual platform/provider charge in USD when available; replaces `estimatedCostUsd` in `totalCostUsd`. */
  readonly chargedCostUsd?: number;
  /** Per-run cost ceiling in USD for the `under_budget` check (default $1.00). */
  readonly budgetUsd?: number;
}

/**
 * Builds a structured turn/run receipt from a `RunSummary`, distinguishing list-price estimated
 * cost from actual charged cost and verifying the per-run budget ceiling.
 */
export function buildRunReceipt(
  summary: RunSummary,
  options: BuildRunReceiptOptions = {}
): RunReceipt {
  const estimatedCostUsd = summary.costUsd;
  const hasCharged =
    options.chargedCostUsd !== undefined &&
    Number.isFinite(options.chargedCostUsd) &&
    options.chargedCostUsd >= 0;
  const totalCostUsd = hasCharged ? options.chargedCostUsd! : estimatedCostUsd;
  const budgetUsd =
    options.budgetUsd !== undefined && Number.isFinite(options.budgetUsd) && options.budgetUsd >= 0
      ? options.budgetUsd
      : DEFAULT_RUN_BUDGET_USD;

  return {
    runId: summary.runId,
    ...(summary.taskId !== undefined ? { taskId: summary.taskId } : {}),
    status: summary.status,
    category: summary.category,
    steps: summary.steps,
    modelCalls: summary.modelCalls,
    modelErrors: summary.modelErrors,
    inputTokens: summary.inputTokens,
    outputTokens: summary.outputTokens,
    totalTokens: summary.inputTokens + summary.outputTokens,
    estimatedCostUsd,
    ...(hasCharged ? { chargedCostUsd: options.chargedCostUsd } : {}),
    totalCostUsd,
    costSource: hasCharged ? 'charged' : 'estimated',
    toolCalls: summary.toolCalls,
    toolFailures: summary.toolFailures,
    refusals: summary.refusals,
    ...(summary.manifestId !== undefined ? { manifestId: summary.manifestId } : {}),
    budgetUsd,
    underBudget: totalCostUsd <= budgetUsd,
  };
}

/** Formats a `RunReceipt` into a single-line operator summary chip. */
export function formatRunReceiptLine(receipt: RunReceipt): string {
  const cost = `$${receipt.totalCostUsd.toFixed(4)} (${receipt.costSource})`;
  const tokens = `${receipt.totalTokens} tok (${receipt.inputTokens} in / ${receipt.outputTokens} out)`;
  const tools =
    receipt.toolFailures > 0
      ? `${receipt.toolCalls} tool(s) (${receipt.toolFailures} failed)`
      : `${receipt.toolCalls} tool(s)`;
  const budgetChip = receipt.underBudget
    ? 'under_budget: pass'
    : `under_budget: fail (>$${receipt.budgetUsd.toFixed(2)})`;
  return `receipt: ${cost} · ${tokens} · ${receipt.steps} step(s) · ${tools} · ${budgetChip}`;
}
