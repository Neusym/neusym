import assert from 'node:assert/strict';
import type { DeploymentInfo, EventContract, ExtensionPointContract, PortContract, RuntimeContext } from '@nsym/sdk';
import type { RunRecord, TaskRecord } from '@nsym/contract-tasks';
import contractJson from '../contract.json' with { type: 'json' };

export const EXECUTOR_PORT = 'executor@1' as const;

export const EXECUTOR_CONTRACT: PortContract = {
  port: EXECUTOR_PORT,
  kind: 'kit',
  capabilities: contractJson.capabilities,
  description: contractJson.description,
};

/** Collects and filters context before model input; run by the `executor@1` provider. */
export const POINT_CONTEXT_BUILD = 'context.build' as const;
/** Guards checked before each step of a run; run by the `executor@1` provider. */
export const POINT_HARNESS_STEP = 'harness.step' as const;
export const EVENT_MODEL_CALLED = 'model.called' as const;

/** The extension points this contract owns. */
export const EXECUTOR_POINTS: readonly ExtensionPointContract[] =
  contractJson.points as readonly ExtensionPointContract[];
/** The events this contract owns. */
export const EXECUTOR_EVENTS: readonly EventContract[] = contractJson.events as readonly EventContract[];

/**
 * `ContextItem.kind` of one tool result. An item of this kind is the tool gateway's own verdict only
 * while the executor filters that one result (`ContextBuildInput.toolResult` names it); anywhere
 * else the kind is just a label its producer chose.
 */
export const CONTEXT_KIND_TOOL_OUTPUT = 'tool_output' as const;
/** `ContextItem.kind` of a document from outside the platform: always untrusted. */
export const CONTEXT_KIND_EXTERNAL_DOC = 'external_doc' as const;
/** Context sources whose content may be read as instructions. Every other source is untrusted. */
export const TRUSTED_CONTEXT_SOURCES: readonly string[] = ['system', 'user', 'policy'];

/** The `source` of the context item that carries a tool's result. */
export function toolContextSource(toolName: string): string {
  return `tool:${toolName}`;
}

export interface ContextBuildInput {
  readonly taskId?: string;
  readonly goalId?: string;
  /** Optional query hint (e.g. task prompt) used by retrieval and memory collectors on step 0. */
  readonly query?: string;
  /**
   * Set only when the executor filters the result of one tool call (`runContextFilters` with that
   * single item). The item whose id is `callId`, of kind `tool_output`, is then the gateway's result,
   * and its `tainted` flag is the gateway's verdict. The executor sets this, never the items' producer.
   */
  readonly toolResult?: { readonly callId: string; readonly toolName: string };
}

export interface HarnessStepInput {
  readonly taskId?: string;
  readonly goalId?: string;
  readonly scopeId?: string;
  readonly step: number;
  readonly claimEpoch?: number;
  readonly manifestId?: string;
  readonly agentDefId?: string;
  readonly agentDefVersion?: number;
  readonly releaseId?: string;
  /**
   * Input tokens the step's model call is estimated to read (its messages, tool specs and response
   * schema). The estimate over-counts rather than under-counts, so a budget provider can reserve the
   * call's input with its output (§7 #13). Absent means 0.
   */
  readonly estimatedInputTokens?: number;
  /**
   * What one token of the step's model costs (`model@1` `pricing`). Absent when the engine does not
   * know, and then no cost is reserved for the call.
   */
  readonly modelPrices?: { readonly inputUsdPerToken: number; readonly outputUsdPerToken: number };
  /**
   * True when the model engine answers `pricing` but knows no price for the step's model, or for one
   * of its routing fallbacks. Such calls are recorded at $0, so a budget with `maxCostUsd` refuses the
   * step (`BUDGET_COST_UNPRICED`) instead of letting a cost cap that can never trip stand in for one.
   */
  readonly modelUnpriced?: boolean;
}

export interface AgentDefRecord {
  readonly id: string;
  readonly name: string;
  readonly version: number;
  readonly instructions: string;
  readonly model?: string;
  readonly toolAllowlist?: readonly string[];
  readonly maxSteps?: number;
  readonly temperature?: number;
  readonly specHash: string;
  readonly createdAt: string;
  readonly createdBy?: string;
}

export interface RegisterAgentDefInput {
  readonly name?: string;
  readonly instructions: string;
  readonly model?: string;
  readonly toolAllowlist?: readonly string[];
  readonly maxSteps?: number;
  readonly temperature?: number;
}

export interface ActivateAgentDefInput {
  readonly agentDefId: string;
  readonly releaseId?: string;
  readonly setAsDefault?: boolean;
}

export interface ActiveAgentDefPointer {
  readonly name: string;
  readonly agentDefId: string;
  readonly version: number;
  readonly releaseId?: string;
  readonly activatedAt: string;
  readonly activatedBy?: string;
}

export interface RunManifestRecord {
  runId: string;
  taskId: string;
  /**
   * Same id = same deployment (level, kit and engine versions), harness version, model engine, tool
   * set (with descriptions and schemas), output schema and loop limits.
   */
  manifestId: string;
  /** The workspace's level and every loaded kit and bound engine, by version. */
  deployment: DeploymentInfo;
  harnessVersion: string;
  modelEngine: string;
  config: { maxSteps: number; loopRepeatThreshold: number };
  tools: readonly { name: string; effect: string; specHash: string }[];
  outputSchemaHash?: string;
  agentDefId?: string;
  agentDefName?: string;
  agentDefVersion?: number;
  agentDefHash?: string;
  releaseId?: string;
  /** Deterministic hash of the active `model-router@1` route policy when routing is enabled. */
  routePolicyHash?: string;
  createdAt: string;
  /** Manifest ids the run was later resumed under, when they differ from `manifestId`. */
  resumedUnder?: readonly string[];
}

export interface ModelCalledPayload {
  readonly taskId?: string;
  readonly runId?: string;
  readonly goalId?: string;
  readonly scopeId?: string;
  readonly modelId: string;
  readonly provider?: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedInputTokens?: number;
  readonly reasoningTokens?: number;
  readonly costUsd: number;
  /**
   * Identifies this model call for usage accounting. A consumer that already counted the call
   * synchronously (for example `budget@1` `recordModelUsage`) uses it to skip the event.
   */
  readonly usageKey?: string;
  /** `error` when the call threw (rate limit, server error, timeout); absent on older events means `ok`. */
  readonly status?: 'ok' | 'error';
  /** The executor step that made the call. */
  readonly step?: number;
  readonly durationMs?: number;
  readonly finishReason?: string;
  readonly toolCallCount?: number;
  readonly toolNames?: readonly string[];
  /** Proposed tool calls whose arguments were not a JSON object. */
  readonly argsParseErrors?: number;
  /** The run manifest the call ran under (same id = same model engine, tools, schema and loop config). */
  readonly manifestId?: string;
  readonly agentDefId?: string;
  readonly releaseId?: string;
  readonly errorCode?: string;
  /** The failure message, with leased secrets redacted and cut to a bounded length. */
  readonly errorMessage?: string;
}

/**
 * Halt codes an executor sets when it stops a run itself. A `harness.step` guard that refuses a
 * step halts the run with the guard's own code instead.
 */
export const HALT_LOOP_DETECTED = 'LOOP_DETECTED' as const;
export const HALT_MAX_STEPS_EXCEEDED = 'MAX_STEPS_EXCEEDED' as const;
/** Another worker took over the run's claim or its queue lease expired; stop without halting the task. */
export const HALT_LEASE_LOST = 'LEASE_LOST' as const;

/**
 * Runs or resumes one run of a task and returns the task as it stands afterwards. `tasks@1` calls it
 * from `runTask`; a workspace (or a pack's `needsPorts`) that must execute tasks requires this port,
 * so planning fails when nothing can run them.
 *
 * An executor keeps its own resume state in `run.checkpoint.executorState` and must refuse to resume
 * from state it does not recognise.
 */
export interface ExecutorPort {
  executeTask(ctx: RuntimeContext, task: TaskRecord, run: RunRecord): Promise<TaskRecord>;
  registerAgentDef?(ctx: RuntimeContext, input: RegisterAgentDefInput): Promise<AgentDefRecord>;
  getAgentDef?(ctx: RuntimeContext, agentDefId: string): Promise<AgentDefRecord | undefined>;
  listAgentDefs?(ctx: RuntimeContext, name?: string): Promise<readonly AgentDefRecord[]>;
  setActiveAgentDef?(ctx: RuntimeContext, input: ActivateAgentDefInput): Promise<ActiveAgentDefPointer>;
  getActiveAgentDef?(ctx: RuntimeContext, name?: string): Promise<ActiveAgentDefPointer | undefined>;
  getRunManifest?(ctx: RuntimeContext, runId: string): Promise<RunManifestRecord | undefined>;
}

export interface ExecutorContractFixture {
  executor: ExecutorPort;
  ctx: RuntimeContext;
  /** A task and run in the state `runTask` would hand to the executor. */
  prepare(): Promise<{ task: TaskRecord; run: RunRecord }>;
  cleanup?: () => Promise<void> | void;
}

export interface ExecutorContractCase {
  name: string;
  run(): Promise<void>;
}

export function buildExecutorContractCases(
  createFixture: () => Promise<ExecutorContractFixture> | ExecutorContractFixture
): readonly ExecutorContractCase[] {
  return [
    {
      name: 'executes the given task and returns that same task',
      run: async () => {
        const fixture = await createFixture();
        try {
          const { task, run } = await fixture.prepare();
          const result = await fixture.executor.executeTask(fixture.ctx, task, run);
          assert.equal(result.id, task.id);
        } finally {
          await fixture.cleanup?.();
        }
      },
    },
  ];
}
