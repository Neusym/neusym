import { BLOBS_PORT, type BlobsKitPort } from '@neusym/contract-blobs';
import { BUDGET_PORT, budgetScopeFor, type BudgetPort } from '@neusym/contract-budget';
import { HALT_MAX_STEPS_EXCEEDED, type AgentDefRecord } from '@neusym/contract-executor';
import { MODEL_PORT, type ModelDriver } from '@neusym/contract-model';
import { MODEL_ROUTER_PORT, type ModelRouterPort } from '@neusym/contract-model-router';
import { RELEASES_PORT, type ReleasesPort } from '@neusym/contract-releases';
import { REDACTOR_PORT, type RedactorPort } from '@neusym/contract-redactor';
import { TASKS_PORT, type RunRecord, type TaskRecord, type TasksPort } from '@neusym/contract-tasks';
import { TOOLS_PORT, type ToolsPort } from '@neusym/contract-tools';
import { getRunManifest, mergeHarnessArtifactRefs, pinAgentDefForRun } from '@neusym/lib-kit-helpers';
import { isEffectAllowedAtLevel, type RuntimeContext } from '@neusym/sdk';
import { STATE_FORMAT, STEP_SPAN } from './constants.js';
import { buildInitialContext, deliverSignal } from './run-context.js';
import { snapshot, type RunLoop } from './run-loop.js';
import { pinRunManifest } from './run-manifest.js';
import { hasUnmetCriteriaWithoutTools, readState, signalKeyOf } from './state.js';
import { runStep } from './step.js';
import { persistUsageCheckpointBestEffort } from './step-guard.js';
import { synthesizeAnswer } from './synthesis-step.js';
import { answerCalls } from './tool-calls.js';
import type { HarnessRuntime } from './types.js';

export const executeTask = async (
  rt: HarnessRuntime,
  ctx: RuntimeContext,
  task: TaskRecord,
  run: RunRecord
): Promise<TaskRecord> => {
  const { handles, maxSteps, synthesizeOnMaxSteps } = rt;
  const model = handles.requirePort<ModelDriver>(MODEL_PORT);
  const modelRouter = handles.getPort<ModelRouterPort>(MODEL_ROUTER_PORT);
  const tools = handles.requirePort<ToolsPort>(TOOLS_PORT);
  const tasks = handles.requirePort<TasksPort>(TASKS_PORT);
  const budget = handles.getPort<BudgetPort>(BUDGET_PORT);
  const secrets = handles.getPort<RedactorPort>(REDACTOR_PORT);
  // The scope `budget` charges this task to (the same one its step guard checks).
  const budgetScopeId = budgetScopeFor({ goalId: task.goalId, scopeId: task.scopeId, taskId: task.id })!;

  const resumed = readState(run.checkpoint);
  if (!resumed) {
    return tasks.transitionTask(ctx, task.id, 'failed', {
      haltCode: 'EXECUTOR_STATE_UNRECOGNIZED',
      haltReason: `Run "${run.id}" was checkpointed in a state format this executor does not read (expected "${STATE_FORMAT}").`,
    });
  }

  // Pin the run to its existing manifest (v5-09: an in-flight run keeps its starting agentDef
  // and release across later release promotions), else resolve from task.agentDefId or active.
  const existingManifest = await getRunManifest(handles.storeFor(ctx), run.id);
  const pin = await pinAgentDefForRun(handles.storeFor(ctx), ctx, {
    task,
    runId: run.id,
    ...(existingManifest !== undefined ? { pinned: existingManifest } : {}),
    releases: handles.getPort<ReleasesPort>(RELEASES_PORT),
  });
  if (!pin.ok) {
    return tasks.transitionTask(ctx, task.id, 'failed', { haltCode: 'AGENT_DEF_NOT_FOUND', haltReason: pin.reason });
  }
  const pinnedAgentDef: AgentDefRecord | undefined = pin.agentDef;
  const pinnedReleaseId: string | undefined = pin.releaseId;

  const effectiveMaxSteps = pinnedAgentDef?.maxSteps ?? maxSteps;
  const allowedToolSet =
    pinnedAgentDef?.toolAllowlist !== undefined ? new Set(pinnedAgentDef.toolAllowlist) : undefined;
  const blobs = handles.getPort<BlobsKitPort>(BLOBS_PORT);
  const loop: RunLoop = {
    rt,
    ctx,
    task,
    run,
    model,
    modelRouter,
    tools,
    tasks,
    budget,
    secrets,
    blobs,
    budgetScopeId,
    pinnedAgentDef,
    pinnedReleaseId,
    effectiveMaxSteps,
    allowedToolSet,
    traceId: resumed.traceId ?? ctx.traceId,
    step: run.checkpoint.step,
    messages: [...resumed.messages],
    toolCallSignatures: [...resumed.toolCallSignatures],
    activeHarnessRefs: mergeHarnessArtifactRefs(
      resumed.activeHarnessRefs ?? [],
      pinnedAgentDef !== undefined
        ? [{ kind: 'agent_def', id: pinnedAgentDef.id, version: pinnedAgentDef.version, step: run.checkpoint.step, untrusted: false }]
        : []
    ),
    stepTraceBlobs: [...(resumed.stepTraceBlobs ?? [])],
    seenDeltaIds: [...(resumed.seenDeltaIds ?? [])],
    appliedSignalKey: resumed.appliedSignalKey,
    tokenRequeues: resumed.tokenRequeues,
    limitRequeues: resumed.limitRequeues,
    completionRetries:
      typeof resumed.completionRetries === 'number' &&
      Number.isInteger(resumed.completionRetries) &&
      resumed.completionRetries >= 0
        ? resumed.completionRetries
        : 0,
    pendingTurn: resumed.pendingTurn,
    tainted: run.checkpoint.tainted,
    observations: [...(run.checkpoint.observations ?? [])],
    totalInputTokens: run.checkpoint.usage?.inputTokens ?? 0,
    totalOutputTokens: run.checkpoint.usage?.outputTokens ?? 0,
    totalCostUsd: run.checkpoint.usage?.costUsd ?? 0,
    totalModelCalls: run.checkpoint.usage?.modelCalls ?? 0,
    usedModelIds: [...(run.checkpoint.usage?.modelIds ?? [])],
    manifestId: existingManifest?.manifestId ?? run.checkpoint.manifestId,
    defaultModelPrices: undefined,
    inputUnderestimate: 0,
  };

  // A tool whose declared effect is above the workspace level is always refused (LEVEL_CEILING_DENIED),
  // so offering it would only invite calls that fail and answers that misread the refusal. The model
  // is not shown it; a call by name still reaches the gateway and is refused there. The level comes
  // from the kernel's own deployment record, not the context's informational copy.
  const allToolDescriptors = tools.listTools().filter((t) => isEffectAllowedAtLevel(handles.deployment.level, t.effect));
  const toolDescriptors = allowedToolSet
    ? allToolDescriptors.filter((t) => allowedToolSet.has(t.name))
    : allToolDescriptors;
  const initialRoute = modelRouter
    ? await modelRouter.selectRoute(ctx, {
        ...(pinnedAgentDef?.model !== undefined ? { requestedModel: pinnedAgentDef.model } : {}),
        requireTools: toolDescriptors.length > 0,
        requireJsonSchema: task.outputSchema !== undefined,
      })
    : undefined;
  loop.manifestId = await pinRunManifest(
    rt,
    ctx,
    model,
    task,
    run,
    toolDescriptors,
    effectiveMaxSteps,
    pinnedAgentDef,
    pinnedReleaseId,
    initialRoute?.policyHash
  );

  // Build initial filtered context on step 0 (skips cleanly when resuming from checkpoint!)
  if (loop.step === 0 && loop.messages.length === 0) await buildInitialContext(loop);

  // A run that parked mid-turn on a call that waits (a commit action's approval) finishes that turn
  // first, before anything else enters the conversation: a model API takes nothing between a turn's
  // tool calls and their results. The waiting call is invoked again, so its guards decide now with
  // the resolution on record, and its result answers it. The signal that ended the wait is answered
  // by that result, so it is not delivered again as a separate untrusted note.
  if (loop.pendingTurn !== undefined) {
    const turn = loop.pendingTurn;
    if (task.signal && task.signal.kind === turn.wait.kind && task.signal.ref === turn.wait.ref) {
      loop.appliedSignalKey = signalKeyOf(task.signal);
    }
    const parked = await handles.withSpan(
      ctx,
      STEP_SPAN,
      async (span): Promise<TaskRecord | undefined> => {
        const again = await answerCalls(loop, span, turn.calls, turn.next, turn.precomputed);
        if (again) return again;
        loop.step++;
        await tasks.saveCheckpoint(span.ctx, run.id, snapshot(loop));
        span.setAttributes({ outcome: 'tool_calls' });
        return undefined;
      },
      { step: loop.step, resumed: true }
    );
    if (parked) return parked;
  }

  // Deliver each signal resolution into the conversation once.
  await deliverSignal(loop);

  const toolSpecs = toolDescriptors.map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: t.inputSchema as unknown as Record<string, unknown>,
  }));

  // What the run's model costs per token when no `model-router@1` is bound (see `pricingForStep`).
  loop.defaultModelPrices = !modelRouter && model.pricing ? await model.pricing(ctx, pinnedAgentDef?.model) : undefined;

  while (loop.step < effectiveMaxSteps) {
    const finished = await handles.withSpan(ctx, STEP_SPAN, (span) => runStep(loop, span, toolSpecs), { step: loop.step });
    if (finished) return finished;
  }

  if (synthesizeOnMaxSteps && !hasUnmetCriteriaWithoutTools(task, loop.observations)) {
    const synthesized = await handles.withSpan(
      ctx,
      STEP_SPAN,
      (span) => synthesizeAnswer(loop, span),
      { step: loop.step, synthesis: true }
    );
    if (synthesized) return synthesized;
  }

  await persistUsageCheckpointBestEffort(loop, ctx);
  return tasks.transitionTask(ctx, task.id, 'halted', {
    haltCode: HALT_MAX_STEPS_EXCEEDED,
    haltReason: `Task reached harness maxSteps (${effectiveMaxSteps}).`,
  });
};
