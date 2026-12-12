import {
  HALT_BUDGET_COST_EXCEEDED,
  HALT_BUDGET_DURATION_EXCEEDED,
  HALT_BUDGET_TOKENS_EXCEEDED,
  HALT_KILL_SWITCH_ACTIVE,
} from '@neusym/contract-budget';
import {
  EVENT_MODEL_CALLED,
  HALT_LEASE_LOST,
  type ExecutorStreamEvent,
  type ModelCalledPayload,
} from '@neusym/contract-executor';
import {
  spentModelUsageOf,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamChunk,
} from '@neusym/contract-model';
import type { ModelRouteDecision } from '@neusym/contract-model-router';
import type { RuntimeContext } from '@neusym/sdk';
import { HARNESS_KIT, MAX_ERROR_MESSAGE_CHARS, MODEL_CALL_SPAN } from './constants.js';
import { addUsage, type RunLoop } from './run-loop.js';
import { errorField, modelErrorCode } from './state.js';
import { createStreamChannelRedactor, type StreamChannelRedactor } from './stream-redactor.js';

const publishModelCall = (loop: RunLoop, callCtx: RuntimeContext, payload: ModelCalledPayload) =>
  loop.rt.handles.storeFor(callCtx).commit({
    events: [{ type: EVENT_MODEL_CALLED, source: HARNESS_KIT.id, traceId: callCtx.traceId, payload }],
  });

const invokeSingleModelCall = (
  loop: RunLoop,
  stepCtx: RuntimeContext,
  request: ModelRequest,
  hasFallback: boolean
): Promise<ModelResponse> =>
  loop.rt.handles.withSpan(
    stepCtx,
    MODEL_CALL_SPAN,
    async (span) => {
      const { task, run, model, budget, secrets, tasks, budgetScopeId, pinnedAgentDef, pinnedReleaseId } = loop;
      const { externalProxyBilling, streamListeners, watchdogIntervalMs } = loop.rt;
      const startedMs = span.ctx.nowMs();
      let effectiveRequest: ModelRequest = {
        ...request,
        ...(pinnedAgentDef?.model !== undefined && request.model === undefined ? { model: pinnedAgentDef.model } : {}),
        ...(pinnedAgentDef?.temperature !== undefined && request.temperature === undefined
          ? { temperature: pinnedAgentDef.temperature }
          : {}),
        ...(pinnedAgentDef?.effort !== undefined && request.reasoningEffort === undefined
          ? { reasoningEffort: pinnedAgentDef.effort }
          : {}),
      };
      // Some providers/models cannot combine `tools` and `responseSchema` in one request.
      if (
        effectiveRequest.tools?.length &&
        effectiveRequest.responseSchema !== undefined &&
        model.describeModel
      ) {
        const desc = await model.describeModel(span.ctx, effectiveRequest.model);
        if (desc?.capabilities?.supportsToolsWithJsonSchema === false) {
          const { responseSchema: _omit, ...withoutSchema } = effectiveRequest;
          effectiveRequest = withoutSchema;
        }
      }
      const callerMetadata = externalProxyBilling
        ? {
            ...(effectiveRequest.callerMetadata ?? {}),
            ...(run.claimEpoch !== undefined ? { claimEpoch: String(run.claimEpoch) } : {}),
            budgetScopeId,
          }
        : effectiveRequest.callerMetadata;
      // When `redactor@1` is bound, buffer a dynamic sliding lookbehind window per stream channel
      // so secrets of any length split across token deltas are redacted without corrupting offsets
      // or re-scanning the entire response from index 0 on every delta.
      const channelRedactors = new Map<string, StreamChannelRedactor>();
      const channelMeta = new Map<string, { id?: string; index?: number; toolName?: string }>();
      const broadcastChunk = (safeChunk: ModelStreamChunk): void => {
        const event: ExecutorStreamEvent = {
          tenantId: span.ctx.tenantId,
          taskId: task.id,
          runId: run.id,
          step: loop.step,
          ...(effectiveRequest.model !== undefined ? { modelId: effectiveRequest.model } : {}),
          chunk: safeChunk,
        };
        for (const listener of [...streamListeners]) {
          try {
            listener(event);
          } catch {
            // A throwing host stream subscriber must never break a run.
          }
        }
      };
      const emitChannelDelta = (channelKey: string, delta: string): void => {
        if (delta.length === 0) return;
        if (channelKey === 'text') {
          broadcastChunk({ type: 'text_delta', delta });
        } else if (channelKey === 'reasoning') {
          broadcastChunk({ type: 'reasoning_delta', delta });
        } else {
          const meta = channelMeta.get(channelKey);
          broadcastChunk({
            type: 'tool_call_delta',
            ...(meta?.id !== undefined ? { id: meta.id } : {}),
            ...(meta?.index !== undefined ? { index: meta.index } : {}),
            ...(meta?.toolName !== undefined ? { toolName: meta.toolName } : {}),
            argumentsDelta: delta,
          });
        }
      };
      const getChannelRedactor = (channelKey: string): StreamChannelRedactor => {
        let redactor = channelRedactors.get(channelKey);
        if (!redactor) {
          redactor = createStreamChannelRedactor(
            (text) => secrets!.redactText(span.ctx, text),
            () => secrets!.maxSecretLength?.(span.ctx) ?? 0
          );
          channelRedactors.set(channelKey, redactor);
        }
        return redactor;
      };
      const flushStreamBuffers = (): void => {
        if (!secrets) return;
        for (const [key, redactor] of channelRedactors) {
          emitChannelDelta(key, redactor.flush());
        }
      };
      const streamCallback =
        streamListeners.size > 0
          ? (chunk: ModelStreamChunk): void => {
              if (!secrets) {
                broadcastChunk(chunk);
                return;
              }
              if (chunk.type === 'text_delta') {
                emitChannelDelta('text', getChannelRedactor('text').push(chunk.delta));
              } else if (chunk.type === 'reasoning_delta') {
                emitChannelDelta('reasoning', getChannelRedactor('reasoning').push(chunk.delta));
              } else {
                const key = `tool:${chunk.id ?? chunk.index ?? 0}`;
                channelMeta.set(key, {
                  ...(chunk.id !== undefined ? { id: chunk.id } : {}),
                  ...(chunk.index !== undefined ? { index: chunk.index } : {}),
                  ...(chunk.toolName !== undefined ? { toolName: chunk.toolName } : {}),
                });
                emitChannelDelta(key, getChannelRedactor(key).push(chunk.argumentsDelta));
              }
            }
          : undefined;
      interface WatchdogAbortReason {
        readonly kind: 'kill_switch' | 'budget' | 'lease_lost';
        readonly code: string;
        readonly reason: string;
      }
      const abortController = new AbortController();
      let watchdogAbort: WatchdogAbortReason | undefined;
      let watchdogBusy = false;
      let watchdogStopped = false;

      const triggerAbort = (reason: WatchdogAbortReason): void => {
        if (watchdogStopped || watchdogAbort !== undefined) return;
        watchdogAbort = reason;
        abortController.abort(reason.code);
      };

      const runWatchdogCheck = async (): Promise<void> => {
        if (watchdogStopped || watchdogBusy || watchdogAbort !== undefined || abortController.signal.aborted) {
          return;
        }
        watchdogBusy = true;
        try {
          if (budget) {
            if (await budget.isKillSwitchEnabled(span.ctx)) {
              triggerAbort({
                kind: 'kill_switch',
                code: HALT_KILL_SWITCH_ACTIVE,
                reason: 'Kill switch activated while model call was in progress.',
              });
              return;
            }
            const ledger = await budget.getScopeBudget(span.ctx, budgetScopeId);
            if (ledger) {
              if (ledger.limits.maxTokens !== undefined && ledger.usedTokens >= ledger.limits.maxTokens) {
                triggerAbort({
                  kind: 'budget',
                  code: HALT_BUDGET_TOKENS_EXCEEDED,
                  reason: `Token budget exhausted on scope "${budgetScopeId}" (${ledger.usedTokens}/${ledger.limits.maxTokens}) while model call was in progress.`,
                });
                return;
              }
              if (ledger.limits.maxCostUsd !== undefined && ledger.usedCostUsd >= ledger.limits.maxCostUsd) {
                triggerAbort({
                  kind: 'budget',
                  code: HALT_BUDGET_COST_EXCEEDED,
                  reason: `Cost budget exhausted on scope "${budgetScopeId}" ($${ledger.usedCostUsd}/$${ledger.limits.maxCostUsd}) while model call was in progress.`,
                });
                return;
              }
              if (
                ledger.limits.maxDurationMs !== undefined &&
                ledger.firstActivityAtMs !== undefined &&
                span.ctx.nowMs() - ledger.firstActivityAtMs >= ledger.limits.maxDurationMs
              ) {
                triggerAbort({
                  kind: 'budget',
                  code: HALT_BUDGET_DURATION_EXCEEDED,
                  reason: `Wall-clock duration budget exhausted on scope "${budgetScopeId}" (${span.ctx.nowMs() - ledger.firstActivityAtMs}ms >= ${ledger.limits.maxDurationMs}ms).`,
                });
                return;
              }
            }
          }
          if (run.claimEpoch !== undefined) {
            const liveRun = await tasks.getRun(span.ctx, run.id);
            if (liveRun !== undefined && (liveRun.status !== 'running' || liveRun.claimEpoch !== run.claimEpoch)) {
              triggerAbort({
                kind: 'lease_lost',
                code: HALT_LEASE_LOST,
                reason: `Run "${run.id}" claim epoch ${run.claimEpoch} was superseded during model call.`,
              });
              return;
            }
          }
        } catch {
          // Transient poll failure; next tick re-checks.
        } finally {
          watchdogBusy = false;
        }
      };

      const callSignal = effectiveRequest.signal
        ? AbortSignal.any([effectiveRequest.signal, abortController.signal])
        : abortController.signal;
      const fullRequest: ModelRequest = {
        ...effectiveRequest,
        signal: callSignal,
        ...(callerMetadata !== undefined ? { callerMetadata } : {}),
        ...(streamCallback !== undefined ? { onStreamChunk: streamCallback } : {}),
      };
      const shouldWatch =
        watchdogIntervalMs > 0 &&
        (span.ctx.mode ?? 'live') === 'live' &&
        (budget !== undefined || run.claimEpoch !== undefined);
      const watchdogTimer = shouldWatch
        ? setInterval(() => {
            void runWatchdogCheck();
          }, watchdogIntervalMs)
        : undefined;

      let response: ModelResponse;
      try {
        response = await model.propose(fullRequest, span.ctx);
        flushStreamBuffers();
      } catch (err) {
        flushStreamBuffers();
        const tripped = watchdogAbort as WatchdogAbortReason | undefined;
        const errorCode = tripped?.code ?? modelErrorCode(err);
        const retryable = tripped === undefined && (err as { retryable?: unknown } | null)?.retryable !== false;
        const willFallback = hasFallback && retryable;
        const raw = tripped?.reason ?? (err instanceof Error ? err.message : String(err));
        const errorMessage = (secrets ? secrets.redactText(span.ctx, raw) : raw).slice(0, MAX_ERROR_MESSAGE_CHARS);
        const durationMs = Math.max(0, span.ctx.nowMs() - startedMs);
        const failedModelId = errorField(err, 'modelId') ?? fullRequest.model ?? model.id;
        const failedProvider = errorField(err, 'provider');
        span.setAttributes({
          modelDriver: model.id,
          ...(failedModelId !== model.id ? { modelId: failedModelId } : {}),
          ...(failedProvider !== undefined ? { provider: failedProvider } : {}),
          durationMs,
        });
        span.setError(errorCode);
        // A failure can still have spent tokens (a reply the provider's content filter blocked):
        // a driver reports them as `usage` on the error, and they are charged like any call.
        const spent = spentModelUsageOf(err);
        if (spent) addUsage(loop, failedModelId, spent);
        const usageKey = spent ? `${run.id}:${span.ctx.nextId('model-call')}` : undefined;
        try {
          await publishModelCall(loop, span.ctx, {
            taskId: task.id,
            runId: run.id,
            goalId: task.goalId,
            ...(task.scopeId !== undefined ? { scopeId: task.scopeId } : {}),
            modelId: failedModelId,
            ...(failedProvider !== undefined ? { provider: failedProvider } : {}),
            inputTokens: spent?.inputTokens ?? 0,
            outputTokens: spent?.outputTokens ?? 0,
            ...(spent?.cachedInputTokens !== undefined ? { cachedInputTokens: spent.cachedInputTokens } : {}),
            ...(spent?.reasoningTokens !== undefined ? { reasoningTokens: spent.reasoningTokens } : {}),
            costUsd: spent?.costUsd ?? 0,
            ...(usageKey !== undefined ? { usageKey } : {}),
            status: 'error',
            step: loop.step,
            durationMs,
            manifestId: loop.manifestId,
            ...(pinnedAgentDef !== undefined ? { agentDefId: pinnedAgentDef.id } : {}),
            ...(pinnedReleaseId !== undefined ? { releaseId: pinnedReleaseId } : {}),
            ...(externalProxyBilling ? { billingDelegated: true } : {}),
            errorCode,
            errorMessage,
          });
        } catch {
          // Recording the failure must never replace the failure itself.
        }
        // Settle or release the reservation with the exact same `usageKey` published above
        // whenever this attempt ends the step (last candidate OR non-retryable refusal), so
        // the call is never double-charged when the `model.called` event is delivered.
        if (!willFallback && !externalProxyBilling) {
          try {
            if (spent && usageKey !== undefined) {
              // Settles the step's reservation with what the call actually used.
              await budget?.recordModelUsage(span.ctx, budgetScopeId, spent, usageKey);
            } else {
              // The call used none of the tokens reserved for it.
              await budget?.releaseTokenReservation(span.ctx, budgetScopeId);
            }
          } catch {
            // An unreleased reservation lapses; it must not replace the failure either.
          }
        }
        if (tripped !== undefined) {
          throw Object.assign(new Error(tripped.reason), {
            code: tripped.code,
            watchdogKind: tripped.kind,
            retryable: false,
          });
        }
        throw err;
      } finally {
        watchdogStopped = true;
        if (watchdogTimer !== undefined) clearInterval(watchdogTimer);
      }
      const durationMs = Math.max(0, span.ctx.nowMs() - startedMs);
      addUsage(loop, response.modelId, response.usage);

      // The event is the durable record (observability, diagnostics, replay); the synchronous
      // charge makes the next step's budget check see it. Both carry one usage key, so the
      // call is counted once however the two arrive.
      const usageKey = `${run.id}:${span.ctx.nextId('model-call')}`;
      const argsParseErrors = response.toolCalls.filter((tc) => tc.argsParseError !== undefined).length;
      // The call is paid for either way: a failed publish must not leave it uncounted (the same
      // usage key makes a later event delivery count it once).
      try {
        await publishModelCall(loop, span.ctx, {
          taskId: task.id,
          runId: run.id,
          goalId: task.goalId,
          ...(task.scopeId !== undefined ? { scopeId: task.scopeId } : {}),
          modelId: response.modelId,
          ...(response.provider !== undefined ? { provider: response.provider } : {}),
          inputTokens: response.usage.inputTokens,
          outputTokens: response.usage.outputTokens,
          ...(response.usage.cachedInputTokens !== undefined
            ? { cachedInputTokens: response.usage.cachedInputTokens }
            : {}),
          ...(response.usage.reasoningTokens !== undefined
            ? { reasoningTokens: response.usage.reasoningTokens }
            : {}),
          costUsd: response.usage.costUsd,
          usageKey,
          status: 'ok',
          step: loop.step,
          durationMs,
          finishReason: response.finishReason,
          toolCallCount: response.toolCalls.length,
          toolNames: response.toolCalls.map((tc) => tc.toolName),
          argsParseErrors,
          manifestId: loop.manifestId,
          ...(pinnedAgentDef !== undefined ? { agentDefId: pinnedAgentDef.id } : {}),
          ...(pinnedReleaseId !== undefined ? { releaseId: pinnedReleaseId } : {}),
          ...(externalProxyBilling ? { billingDelegated: true } : {}),
        });
      } finally {
        if (!externalProxyBilling) {
          await budget?.recordModelUsage(span.ctx, budgetScopeId, response.usage, usageKey);
        }
      }
      span.setAttributes({
        modelId: response.modelId,
        ...(response.provider !== undefined ? { provider: response.provider } : {}),
        inputTokens: response.usage.inputTokens,
        outputTokens: response.usage.outputTokens,
        ...(response.usage.cachedInputTokens !== undefined
          ? { cachedInputTokens: response.usage.cachedInputTokens }
          : {}),
        ...(response.usage.reasoningTokens !== undefined
          ? { reasoningTokens: response.usage.reasoningTokens }
          : {}),
        costUsd: response.usage.costUsd,
        finishReason: response.finishReason,
        toolCalls: response.toolCalls.length,
        durationMs,
      });
      const lateAbort = watchdogAbort as WatchdogAbortReason | undefined;
      if (lateAbort !== undefined) {
        throw Object.assign(new Error(lateAbort.reason), {
          code: lateAbort.code,
          watchdogKind: lateAbort.kind,
          retryable: false,
        });
      }
      return response;
    },
    { step: loop.step }
  );

/**
 * Executes a model call, failing over across `route.candidates` on retryable errors when
 * `model-router@1` is loaded, and recording model health/failover outcomes deterministically.
 */
export const callModel = async (
  loop: RunLoop,
  stepCtx: RuntimeContext,
  request: ModelRequest,
  route?: ModelRouteDecision
): Promise<ModelResponse> => {
  const { model, modelRouter } = loop;
  const candidates: readonly (string | undefined)[] =
    modelRouter && route && route.candidates.length > 0 ? route.candidates : [request.model];

  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i];
    const isLast = i === candidates.length - 1;
    const nextCandidate = !isLast ? candidates[i + 1] : undefined;
    const hasFallback = !isLast && nextCandidate !== undefined;
    const attemptRequest: ModelRequest =
      candidate !== undefined ? { ...request, model: candidate } : request;
    try {
      const response = await invokeSingleModelCall(loop, stepCtx, attemptRequest, hasFallback);
      if (modelRouter && route) {
        try {
          await modelRouter.recordOutcome(stepCtx, {
            routeId: route.routeId,
            modelId: candidate ?? response.modelId,
            ok: true,
            policyHash: route.policyHash,
          });
        } catch {
          // Health bookkeeping must never fail a completed model call.
        }
      }
      return response;
    } catch (err) {
      const retryable = (err as { retryable?: unknown } | null)?.retryable !== false;
      const retryAfterRaw = (err as { retryAfterMs?: unknown } | null)?.retryAfterMs;
      const retryAfterMs =
        typeof retryAfterRaw === 'number' && Number.isFinite(retryAfterRaw) && retryAfterRaw >= 0
          ? retryAfterRaw
          : undefined;
      const canFallback = hasFallback && retryable;
      if (modelRouter && route) {
        try {
          await modelRouter.recordOutcome(stepCtx, {
            routeId: route.routeId,
            modelId: candidate ?? errorField(err, 'modelId') ?? model.id,
            ok: false,
            errorCode: modelErrorCode(err),
            retryable,
            ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
            ...(canFallback ? { fallbackToModelId: nextCandidate } : {}),
            policyHash: route.policyHash,
          });
        } catch {
          // Health bookkeeping must never mask the model error.
        }
      }
      if (!canFallback) {
        throw err;
      }
    }
  }
  throw new Error('Model router returned no candidates to execute.');
};
