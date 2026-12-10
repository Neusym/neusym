import { countableModelUsage } from '@neusym/contract-budget';
import type { CliHarnessEvent } from '@neusym/contract-cli-harness';
import {
  EVENT_AGENT_TOOL_CALLED,
  EVENT_MODEL_CALLED,
  type AgentToolCalledPayload,
  type ModelCalledPayload,
} from '@neusym/contract-executor';
import { addUsage, type CliRun } from './cli-run.js';
import { CLI_ERROR_SPAN, CLI_EXECUTOR_KIT, CLI_TOOL_CALL_SPAN, MAX_SPAN_TEXT_CHARS } from './constants.js';

export interface CliEventScope {
  /** The budget scope the run's model usage is charged to. */
  readonly budgetScopeId: string;
  /** The claim the CLI process runs under: a fresh process restarts its event `seq` at 1. */
  readonly claimEpoch: number;
  /** Whether the context's capture level keeps content (tool summaries, error messages). */
  readonly allowContent: boolean;
  readonly redact: (text: string) => string;
}

/**
 * Handles the events the CLI reports while it runs: a tool call becomes a span and an
 * `agent.tool_called` event, an error a span, and a usage observation is counted once, published as
 * `model.called` and charged to the budget (unless an external proxy bills it).
 */
export const createEventHandler = (
  cliRun: CliRun,
  { budgetScopeId, claimEpoch, allowContent, redact }: CliEventScope
): ((ev: CliHarnessEvent) => Promise<void>) => {
  const { ctx, task, run, budget, step, manifestId, pinnedAgentDef, pinnedReleaseId } = cliRun;
  const { handles, adapter, externalProxyBilling } = cliRun.rt;
  return async (ev: CliHarnessEvent): Promise<void> => {
    if (ev.kind === 'tool_call') {
      await handles.withSpan(ctx, CLI_TOOL_CALL_SPAN, async (span) => {
        span.setAttributes({
          seq: ev.seq,
          toolName: ev.toolName,
          ...(ev.exitCode !== undefined ? { exitCode: ev.exitCode } : {}),
          ...(ev.durationMs !== undefined ? { durationMs: ev.durationMs } : {}),
          ...(allowContent && ev.summary !== undefined
            ? { summary: redact(ev.summary).slice(0, MAX_SPAN_TEXT_CHARS) }
            : {}),
        });
      });
      // Diagnostics counts tool calls from events: the agent's own tools never pass tools@1.
      const toolPayload: AgentToolCalledPayload = {
        taskId: task.id,
        runId: run.id,
        ...(task.goalId !== undefined ? { goalId: task.goalId } : {}),
        ...(task.scopeId !== undefined ? { scopeId: task.scopeId } : {}),
        adapter,
        toolName: ev.toolName,
        status: ev.exitCode === undefined || ev.exitCode === 0 ? 'ok' : 'error',
        ...(ev.exitCode !== undefined ? { exitCode: ev.exitCode } : {}),
        ...(ev.durationMs !== undefined ? { durationMs: ev.durationMs } : {}),
        step,
      };
      if (cliRun.cliToolCalls.length < 200) {
        cliRun.cliToolCalls.push({
          toolName: redact(ev.toolName).slice(0, 128),
          status: toolPayload.status,
          ...(ev.exitCode !== undefined ? { exitCode: ev.exitCode } : {}),
          ...(ev.durationMs !== undefined ? { durationMs: ev.durationMs } : {}),
          step,
        });
      }
      await handles.storeFor(ctx).commit({
        events: [{ type: EVENT_AGENT_TOOL_CALLED, source: CLI_EXECUTOR_KIT.id, traceId: ctx.traceId, payload: toolPayload }],
      });
      return;
    }
    if (ev.kind === 'error') {
      await handles.withSpan(ctx, CLI_ERROR_SPAN, async (span) => {
        span.setAttributes({
          seq: ev.seq,
          code: ev.code,
          ...(allowContent ? { message: redact(ev.message).slice(0, MAX_SPAN_TEXT_CHARS) } : {}),
        });
        span.setError(ev.code);
      });
      return;
    }
    if (ev.kind === 'usage_observation') {
      const counted = countableModelUsage({
        inputTokens: ev.inputTokens ?? 0,
        outputTokens: ev.outputTokens ?? 0,
        costUsd: ev.costUsd ?? 0,
      });
      // Every claim starts a fresh CLI process whose seq restarts at 1, so the claim epoch is part
      // of the key: a replayed event within one claim is charged once, a retry or takeover again.
      const usageKey = `${run.id}:${claimEpoch}:${ev.seq}`;
      const modelId = ev.modelId ?? pinnedAgentDef?.model ?? `cli-harness:${adapter}`;
      addUsage(cliRun, modelId, counted, usageKey);

      const payload: ModelCalledPayload = {
        taskId: task.id,
        runId: run.id,
        ...(task.goalId !== undefined ? { goalId: task.goalId } : {}),
        ...(task.scopeId !== undefined ? { scopeId: task.scopeId } : {}),
        modelId,
        inputTokens: counted.inputTokens,
        outputTokens: counted.outputTokens,
        costUsd: counted.costUsd,
        usageKey,
        status: 'ok',
        step,
        durationMs: 0,
        manifestId,
        ...(pinnedAgentDef !== undefined ? { agentDefId: pinnedAgentDef.id } : {}),
        ...(pinnedReleaseId !== undefined ? { releaseId: pinnedReleaseId } : {}),
        ...(externalProxyBilling ? { billingDelegated: true } : {}),
      };
      try {
        await handles.storeFor(ctx).commit({
          events: [{ type: EVENT_MODEL_CALLED, source: CLI_EXECUTOR_KIT.id, traceId: ctx.traceId, payload }],
        });
      } finally {
        if (!externalProxyBilling) {
          await budget?.recordModelUsage(ctx, budgetScopeId, counted, usageKey);
        }
      }
    }
  };
};
