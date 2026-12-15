import type { BlackboardPort, PathLease } from '@neusym/contract-blackboard';
import { countableModelUsage, type BudgetPort } from '@neusym/contract-budget';
import type {
  AgentDefRecord,
  HarnessArtifactRef,
  RedactedCliLiveUpdate,
  RedactedCliReplyFollowUp,
  RedactedCliToolCall,
} from '@neusym/contract-executor';
import type {
  RunCheckpoint,
  RunRecord,
  RunUsageSummary,
  TaskRecord,
  TasksPort,
  ToolObservation,
} from '@neusym/contract-tasks';
import { compareText, type RuntimeContext } from '@neusym/sdk';
import { STATE_FORMAT } from './constants.js';
import type { CliExecutorRuntime, CliExecutorState, WatchdogAbortReason } from './types.js';

/**
 * One run of a task as `executeTask` drives it: the ports it calls and what the run is pinned to,
 * then what it checkpoints and holds, which its phases (step guard, lease, watchdog, usage events)
 * change in place.
 */
export interface CliRun {
  readonly rt: CliExecutorRuntime;
  readonly ctx: RuntimeContext;
  readonly task: TaskRecord;
  readonly run: RunRecord;
  readonly tasks: TasksPort;
  readonly budget: BudgetPort | undefined;
  readonly blackboard: BlackboardPort | undefined;
  readonly pinnedAgentDef: AgentDefRecord | undefined;
  readonly pinnedReleaseId: string | undefined;
  readonly manifestId: string;
  /** A CLI run is one step: the step it runs. */
  readonly step: number;
  readonly traceId: string;
  readonly observations: readonly ToolObservation[];

  baseDigestSha256: string | undefined;
  activeHarnessRefs: HarnessArtifactRef[];
  readonly cliToolCalls: RedactedCliToolCall[];
  /** What live updates sent into the agent's running turn, kept on the checkpoint and in the trajectory. */
  readonly liveUpdates: RedactedCliLiveUpdate[];
  /** Follow-up prompts sent because the agent's final reply did not fit, kept as live updates are. */
  readonly replyFollowUps: RedactedCliReplyFollowUp[];
  streamBlobSha256: string | undefined;
  tokenRequeues: CliExecutorState['tokenRequeues'];
  leaseRequeues: CliExecutorState['leaseRequeues'];
  limitRequeues: CliExecutorState['limitRequeues'];
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCostUsd: number;
  totalModelCalls: number;
  readonly seenModelIds: Set<string>;
  readonly seenUsageKeys: Set<string>;
  /** The blackboard path lease the run holds, renewed by the watchdog. */
  heldLease: PathLease | undefined;
  /** Why the run was stopped from outside (kill switch, budget, lost claim or lease), once it was. */
  watchdogAbort: WatchdogAbortReason | undefined;
}

export const addUsage = (
  cliRun: CliRun,
  modelId: string,
  usage: { inputTokens: number; outputTokens: number; costUsd: number },
  key: string
): void => {
  if (cliRun.seenUsageKeys.has(key)) return;
  cliRun.seenUsageKeys.add(key);
  const counted = countableModelUsage(usage);
  cliRun.totalInputTokens += counted.inputTokens;
  cliRun.totalOutputTokens += counted.outputTokens;
  cliRun.totalCostUsd += counted.costUsd;
  cliRun.totalModelCalls += 1;
  cliRun.seenModelIds.add(modelId);
};

export const snapshot = (cliRun: CliRun, nextStep = cliRun.step, extraObs?: readonly ToolObservation[]): RunCheckpoint => {
  const {
    traceId,
    observations,
    manifestId,
    pinnedAgentDef,
    pinnedReleaseId,
    baseDigestSha256,
    activeHarnessRefs,
    cliToolCalls,
    liveUpdates,
    replyFollowUps,
    streamBlobSha256,
    tokenRequeues,
    leaseRequeues,
    limitRequeues,
  } = cliRun;
  const usage: RunUsageSummary | undefined =
    cliRun.totalModelCalls > 0
      ? {
          inputTokens: cliRun.totalInputTokens,
          outputTokens: cliRun.totalOutputTokens,
          costUsd: cliRun.totalCostUsd,
          modelCalls: cliRun.totalModelCalls,
          modelIds: [...cliRun.seenModelIds].sort(compareText),
        }
      : undefined;
  const state: CliExecutorState = {
    format: STATE_FORMAT,
    traceId,
    ...(baseDigestSha256 !== undefined ? { baseDigestSha256 } : {}),
    ...(activeHarnessRefs.length > 0 ? { activeHarnessRefs: [...activeHarnessRefs] } : {}),
    ...(cliToolCalls.length > 0 ? { cliToolCalls: [...cliToolCalls] } : {}),
    ...(liveUpdates.length > 0 ? { liveUpdates: [...liveUpdates] } : {}),
    ...(replyFollowUps.length > 0 ? { replyFollowUps: [...replyFollowUps] } : {}),
    ...(streamBlobSha256 !== undefined ? { streamBlobSha256 } : {}),
    ...(tokenRequeues !== undefined ? { tokenRequeues } : {}),
    ...(leaseRequeues !== undefined ? { leaseRequeues } : {}),
    ...(limitRequeues !== undefined ? { limitRequeues } : {}),
  };
  return {
    step: nextStep,
    // A CLI run reads files and writes output from them, so it is always tainted from the start.
    tainted: true,
    observations: extraObs ? [...observations, ...extraObs] : [...observations],
    ...(usage !== undefined ? { usage } : {}),
    manifestId,
    ...(pinnedAgentDef !== undefined ? { agentDefId: pinnedAgentDef.id } : {}),
    ...(pinnedReleaseId !== undefined ? { releaseId: pinnedReleaseId } : {}),
    executorState: state as unknown as Readonly<Record<string, unknown>>,
  };
};
