import type { BlobsKitPort } from '@neusym/contract-blobs';
import type { BudgetPort } from '@neusym/contract-budget';
import type { AgentDefRecord, HarnessArtifactRef, StepTraceBlobRef } from '@neusym/contract-executor';
import type { ModelDriver, ModelMessage, ModelPrices } from '@neusym/contract-model';
import type { ModelRouterPort } from '@neusym/contract-model-router';
import type { RedactorPort } from '@neusym/contract-redactor';
import type {
  RunCheckpoint,
  RunRecord,
  RunUsageSummary,
  TaskRecord,
  TasksPort,
  ToolObservation,
} from '@neusym/contract-tasks';
import type { ToolsPort } from '@neusym/contract-tools';
import type { RuntimeContext } from '@neusym/sdk';
import { STATE_FORMAT } from './constants.js';
import type { HarnessRuntime, HarnessState, PendingTurn } from './types.js';

/**
 * One run of a task as `executeTask` drives it: the ports it calls and what the run is pinned to,
 * then the state it checkpoints, which its phases (context, tool calls, model calls, steps) change
 * in place.
 */
export interface RunLoop {
  readonly rt: HarnessRuntime;
  readonly ctx: RuntimeContext;
  readonly task: TaskRecord;
  readonly run: RunRecord;
  readonly model: ModelDriver;
  readonly modelRouter: ModelRouterPort | undefined;
  readonly tools: ToolsPort;
  readonly tasks: TasksPort;
  readonly budget: BudgetPort | undefined;
  readonly secrets: RedactorPort | undefined;
  readonly blobs: BlobsKitPort | undefined;
  /** The scope `budget` charges this task to (the same one its step guard checks). */
  readonly budgetScopeId: string;
  readonly pinnedAgentDef: AgentDefRecord | undefined;
  readonly pinnedReleaseId: string | undefined;
  readonly effectiveMaxSteps: number;
  /** The pinned agent definition's `toolAllowlist`, when it has one. */
  readonly allowedToolSet: ReadonlySet<string> | undefined;
  readonly traceId: string;

  step: number;
  readonly messages: ModelMessage[];
  readonly toolCallSignatures: string[];
  activeHarnessRefs: HarnessArtifactRef[];
  readonly stepTraceBlobs: StepTraceBlobRef[];
  readonly seenDeltaIds: string[];
  appliedSignalKey: string | undefined;
  tokenRequeues: HarnessState['tokenRequeues'];
  limitRequeues: HarnessState['limitRequeues'];
  completionRetries: number;
  pendingTurn: PendingTurn | undefined;
  tainted: boolean;
  readonly observations: ToolObservation[];
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCostUsd: number;
  totalModelCalls: number;
  readonly usedModelIds: string[];
  manifestId: string | undefined;
  /** What the run's model costs per token when no `model-router@1` is bound (set before the first step). */
  defaultModelPrices: ModelPrices | undefined;
  /**
   * How many input tokens the last call read beyond its estimate. The next estimate adds them, so
   * content the character count undercounts (ids, hashes) is reserved in full after one call.
   */
  inputUnderestimate: number;
}

export const addUsage = (
  loop: RunLoop,
  modelId: string,
  usage: { inputTokens: number; outputTokens: number; costUsd: number }
): void => {
  loop.totalInputTokens += usage.inputTokens;
  loop.totalOutputTokens += usage.outputTokens;
  loop.totalCostUsd += usage.costUsd;
  loop.totalModelCalls += 1;
  if (!loop.usedModelIds.includes(modelId)) loop.usedModelIds.push(modelId);
};

export const snapshot = (loop: RunLoop, finalAnswer?: string): RunCheckpoint => {
  const {
    traceId,
    messages,
    toolCallSignatures,
    activeHarnessRefs,
    stepTraceBlobs,
    seenDeltaIds,
    appliedSignalKey,
    tokenRequeues,
    limitRequeues,
    completionRetries,
    pendingTurn,
  } = loop;
  const state: HarnessState = {
    format: STATE_FORMAT,
    traceId,
    messages: finalAnswer === undefined ? [...messages] : [...messages, { role: 'assistant', content: finalAnswer }],
    toolCallSignatures: [...toolCallSignatures],
    ...(activeHarnessRefs.length > 0 ? { activeHarnessRefs: [...activeHarnessRefs] } : {}),
    ...(stepTraceBlobs.length > 0 ? { stepTraceBlobs: [...stepTraceBlobs] } : {}),
    ...(seenDeltaIds.length > 0 ? { seenDeltaIds: [...seenDeltaIds] } : {}),
    ...(appliedSignalKey !== undefined ? { appliedSignalKey } : {}),
    ...(tokenRequeues !== undefined ? { tokenRequeues } : {}),
    ...(limitRequeues !== undefined ? { limitRequeues } : {}),
    ...(completionRetries > 0 ? { completionRetries } : {}),
    ...(pendingTurn !== undefined ? { pendingTurn } : {}),
  };
  const usage: RunUsageSummary | undefined = loop.totalModelCalls > 0
    ? {
        inputTokens: loop.totalInputTokens,
        outputTokens: loop.totalOutputTokens,
        costUsd: Math.round(loop.totalCostUsd * 1e9) / 1e9,
        modelCalls: loop.totalModelCalls,
        modelIds: [...loop.usedModelIds],
      }
    : undefined;
  const { step, tainted, observations, manifestId, pinnedAgentDef, pinnedReleaseId } = loop;
  return {
    step,
    tainted,
    observations: [...observations],
    ...(usage !== undefined ? { usage } : {}),
    ...(manifestId !== undefined ? { manifestId } : {}),
    ...(pinnedAgentDef !== undefined ? { agentDefId: pinnedAgentDef.id } : {}),
    ...(pinnedReleaseId !== undefined ? { releaseId: pinnedReleaseId } : {}),
    executorState: state as unknown as Readonly<Record<string, unknown>>,
  };
};
