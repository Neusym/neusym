import {
  CONTEXT_KIND_TOOL_OUTPUT,
  GUARD_COMMIT_CONFLICT,
  POINT_CONTEXT_BUILD,
  toolContextSource,
  type ContextBuildInput,
} from '@neusym/contract-executor';
import type { TaskRecord } from '@neusym/contract-tasks';
import { CODE_INVALID_TOOL_ARGS, type ToolInvocationResult } from '@neusym/contract-tools';
import { stableJson, type ActiveSpan, type ContextItem, type RuntimeContext } from '@neusym/sdk';
import { snapshot, type RunLoop } from './run-loop.js';
import { selectEvidence } from './state.js';
import type { TurnCall } from './types.js';

/**
 * Answers one tool call in the conversation with its result, filtered through the `context.build`
 * filters only (redact secrets, strip cross-tenant data, mark taint), and records the observation.
 * Collectors do not run here: their items are step-0 context.
 */
export const answerCall = async (
  loop: RunLoop,
  stepCtx: RuntimeContext,
  tc: TurnCall,
  result: ToolInvocationResult
): Promise<void> => {
  const { task, tools } = loop;
  const { handles } = loop.rt;
  if (result.untrusted === true) loop.tainted = true;

  // `toolResult` tells the filters this one item is the gateway's result for this call.
  const toolSource = toolContextSource(tc.toolName);
  const toolItem: ContextItem = {
    id: tc.id,
    source: toolSource,
    tenantId: stepCtx.tenantId,
    kind: CONTEXT_KIND_TOOL_OUTPUT,
    content: result,
    tainted: result.untrusted === true,
  };
  const toolBuildInput: ContextBuildInput = {
    taskId: task.id,
    goalId: task.goalId,
    toolResult: { callId: tc.id, toolName: tc.toolName },
  };
  const toolDesc = tools.getTool(tc.toolName);
  const evidenceFields = toolDesc?.dataContract?.evidenceFields;
  const sourceEvidence = result.status === 'ok' && result.untrusted === false
    ? selectEvidence(evidenceFields, result.data)
    : undefined;
  const filteredToolItems = await handles.runContextFilters(
    POINT_CONTEXT_BUILD,
    stepCtx,
    toolBuildInput,
    [toolItem]
  );
  // Only the item that answers this call may stand in for its result. If a filter dropped it,
  // the model is told so; it never receives some other item under this call's id.
  const survived = filteredToolItems.find(
    (fi) => fi.id === tc.id && fi.kind === CONTEXT_KIND_TOOL_OUTPUT && fi.source === toolSource
  );
  if (survived?.tainted) loop.tainted = true;

  loop.messages.push({
    role: 'tool',
    toolCallId: tc.id,
    name: tc.toolName,
    content: JSON.stringify(survived ? survived.content : { status: 'filtered' }),
  });
  const visible = survived?.content as Partial<ToolInvocationResult> | undefined;
  const visibleEvidence = sourceEvidence && visible?.status === 'ok' && visible.untrusted === false &&
    survived?.tenantId === stepCtx.tenantId && !survived.tainted
    ? selectEvidence(evidenceFields, visible.data)
    : undefined;
  const matchesSource = visibleEvidence !== undefined && stableJson(visibleEvidence) === stableJson(sourceEvidence);
  loop.observations.push({
    ...(matchesSource ? { evidence: visibleEvidence } : {}),
    id: tc.id,
    toolName: tc.toolName,
    ...(toolDesc?.effect !== undefined ? { effect: toolDesc.effect } : {}),
    status: survived ? result.status : 'filtered',
    ...(result.code ? { code: result.code } : {}),
    ...(result.fetchedAtMs !== undefined ? { fetchedAtMs: result.fetchedAtMs } : {}),
    untrusted: result.untrusted === true || survived?.tainted === true,
    step: loop.step,
  });
};

/**
 * Invokes and answers a turn's tool calls in order, from `from`. A call whose result names
 * something to wait for (`wait`: an approval a person decides) parks the run there: the turn is
 * kept in the checkpoint and the task waits for that signal. Resuming invokes that call again and
 * goes on with the calls after it. Returns the task when the run parked, else nothing.
 */
export const answerCalls = async (
  loop: RunLoop,
  span: ActiveSpan,
  calls: readonly TurnCall[],
  from: number,
  initialPrecomputed?: Readonly<Record<string, ToolInvocationResult>>
): Promise<TaskRecord | undefined> => {
  const { task, run, tools, tasks, allowedToolSet, pinnedAgentDef } = loop;
  const { maxParallelToolCalls } = loop.rt;
  const stepCtx = span.ctx;
  const precomputed: Record<string, ToolInvocationResult> = initialPrecomputed ? { ...initialPrecomputed } : {};
  const invokeOne = async (tc: TurnCall): Promise<ToolInvocationResult> =>
    tc.argsParseError !== undefined
      ? { status: 'invalid_args', code: CODE_INVALID_TOOL_ARGS, reason: tc.argsParseError }
      : allowedToolSet !== undefined && !allowedToolSet.has(tc.toolName)
        ? {
            status: 'denied',
            code: 'TOOL_NOT_IN_ALLOWLIST',
            reason: `Tool "${tc.toolName}" is not in agent definition "${pinnedAgentDef!.id}" toolAllowlist.`,
          }
        : tools.invoke(stepCtx, {
            toolName: tc.toolName,
            args: tc.args,
            goalId: task.goalId,
            ...(task.scopeId !== undefined ? { scopeId: task.scopeId } : {}),
            tainted: loop.tainted,
            callId: tc.id,
          });

  const canParallelize = (idx: number, tc: TurnCall): boolean => {
    if (Object.hasOwn(precomputed, String(idx))) return false;
    if (tc.argsParseError !== undefined) return false;
    if (allowedToolSet !== undefined && !allowedToolSet.has(tc.toolName)) return false;
    const desc = tools.getTool(tc.toolName);
    return desc?.parallelSafe === true && desc.effect === 'read';
  };

  const isWaitResult = (r: ToolInvocationResult): r is ToolInvocationResult & { wait: NonNullable<ToolInvocationResult['wait']> } =>
    (r.status === 'require_approval' || r.status === 'ok') && r.wait !== undefined;

  const parkAt = async (
    idx: number,
    wait: { readonly kind: string; readonly ref: string },
    extraPrecomputed?: Readonly<Record<string, ToolInvocationResult>>
  ): Promise<TaskRecord> => {
    const kept: Record<string, ToolInvocationResult> = {};
    for (const [k, v] of Object.entries(precomputed)) {
      if (Number(k) > idx) kept[k] = v;
    }
    if (extraPrecomputed) {
      for (const [k, v] of Object.entries(extraPrecomputed)) {
        if (Number(k) > idx) kept[k] = v;
      }
    }
    loop.pendingTurn = {
      calls,
      next: idx,
      wait,
      ...(Object.keys(kept).length > 0 ? { precomputed: kept } : {}),
    };
    await tasks.saveCheckpoint(stepCtx, run.id, snapshot(loop));
    span.setAttributes({ outcome: 'waiting', waitKind: wait.kind, waitRef: wait.ref });
    return tasks.transitionTask(stepCtx, task.id, 'waiting', { waitingFor: wait });
  };

  for (let i = from; i < calls.length; i++) {
    if (maxParallelToolCalls > 1 && (stepCtx.mode ?? 'live') === 'live' && canParallelize(i, calls[i]!)) {
      let end = i + 1;
      while (
        end < calls.length &&
        end - i < maxParallelToolCalls &&
        canParallelize(end, calls[end]!)
      ) {
        end++;
      }
      if (end - i >= 2) {
        const batch = calls.slice(i, end);
        const settled = await Promise.allSettled(batch.map((tc) => invokeOne(tc)));
        for (let k = 0; k < batch.length; k++) {
          const entry = settled[k]!;
          if (entry.status === 'rejected') throw entry.reason;
          let result = entry.value;
          // A guard commit CAS conflict from concurrent budget updates denied the call before
          // execution: retry it alone sequentially so nothing ever runs twice.
          if (result.status === 'denied' && result.code === GUARD_COMMIT_CONFLICT) {
            result = await invokeOne(batch[k]!);
          }
          if (isWaitResult(result)) {
            // Preserve any already-completed non-waiting sibling results so resume does not
            // execute them a second time.
            const savedAfter: Record<string, ToolInvocationResult> = {};
            for (let m = k + 1; m < batch.length; m++) {
              const sib = settled[m]!;
              if (
                sib.status === 'fulfilled' &&
                !isWaitResult(sib.value) &&
                !(sib.value.status === 'denied' && sib.value.code === GUARD_COMMIT_CONFLICT)
              ) {
                savedAfter[String(i + m)] = sib.value;
              }
            }
            return parkAt(i + k, { kind: result.wait.kind, ref: result.wait.ref }, savedAfter);
          }
          await answerCall(loop, stepCtx, batch[k]!, result);
        }
        i = end - 1;
        continue;
      }
    }

    const tc = calls[i]!;
    const key = String(i);
    let result: ToolInvocationResult;
    if (Object.hasOwn(precomputed, key)) {
      result = precomputed[key]!;
      delete precomputed[key];
    } else {
      result = await invokeOne(tc);
    }
    if (isWaitResult(result)) {
      return parkAt(i, { kind: result.wait.kind, ref: result.wait.ref });
    }
    await answerCall(loop, stepCtx, tc, result);
  }
  loop.pendingTurn = undefined;
  return undefined;
};
