import assert from 'node:assert/strict';
import type {
  CaptureLevel,
  DeploymentInfo,
  EventContract,
  ExecutionMode,
  ExtensionPointContract,
  PortContract,
  RuntimeContext,
} from '@neusym/sdk';
import type { ModelMessage, ModelReasoningEffort, ModelStreamChunk } from '@neusym/contract-model';
import type { RunCheckpoint, RunRecord, TaskRecord, TaskStatus, ToolObservation } from '@neusym/contract-tasks';
import contractJson from '../contract.json' with { type: 'json' };

export const EXECUTOR_PORT = 'executor@1' as const;

export const EXECUTOR_CONTRACT: PortContract = {
  port: EXECUTOR_PORT,
  kind: 'kit',
  capabilities: contractJson.capabilities,
  hostMembers: contractJson.hostMembers,
  description: contractJson.description,
};

/** Collects and filters context before model input; run by the `executor@1` provider. */
export const POINT_CONTEXT_BUILD = 'context.build' as const;
/** Collects incremental session overlay deltas between turns; run by the `executor@1` provider. */
export const POINT_CONTEXT_DELTA = 'context.delta' as const;
/** `ContextItem.meta.overlayPolicy` value for tainted-only session overlays (gated post-filter by harness). */
export const CONTEXT_OVERLAY_POLICY_TAINTED_ONLY = 'tainted-only' as const;
/** Guards checked before each step of a run; run by the `executor@1` provider. */
export const POINT_HARNESS_STEP = 'harness.step' as const;
export const EVENT_MODEL_CALLED = 'model.called' as const;
/** A tool call inside an external agent an executor ran (not a tools@1 call): see `AgentToolCalledPayload`. */
export const EVENT_AGENT_TOOL_CALLED = 'agent.tool_called' as const;
/** A model provider refused a run for a usage or rate limit: see `ModelLimitReachedPayload`. */
export const EVENT_MODEL_LIMIT_REACHED = 'model.limit_reached' as const;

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
/** `ContextItem.kind` of a content-addressed binary/document attachment hydrated via `blobs@1`. */
export const CONTEXT_KIND_ATTACHMENT = 'attachment' as const;
/** Context sources whose content may be read as instructions. Every other source is untrusted. */
export const TRUSTED_CONTEXT_SOURCES: readonly string[] = ['system', 'user', 'policy'];
/**
 * `ContextItem.kind` of the marker on a task whose inputs (its prompt, its `procedureInput`) were
 * written from tainted context: a plan copied a tainted step's output into it, or a tainted parent
 * delegated it. Every executor starts that task's run tainted, including a model-free one, whose
 * tool arguments are those inputs. Other tainted items only taint a run whose model reads them.
 */
export const CONTEXT_KIND_INPUT_TAINT = 'input_taint' as const;
/** Kinds that mark a task's inputs tainted: `input_taint`, and `delegation_taint`, its older name. */
export const INPUT_TAINT_CONTEXT_KINDS: readonly string[] = [CONTEXT_KIND_INPUT_TAINT, 'delegation_taint'];

/** Reference to a blob-backed multimodal attachment on a `ContextItem`. */
export interface BlobAttachmentRef {
  readonly blobSha256: string;
  readonly mediaType: string;
  readonly filename?: string;
  readonly caption?: string;
  readonly sizeBytes?: number;
}

/**
 * Ephemeral token-streaming event emitted by an executor to host subscribers while a model step is
 * generating. Final answers still pass through `tasks@1.completeTask` (`output.release` guards).
 */
export interface ExecutorStreamEvent {
  readonly tenantId: string;
  readonly taskId: string;
  readonly runId: string;
  readonly step: number;
  readonly modelId?: string;
  readonly chunk: ModelStreamChunk;
}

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

/** Input passed by an executor to `context.delta` collectors on `step > 0` when incremental deltas are enabled. */
export interface ContextDeltaInput {
  readonly taskId: string;
  readonly goalId?: string;
  readonly sessionId?: string;
  readonly step: number;
  /** Context item IDs already applied to this run, so collectors return only unseen deltas. */
  readonly seenDeltaIds: readonly string[];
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
   * What one token of the step's model costs (`model@1` `pricing`). Absent when the driver does not
   * know, and then no cost is reserved for the call.
   */
  readonly modelPrices?: { readonly inputUsdPerToken: number; readonly outputUsdPerToken: number };
  /**
   * True when the model driver answers `pricing` but knows no price for the step's model, or for one
   * of its routing fallbacks. Such calls are recorded at $0, so a budget with `maxCostUsd` refuses the
   * step (`BUDGET_COST_UNPRICED`) instead of letting a cost cap that can never trip stand in for one.
   */
  readonly modelUnpriced?: boolean;
  /**
   * The budget should count the step and check its limits but reserve nothing for it: the step makes
   * no model call, or its calls are reserved one by one through `reserveAttempt`.
   */
  readonly skipReservation?: boolean;
}

/**
 * The reasoning efforts an agent definition may name, lowest first: `model@1`'s
 * `MODEL_REASONING_EFFORTS`, repeated here because a contract imports another only for its types
 * (a test checks the two lists agree).
 */
export const AGENT_DEF_EFFORTS: readonly ModelReasoningEffort[] = ['low', 'medium', 'high', 'xhigh', 'max'];

export interface AgentDefRecord {
  readonly id: string;
  readonly name: string;
  readonly version: number;
  /** Optional immutable operator-owned base instructions composed ahead of `instructions`. */
  readonly baseInstructions?: string;
  readonly instructions: string;
  readonly model?: string;
  readonly toolAllowlist?: readonly string[];
  readonly maxSteps?: number;
  readonly temperature?: number;
  /**
   * How hard the agent thinks (`AGENT_DEF_EFFORTS`): every run of the definition asks its model for
   * it, so each role keeps its own effort. Part of the spec, so another effort is another version.
   */
  readonly effort?: ModelReasoningEffort;
  readonly specHash: string;
  readonly createdAt: string;
  readonly createdBy?: string;
}

export interface RegisterAgentDefInput {
  readonly name?: string;
  /** Optional immutable operator-owned base instructions composed ahead of `instructions`. */
  readonly baseInstructions?: string;
  readonly instructions: string;
  readonly model?: string;
  readonly toolAllowlist?: readonly string[];
  readonly maxSteps?: number;
  readonly temperature?: number;
  /** How hard the agent thinks: one of `AGENT_DEF_EFFORTS` (see `AgentDefRecord.effort`). */
  readonly effort?: ModelReasoningEffort;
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
   * Same id = same deployment (level, kit and driver versions), harness version, model driver, tool
   * set (with descriptions and schemas), output schema, loop limits and `settings`.
   */
  manifestId: string;
  /** The workspace's level and every loaded kit and bound driver, by version. */
  deployment: DeploymentInfo;
  harnessVersion: string;
  modelDriver: string;
  config: { maxSteps: number; loopRepeatThreshold: number };
  /**
   * The executor's other config settings that change what the model is sent or how the run's loop
   * ends, by config name (for example the harness's `synthesizeOnMaxSteps` or `maxContextTokens`).
   * Each executor documents which of its settings it pins here.
   */
  settings?: Readonly<Record<string, string | number | boolean>>;
  tools: readonly { name: string; effect: string; specHash: string }[];
  outputSchemaHash?: string;
  agentDefId?: string;
  agentDefName?: string;
  agentDefVersion?: number;
  agentDefHash?: string;
  releaseId?: string;
  /** Deterministic hash of the active `model-router@1` route policy when routing is enabled. */
  routePolicyHash?: string;
  /** CLI adapter pinned for CLI executor runs. */
  adapter?: string;
  /** Container image pinned for CLI executor runs. */
  image?: string;
  createdAt: string;
  /** Manifest ids the run was later resumed under, when they differ from `manifestId`. */
  resumedUnder?: readonly string[];
}

/**
 * One tool call an external agent made inside a run (a CLI agent's own tools). It did not go through
 * `tools@1`, so no action guard saw it: this is the agent's report, kept for diagnostics only.
 */
export interface AgentToolCalledPayload {
  readonly taskId?: string;
  readonly runId?: string;
  readonly goalId?: string;
  readonly scopeId?: string;
  /** Which agent ran it (the cli-harness adapter). */
  readonly adapter: string;
  readonly toolName: string;
  readonly status: 'ok' | 'error';
  readonly exitCode?: number;
  readonly durationMs?: number;
  readonly step: number;
}

/**
 * A model provider's usage or rate limit, met by a run. Published once per limit: runs that meet the
 * same limit while it holds, or are held back by it, publish nothing more.
 */
export interface ModelLimitReachedPayload {
  readonly taskId?: string;
  readonly runId?: string;
  readonly goalId?: string;
  readonly scopeId?: string;
  /** Which agent or model route met it (the cli-harness adapter). */
  readonly adapter: string;
  /** The halt code the run was requeued with. */
  readonly code: string;
  /** When the provider said the limit resets (ISO-8601); absent when it did not say. */
  readonly resetsAt?: string;
  /** Until when runs for `adapter` wait (ISO-8601): `resetsAt`, or the executor's own wait when there is none. */
  readonly waitUntil: string;
  /**
   * True when the signal was the agent's own reply text (an adapter's reply notices), not an error
   * from its provider. A model can write such text, so only the run that met it waits: `waitUntil` is
   * that run's wait, other runs for `adapter` go on, and each such run announces its own.
   */
  readonly fromReplyText?: boolean;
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
  /** The run manifest the call ran under (same id = same model driver, tools, schema and loop config). */
  readonly manifestId?: string;
  readonly agentDefId?: string;
  readonly releaseId?: string;
  readonly errorCode?: string;
  /** The failure message, with leased secrets redacted and cut to a bounded length. */
  readonly errorMessage?: string;
  /** The call was charged where it was made (an external proxy). `budget@1` does not charge it again. */
  readonly billingDelegated?: boolean;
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
 * The code of a guard refusal the kernel returns when a guard point's Phase 2 commit keeps losing
 * compare-and-set races, as when parallel runs of one goal all update that goal's budget ledger in
 * their `harness.step` guards. It is transient: an executor requeues the run (as for budget's
 * `TOKENS_RESERVED`) instead of halting it, and the worker pool backs the retry off with jitter.
 */
export const GUARD_COMMIT_CONFLICT = 'GUARD_COMMIT_CONFLICT' as const;
/** Refusal code when kit-callable `exportRunTrajectory` is asked for an eval or non-live run. */
export const CODE_TRAJECTORY_EVAL_RUN_FORBIDDEN = 'TRAJECTORY_EVAL_RUN_FORBIDDEN' as const;
/** Refusal code when trajectory export is requested below `capture: 'content'`. */
export const CODE_CAPTURE_INSUFFICIENT = 'CAPTURE_INSUFFICIENT' as const;
/** Refusal code when trajectory export is requested without `redactor@1` bound (fail closed). */
export const CODE_REDACTOR_UNAVAILABLE = 'REDACTOR_UNAVAILABLE' as const;
/** Canonical trajectory export schema identifier. */
export const TRAJECTORY_FORMAT = 'neusym-trajectory/1' as const;
/** Media type for optional per-step redacted outbound request/response trace blobs. */
export const STEP_TRACE_MEDIA_TYPE = 'application/vnd.neusym.step-trace+json' as const;

export type HarnessArtifactKind =
  | 'agent_def'
  | 'prompt_note'
  | 'skill'
  | 'constraint_set'
  | 'rule_table'
  | 'model_route'
  | 'memory'
  | 'working_state';

export interface HarnessArtifactRef {
  readonly kind: HarnessArtifactKind;
  readonly id: string;
  readonly version?: number;
  readonly step: number;
  readonly untrusted: boolean;
}

export interface RedactedCliToolCall {
  readonly toolName: string;
  readonly status: 'ok' | 'error';
  readonly exitCode?: number;
  readonly durationMs?: number;
  readonly step: number;
}

/**
 * Context the platform sent into a CLI agent's running turn (cli-executor live updates). The agent
 * read it as it reads its prompt, so the run's record keeps what was sent.
 */
export interface RedactedCliLiveUpdate {
  readonly step: number;
  /** Ids of the context items sent. */
  readonly itemIds: readonly string[];
  /** sha256 of the exact text sent. */
  readonly sha256: string;
  /** The text sent, redacted and cut to a bound; absent when the run's capture level keeps no content. */
  readonly text?: string;
  /** True when `text` was cut. */
  readonly truncated?: boolean;
}

/**
 * A follow-up prompt a CLI run sent into the agent's session because its final reply did not fit
 * the task's output schema (cli-executor `replyFollowUps`). The text is the executor's own words and
 * bounded schema messages, never the task's or the agent's text.
 */
export interface RedactedCliReplyFollowUp {
  readonly step: number;
  /** Which follow-up of the run (1 for the first). */
  readonly n: number;
  /** Why it was sent: the reply held no JSON value (`no_json`) or its value did not match (`schema_mismatch`). */
  readonly reason: 'no_json' | 'schema_mismatch';
  /** How many schema messages the value had, before the prompt's bound. */
  readonly errorCount?: number;
  /** sha256 of the exact text sent. */
  readonly sha256: string;
  /** The text sent, redacted and cut to a bound; absent when the run's capture level keeps no content. */
  readonly text?: string;
}

export interface StepTraceBlobRef {
  readonly step: number;
  readonly blobSha256: string;
}

export interface RunTrajectoryRecord {
  readonly format: typeof TRAJECTORY_FORMAT;
  readonly tenantId: string;
  readonly runId: string;
  readonly taskId: string;
  readonly traceId?: string;
  readonly sessionId?: string;
  readonly manifestId?: string;
  readonly agentDefId?: string;
  readonly releaseId?: string;
  readonly mode: ExecutionMode;
  readonly evalRunId?: string;
  readonly capture: CaptureLevel;
  readonly tainted: boolean;
  readonly status: TaskStatus;
  readonly haltCode?: string;
  readonly activeHarnessRefs: readonly HarnessArtifactRef[];
  readonly messages: readonly ModelMessage[];
  readonly observations: readonly ToolObservation[];
  readonly cliToolCalls?: readonly RedactedCliToolCall[];
  /** What a CLI run's live updates sent into the agent's running turn, in order. */
  readonly cliLiveUpdates?: readonly RedactedCliLiveUpdate[];
  /** Follow-up prompts a CLI run sent because the agent's final reply did not fit, in order. */
  readonly cliReplyFollowUps?: readonly RedactedCliReplyFollowUp[];
  readonly streamBlobSha256?: string;
  readonly stepTraceBlobs?: readonly StepTraceBlobRef[];
  readonly usage: {
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly costUsd: number;
    readonly modelCalls: number;
    readonly modelIds: readonly string[];
  };
}

/**
 * Runs or resumes one run of a task and returns the task as it stands afterwards. `tasks@1` calls it
 * from `runTask`; a workspace (or a pack's `needsPorts`) that must execute tasks requires this port,
 * so planning fails when nothing can run them.
 *
 * An executor keeps its own resume state in `run.checkpoint.executorState` and must refuse to resume
 * from state it does not recognise: it fails the task, with a `haltCode`, without calling its model.
 *
 * Before each model call it runs the `harness.step` guards. A refusal halts the task with the guard's
 * code; `HALT_LEASE_LOST` instead leaves the task as it is and rejects with that code, so the worker
 * that lost the run lets it go (a transient refusal, `TOKENS_RESERVED` or `GUARD_COMMIT_CONFLICT`,
 * requeues it, as `tasks@1` describes). Every model call, answered or failed, is recorded as one `model.called` event.
 */
export interface ExecutorPort {
  executeTask(ctx: RuntimeContext, task: TaskRecord, run: RunRecord): Promise<TaskRecord>;
  registerAgentDef?(ctx: RuntimeContext, input: RegisterAgentDefInput): Promise<AgentDefRecord>;
  getAgentDef?(ctx: RuntimeContext, agentDefId: string): Promise<AgentDefRecord | undefined>;
  listAgentDefs?(ctx: RuntimeContext, name?: string): Promise<readonly AgentDefRecord[]>;
  setActiveAgentDef?(ctx: RuntimeContext, input: ActivateAgentDefInput): Promise<ActiveAgentDefPointer>;
  getActiveAgentDef?(ctx: RuntimeContext, name?: string): Promise<ActiveAgentDefPointer | undefined>;
  getRunManifest?(ctx: RuntimeContext, runId: string): Promise<RunManifestRecord | undefined>;
  /**
   * Kit-callable redacted trajectory export for a single live run. Refuses eval/non-live runs
   * (`TRAJECTORY_EVAL_RUN_FORBIDDEN`) and capture below `content` (`CAPTURE_INSUFFICIENT`).
   */
  exportRunTrajectory?(ctx: RuntimeContext, runId: string): Promise<RunTrajectoryRecord | undefined>;
  /**
   * Host-only redacted trajectory export (stripped from all kit facades via `hostMembers`) that
   * also permits inspecting eval, trial, and non-live runs. Still enforces tenant confinement,
   * `capture: 'content'`, and `redactor@1` scrubbing.
   */
  exportEvalRunTrajectory?(ctx: RuntimeContext, runId: string): Promise<RunTrajectoryRecord | undefined>;
  /**
   * @hostSetup Host-only live token stream subscription for active runs. Returns an unsubscribe
   * function. Emitted chunks are secret-redacted when `secrets@1` is bound and never bypass
   * `output.release`.
   */
  subscribeStream?(listener: (event: ExecutorStreamEvent) => void): () => void;
}

export interface ExecutorContractFixture {
  executor: ExecutorPort;
  ctx: RuntimeContext;
  /** A context of another tenant. */
  otherTenantCtx: RuntimeContext;
  /**
   * A new task (no output schema) and its run, in the state `runTask` hands them to the executor:
   * the task `running`, the run fresh, or carrying `checkpoint` as a run being resumed does.
   */
  prepare(options?: { readonly checkpoint?: RunCheckpoint }): Promise<{ task: TaskRecord; run: RunRecord }>;
  /** The task as `tasks@1` holds it now. */
  getTask(taskId: string): Promise<TaskRecord | undefined>;
  /**
   * How many calls the executor made to its model so far. The model answers each with a final text
   * answer and no tool calls, until `failModel` makes every later call throw.
   */
  modelCallCount(): number;
  failModel(): void;
  /** False for an executor that calls no model driver itself. Model-call cases are skipped. Default true. */
  readonly usesModelDriver?: boolean;
  /** Makes the executor's own work fail (its tool, its agent run), for executors without a model. */
  failWork?(): void;
  /** Makes a `harness.step` guard the fixture installed refuse every later step with `code`. */
  refuseSteps(code: string): void;
  /** The `model.called` payloads of `ctx`'s tenant so far, oldest first. */
  modelCalledEvents(): Promise<readonly ModelCalledPayload[]>;
  cleanup?: () => Promise<void> | void;
}

export interface ExecutorContractCase {
  name: string;
  run(): Promise<void>;
}

export function buildExecutorContractCases(
  createFixture: () => Promise<ExecutorContractFixture> | ExecutorContractFixture
): readonly ExecutorContractCase[] {
  const withFixture = async (body: (f: ExecutorContractFixture) => Promise<void>): Promise<void> => {
    const fixture = await createFixture();
    try {
      await body(fixture);
    } finally {
      await fixture.cleanup?.();
    }
  };
  const isCount = (n: unknown): boolean => typeof n === 'number' && Number.isFinite(n) && n >= 0;

  return [
    {
      name: 'executes the given task and returns that same task, as tasks@1 holds it afterwards',
      run: () =>
        withFixture(async (fixture) => {
          const { task, run } = await fixture.prepare();
          const result = await fixture.executor.executeTask(fixture.ctx, task, run);
          assert.equal(result.id, task.id);
          // The model gave a final answer, so the run ended, and what came back is the stored task.
          assert.equal(result.status, 'completed');
          assert.equal((await fixture.getTask(task.id))?.status, result.status);
        }),
    },
    {
      name: 'records every model call, answered or failed, as one model.called event of its run',
      run: () =>
        withFixture(async (fixture) => {
          if (fixture.usesModelDriver === false) {
            if (fixture.failWork) {
              fixture.failWork();
              const failing = await fixture.prepare();
              await fixture.executor.executeTask(fixture.ctx, failing.task, failing.run).catch(() => undefined);
              assert.notEqual((await fixture.getTask(failing.task.id))?.status, 'completed');
            }
            return;
          }
          const { task, run } = await fixture.prepare();
          await fixture.executor.executeTask(fixture.ctx, task, run);
          const answered = await fixture.modelCalledEvents();
          assert.ok(fixture.modelCallCount() >= 1);
          assert.equal(answered.length, fixture.modelCallCount());
          for (const call of answered) {
            assert.equal(call.taskId, task.id);
            assert.equal(call.runId, run.id);
            assert.notEqual(call.status, 'error');
            assert.ok(typeof call.modelId === 'string' && call.modelId.length > 0);
            assert.ok(isCount(call.inputTokens) && isCount(call.outputTokens) && isCount(call.costUsd));
            assert.ok(isCount(call.durationMs));
            assert.ok(typeof call.finishReason === 'string' && call.finishReason.length > 0);
            assert.ok(typeof call.manifestId === 'string' && call.manifestId.length > 0);
          }

          // A call that throws is recorded too, and the task does not complete.
          fixture.failModel();
          const failing = await fixture.prepare();
          await fixture.executor.executeTask(fixture.ctx, failing.task, failing.run).catch(() => undefined);
          assert.notEqual((await fixture.getTask(failing.task.id))?.status, 'completed');
          const all = await fixture.modelCalledEvents();
          assert.equal(all.length, fixture.modelCallCount());
          const failed = all.slice(answered.length);
          assert.ok(failed.length >= 1);
          for (const call of failed) {
            assert.equal(call.runId, failing.run.id);
            assert.equal(call.status, 'error');
          }
        }),
    },
    {
      name: 'refuses to resume from executor state it does not recognise, without calling the model',
      run: () =>
        withFixture(async (fixture) => {
          const { task, run } = await fixture.prepare({
            checkpoint: { step: 2, tainted: false, executorState: { format: 'another-executor/7', cursor: 41 } },
          });
          const result = await fixture.executor.executeTask(fixture.ctx, task, run);
          assert.equal(result.status, 'failed');
          assert.ok(typeof result.haltCode === 'string' && result.haltCode.length > 0);
          assert.equal((await fixture.getTask(task.id))?.status, 'failed');
          assert.equal(fixture.modelCallCount(), 0);
          assert.deepEqual(await fixture.modelCalledEvents(), []);
        }),
    },
    {
      name: "halts the task with a harness.step guard's own code, before any model call",
      run: () =>
        withFixture(async (fixture) => {
          fixture.refuseSteps('CONTRACT_STEP_REFUSED');
          const { task, run } = await fixture.prepare();
          const result = await fixture.executor.executeTask(fixture.ctx, task, run);
          assert.equal(result.status, 'halted');
          assert.equal(result.haltCode, 'CONTRACT_STEP_REFUSED');
          assert.equal((await fixture.getTask(task.id))?.haltCode, 'CONTRACT_STEP_REFUSED');
          assert.equal(fixture.modelCallCount(), 0);
        }),
    },
    {
      name: 'a lost lease stops the run with LEASE_LOST and leaves the task to the worker that holds it',
      run: () =>
        withFixture(async (fixture) => {
          fixture.refuseSteps(HALT_LEASE_LOST);
          const { task, run } = await fixture.prepare();
          await assert.rejects(
            fixture.executor.executeTask(fixture.ctx, task, run),
            (err: unknown) => (err as { code?: unknown }).code === HALT_LEASE_LOST
          );
          const after = await fixture.getTask(task.id);
          assert.equal(after?.status, task.status);
          assert.equal(after?.haltCode, undefined);
          assert.equal(fixture.modelCallCount(), 0);
        }),
    },
    {
      name: 'a GUARD_COMMIT_CONFLICT refusal is transient: the task is requeued, not halted, before any model call',
      run: () =>
        withFixture(async (fixture) => {
          fixture.refuseSteps(GUARD_COMMIT_CONFLICT);
          const { task, run } = await fixture.prepare();
          const result = await fixture.executor.executeTask(fixture.ctx, task, run);
          assert.equal(result.status, 'queued');
          assert.equal(result.haltCode, GUARD_COMMIT_CONFLICT);
          assert.equal((await fixture.getTask(task.id))?.status, 'queued');
          assert.equal(fixture.modelCallCount(), 0);
        }),
    },
    {
      name: 'agent definitions, when provided, are versioned per name and kept per tenant',
      run: () =>
        withFixture(async ({ executor, ctx, otherTenantCtx }) => {
          // Optional members: an executor without agent definitions has nothing to check here.
          if (
            !executor.registerAgentDef ||
            !executor.getAgentDef ||
            !executor.listAgentDefs ||
            !executor.setActiveAgentDef ||
            !executor.getActiveAgentDef
          ) {
            return;
          }

          const v1 = await executor.registerAgentDef(ctx, { name: 'triage', instructions: 'Sort incoming tickets.' });
          const v2 = await executor.registerAgentDef(ctx, { name: 'triage', instructions: 'Sort and label tickets.' });
          assert.equal(v1.version, 1);
          assert.equal(v2.version, 2);
          assert.notEqual(v1.id, v2.id);
          assert.notEqual(v1.specHash, v2.specHash);
          // The same spec hashes the same, whatever its version.
          const v3 = await executor.registerAgentDef(ctx, { name: 'triage', instructions: 'Sort incoming tickets.' });
          assert.equal(v3.specHash, v1.specHash);
          assert.equal((await executor.getAgentDef(ctx, v2.id))?.instructions, 'Sort and label tickets.');
          assert.deepEqual(
            (await executor.listAgentDefs(ctx, 'triage')).map((d) => d.version).sort((a, b) => a - b),
            [1, 2, 3]
          );
          const active = await executor.setActiveAgentDef(ctx, { agentDefId: v2.id });
          assert.equal(active.agentDefId, v2.id);
          assert.equal((await executor.getActiveAgentDef(ctx, 'triage'))?.agentDefId, v2.id);

          // Another tenant sees none of it, and cannot activate this tenant's definition.
          assert.equal(await executor.getAgentDef(otherTenantCtx, v2.id), undefined);
          assert.deepEqual(await executor.listAgentDefs(otherTenantCtx, 'triage'), []);
          assert.equal(await executor.getActiveAgentDef(otherTenantCtx, 'triage'), undefined);
          await assert.rejects(async () => executor.setActiveAgentDef!(otherTenantCtx, { agentDefId: v1.id }));
          assert.equal((await executor.getActiveAgentDef(ctx, 'triage'))?.agentDefId, v2.id);
          // Its own definition under the same name starts at version 1.
          assert.equal((await executor.registerAgentDef(otherTenantCtx, { name: 'triage', instructions: 'x' })).version, 1);
        }),
    },
    {
      name: 'run manifests, when provided, name the run, match its model calls, and repeat for the same setup',
      run: () =>
        withFixture(async (fixture) => {
          const { executor } = fixture;
          // Optional member: an executor that keeps no manifests has nothing to check here.
          if (!executor.getRunManifest) return;
          const manifestOf = (ctx: RuntimeContext, runId: string) => executor.getRunManifest!(ctx, runId);

          const first = await fixture.prepare();
          await fixture.executor.executeTask(fixture.ctx, first.task, first.run);
          const manifest = await manifestOf(fixture.ctx, first.run.id);
          assert.equal(manifest?.runId, first.run.id);
          assert.equal(manifest?.taskId, first.task.id);
          assert.ok((await fixture.modelCalledEvents()).every((e) => e.manifestId === manifest?.manifestId));

          // Same deployment, model, tools, schema and limits: the same manifest id.
          const second = await fixture.prepare();
          await fixture.executor.executeTask(fixture.ctx, second.task, second.run);
          assert.equal((await manifestOf(fixture.ctx, second.run.id))?.manifestId, manifest?.manifestId);
          assert.equal(await manifestOf(fixture.otherTenantCtx, first.run.id), undefined);
        }),
    },
    {
      name: 'trajectories, when provided, stay per tenant and refuse export below capture content',
      run: () =>
        withFixture(async (fixture) => {
          const { executor } = fixture;
          if (!executor.exportRunTrajectory) return;
          const prepared = await fixture.prepare();
          await executor.executeTask(fixture.ctx, prepared.task, prepared.run);
          const traj = await executor.exportRunTrajectory(fixture.ctx, prepared.run.id);
          assert.ok(traj);
          assert.equal(traj.format, TRAJECTORY_FORMAT);
          assert.equal(traj.runId, prepared.run.id);
          assert.equal(traj.taskId, prepared.task.id);
          assert.equal(traj.tenantId, fixture.ctx.tenantId);
          assert.equal(await executor.exportRunTrajectory(fixture.otherTenantCtx, prepared.run.id), undefined);
          await assert.rejects(
            () => executor.exportRunTrajectory!({ ...fixture.ctx, capture: 'metadata' }, prepared.run.id),
            (err: unknown) => (err as { code?: unknown }).code === CODE_CAPTURE_INSUFFICIENT
          );
        }),
    },
  ];
}
