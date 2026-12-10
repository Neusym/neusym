import { EVENT_BUDGET_EXCEEDED, type BudgetExceededPayload } from '@neusym/contract-budget';
import {
  EVENT_CONVERGENCE_STALLED,
  HALT_SAME_SAW_REPEATED,
  type ConvergenceStalledPayload,
} from '@neusym/contract-convergence';
import {
  EVENT_RUN_RECOVERED,
  type DefectOwnerLayer,
  type DefectSeverity,
  type DefectSignalTier,
  type RunRecoveredPayload,
} from '@neusym/contract-diagnostics';
import { EVENT_GUARD_REFUSED, KERNEL_EVENT_SOURCE, type GuardRefusedPayload } from '@neusym/contract-events';
import {
  EVENT_AGENT_TOOL_CALLED,
  EVENT_MODEL_CALLED,
  HALT_LOOP_DETECTED,
  type AgentToolCalledPayload,
  type ModelCalledPayload,
} from '@neusym/contract-executor';
import { EVENT_INTAKE_ACCEPTED, EVENT_INTAKE_REJECTED, type IntakeRejectedPayload } from '@neusym/contract-intake';
import { EVENT_PLAN_STEP_FAILED, type PlanStepFailedPayload } from '@neusym/contract-planner';
import { EVENT_REVIEW_COMPLETED, type ReviewCompletedPayload } from '@neusym/contract-review';
import { EVENT_SAGA_COMPENSATION_FAILED, type SagaCompensationFailedPayload } from '@neusym/contract-saga';
import { EVENT_TASK_CHANGED, type TaskChangedPayload } from '@neusym/contract-tasks';
import { EVENT_ACTION_COMPLETED, type ActionCompletedPayload } from '@neusym/contract-tools';
import { captureAllows, captureOf, type KitInstance, type RuntimeContext } from '@neusym/sdk';
import { trackSessionId } from './classification.js';
import { DIAGNOSTICS_KIT, MAX_CAS_ATTEMPTS, RUNS, TERMINAL_STATUSES } from './constants.js';
import { increment, isCasConflict, round } from './helpers.js';
import { defineDefectIfAbsent, tagRunDefectWithOptions } from './port.js';
import { apply, resolveRun } from './store.js';
import type { DiagnosticsRuntime, StoredSummary } from './types.js';

const MAX_CLOSED_TOKEN_CHARS = 64;
const MAX_RECOVERED_ENTRIES = 16;

/** Strips any character outside closed identifier/code tokens so untrusted prose can never launder through deterministic summaries. */
function sanitizeClosedToken(raw: string | undefined, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  const cleaned = raw.replace(/[^A-Za-z0-9._:@/-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, MAX_CLOSED_TOKEN_CHARS);
  return cleaned.length > 0 ? cleaned : fallback;
}

async function emitRecoveredIfEligible(
  rt: DiagnosticsRuntime,
  ctx: RuntimeContext,
  runId: string
): Promise<void> {
  if (!rt.autoDefectRules.emitRecoveredRuns) return;
  if ((ctx.mode ?? 'live') !== 'live' || !captureAllows(captureOf(ctx), 'metadata')) return;
  const store = rt.handles.storeFor(ctx);
  for (let attempt = 1; ; attempt++) {
    const doc = await store.get<StoredSummary>(RUNS, runId);
    if (!doc) return;
    const s = doc.data;
    if (s.mode !== 'live' || s.evalRunId !== undefined || s.recoveredEmitted === true) return;
    if (s.toolFailures <= 0 && s.refusals <= 0) return;
    const failedTools = Object.entries(s.tools)
      .filter(([, stats]) => stats.failed > 0)
      .map(([name]) => sanitizeClosedToken(name, 'tool'))
      .slice(0, MAX_RECOVERED_ENTRIES);
    const recoveredTools = Object.entries(s.tools)
      .filter(([, stats]) => stats.failed > 0 && stats.calls > stats.failed)
      .map(([name]) => sanitizeClosedToken(name, 'tool'))
      .slice(0, MAX_RECOVERED_ENTRIES);
    const failedCodeSet = new Set<string>();
    for (const stats of Object.values(s.tools)) {
      if (stats.failed <= 0) continue;
      for (const code of Object.keys(stats.outcomes)) {
        failedCodeSet.add(sanitizeClosedToken(code, 'TOOL_ERROR'));
      }
    }
    const failedCodes = [...failedCodeSet].slice(0, MAX_RECOVERED_ENTRIES);
    const refusalCodeSet = new Set<string>();
    for (const stats of Object.values(s.refusedBy)) {
      for (const code of Object.keys(stats.codes)) {
        refusalCodeSet.add(sanitizeClosedToken(code, 'GUARD_DENIED'));
      }
    }
    const refusalCodes = [...refusalCodeSet].slice(0, MAX_RECOVERED_ENTRIES);
    const payload: RunRecoveredPayload = {
      runId: s.runId,
      ...(s.taskId !== undefined ? { taskId: s.taskId } : {}),
      ...(s.agentDefId !== undefined ? { agentDefId: s.agentDefId } : {}),
      failedTools,
      ...(failedCodes.length > 0 ? { failedCodes } : {}),
      ...(recoveredTools.length > 0 ? { recoveredTools } : {}),
      refusalCodes,
      steps: s.steps,
      costUsd: s.costUsd,
    };
    const nextSummary: StoredSummary = { ...s, recoveredEmitted: true };
    try {
      await store.commit({
        writes: [
          {
            kind: 'put',
            collection: RUNS,
            id: runId,
            data: nextSummary as unknown as Record<string, unknown>,
            expectedVersion: doc.version,
          },
        ],
        events: [
          {
            type: EVENT_RUN_RECOVERED,
            source: DIAGNOSTICS_KIT.id,
            traceId: s.traceId,
            payload,
          },
        ],
      });
      return;
    } catch (err) {
      if (!isCasConflict(err) || attempt >= MAX_CAS_ATTEMPTS) throw err;
    }
  }
}

async function synthesizeAutoDefect(
  rt: DiagnosticsRuntime,
  ctx: RuntimeContext,
  spec: {
    readonly runId?: string;
    readonly taskId?: string;
    readonly defectId: string;
    readonly title: string;
    readonly severity: DefectSeverity;
    readonly ownerLayer: DefectOwnerLayer;
    readonly signalTier: DefectSignalTier;
    readonly summary: string;
    readonly dedupeKey: string;
  }
): Promise<void> {
  if (!rt.autoDefectRules.enabled) return;
  if ((ctx.mode ?? 'live') !== 'live' || !captureAllows(captureOf(ctx), 'metadata')) return;
  const runDoc = await resolveRun(rt, ctx, {
    ...(spec.runId !== undefined ? { runId: spec.runId } : {}),
    ...(spec.taskId !== undefined ? { taskId: spec.taskId } : {}),
  });
  if (!runDoc || runDoc.data.mode !== 'live' || runDoc.data.evalRunId !== undefined) return;
  // The rule's severity and owner layer are a default: a definition already there (one an operator
  // retuned) is kept as it is.
  await defineDefectIfAbsent(rt, ctx, {
    id: spec.defectId,
    title: spec.title,
    severity: spec.severity,
    ownerLayer: spec.ownerLayer,
  });
  await tagRunDefectWithOptions(
    rt,
    ctx,
    {
      runId: runDoc.data.runId,
      defectId: spec.defectId,
      source: 'verifier',
      summary: spec.summary,
      dedupeKey: spec.dedupeKey,
    },
    true,
    spec.signalTier
  );
}

function inferHaltOwnerLayer(haltCode: string): {
  readonly defectId: string;
  readonly title: string;
  readonly severity: DefectSeverity;
  readonly ownerLayer: DefectOwnerLayer;
} {
  if (haltCode === HALT_SAME_SAW_REPEATED) {
    return {
      defectId: 'auto.convergence.same_saw_repeated',
      title: 'Repeated identical failure state without progress (SAW stall)',
      severity: 'high',
      ownerLayer: 'harness_memory',
    };
  }
  if (haltCode === HALT_LOOP_DETECTED) {
    return {
      defectId: 'auto.loop.detected',
      title: 'Repeated identical tool call loop detected',
      severity: 'medium',
      ownerLayer: 'loop_check',
    };
  }
  if (haltCode.startsWith('MODEL_')) {
    const slug = haltCode.toLowerCase().replace(/[^a-z0-9._-]+/g, '_');
    return {
      defectId: `auto.model.${slug}`,
      title: `Model routing/execution failure (${haltCode})`,
      severity: 'medium',
      ownerLayer: 'model_route',
    };
  }
  const slug = haltCode.toLowerCase().replace(/[^a-z0-9._-]+/g, '_');
  return {
    defectId: `auto.halt.${slug}`,
    title: `Automated halt defect (${haltCode})`,
    severity: 'medium',
    ownerLayer: 'loop_check',
  };
}

export function createDiagnosticsEvents(rt: DiagnosticsRuntime): NonNullable<KitInstance['events']> {
  return {
    [EVENT_TASK_CHANGED]: async (ev, ctx) => {
      const p = (ev.payload ?? {}) as Partial<TaskChangedPayload>;
      if (p.status === undefined) return;
      const status = p.status;
      const taskId = p.taskId ?? ev.taskId;
      // The payload names the task that changed and its run. The envelope names the work that
      // committed the change, which can be another task's run (one run's spend halting another
      // task): its run is used only when the payload is about the envelope's own task.
      const ownWork = p.taskId === undefined || p.taskId === ev.taskId;
      // A task without a run yet (created, queued) has no run summary, only its session's count.
      const runId = p.runId ?? (ownWork ? ev.runId : undefined);
      await apply(rt, ctx, ev, {
        ...(runId !== undefined ? { runId } : {}),
        ...(ownWork ? {} : { existingRunOnly: true }),
        run: (s) => {
          if (p.taskId !== undefined) s.taskId = p.taskId;
          if (p.evalRunId !== undefined) s.evalRunId = p.evalRunId;
          s.status = status;
          if (p.haltCode !== undefined) s.haltCode = p.haltCode;
          else delete s.haltCode;
          // A run that moved on (resumed, or ended) is no longer waiting on a failed model call.
          if (status !== 'running') s.interrupted = false;
        },
        session: (s) => {
          // Another task's change (one run's spend halting another task) belongs to that task's
          // own session: counting it here would add a foreign run and outcome to this one.
          if (!ownWork) return;
          if (taskId !== undefined && trackSessionId(s.taskIds, s._seenTaskIds!, taskId)) s.tasks++;
          if (runId !== undefined && trackSessionId(s.runIds, s._seenRunIds!, runId)) s.runs++;
          if (TERMINAL_STATUSES.has(status)) increment(s.outcomes, status);
        },
      });
      if (
        rt.autoDefectRules.enabled &&
        (status === 'halted' || status === 'failed') &&
        typeof p.haltCode === 'string' &&
        rt.autoDefectRules.haltCodes.has(p.haltCode)
      ) {
        const closedHalt = sanitizeClosedToken(p.haltCode, 'HALT');
        const meta = inferHaltOwnerLayer(p.haltCode);
        await synthesizeAutoDefect(rt, ctx, {
          ...(runId !== undefined ? { runId } : {}),
          ...(taskId !== undefined ? { taskId } : {}),
          ...meta,
          signalTier: 'deterministic',
          summary: `Run ended ${status} with halt code ${closedHalt}.`,
          dedupeKey: `auto-halt:${closedHalt}`,
        });
      }
      if (status === 'completed' && runId !== undefined) {
        await emitRecoveredIfEligible(rt, ctx, runId);
      }
    },

    [EVENT_MODEL_CALLED]: async (ev, ctx) => {
      const p = (ev.payload ?? {}) as Partial<ModelCalledPayload>;
      const runId = ev.runId ?? p.runId;
      // An error message may quote content; it is kept only for work that may keep content.
      const keepMessage = captureAllows(captureOf(ctx), 'content');
      await apply(rt, ctx, ev, {
        ...(runId !== undefined ? { runId } : {}),
        run: (s) => {
          s.modelCalls++;
          if (p.taskId !== undefined) s.taskId ??= p.taskId;
          if (p.manifestId !== undefined) s.manifestId = p.manifestId;
          if (p.agentDefId !== undefined) s.agentDefId = p.agentDefId;
          if (p.releaseId !== undefined) s.releaseId = p.releaseId;
          if (p.step !== undefined) s.steps = Math.max(s.steps, p.step + 1);
          s.modelMs += p.durationMs ?? 0;
          if (p.modelId !== undefined) {
            if (!s.modelIds.includes(p.modelId)) s.modelIds.push(p.modelId);
            s.costByModel ??= {};
            s.costByModel[p.modelId] = round((s.costByModel[p.modelId] ?? 0) + (p.costUsd ?? 0));
          }
          s.inputTokens += p.inputTokens ?? 0;
          s.outputTokens += p.outputTokens ?? 0;
          s.costUsd = round(s.costUsd + (p.costUsd ?? 0));
          if (typeof p.argsParseErrors === 'number' && p.argsParseErrors > 0) {
            s.argsParseErrorCount = (s.argsParseErrorCount ?? 0) + p.argsParseErrors;
          }
          if (p.status === 'error') {
            s.modelErrors++;
            s.interrupted = true;
            s.lastModelError = {
              code: p.errorCode ?? 'MODEL_CALL_FAILED',
              ...(keepMessage && p.errorMessage !== undefined ? { message: p.errorMessage } : {}),
              ...(p.step !== undefined ? { step: p.step } : {}),
            };
            return;
          }
          // review #93: the run recovered; an earlier transient model error no longer decides its
          // category (modelErrors still counts it).
          s.interrupted = false;
          delete s.lastModelError;
        },
        session: (s) => {
          s.modelCalls++;
          s.inputTokens += p.inputTokens ?? 0;
          s.outputTokens += p.outputTokens ?? 0;
          s.costUsd = round(s.costUsd + (p.costUsd ?? 0));
          if (p.status === 'error') {
            s.modelErrors++;
          }
        },
      });
      if (rt.autoDefectRules.enabled && runId !== undefined) {
        const doc = await rt.handles.storeFor(ctx).get<StoredSummary>(RUNS, runId);
        if (doc) {
          const threshold = rt.autoDefectRules.modelErrorThreshold;
          if ((doc.data.argsParseErrorCount ?? 0) >= threshold && (p.argsParseErrors ?? 0) > 0) {
            await synthesizeAutoDefect(rt, ctx, {
              runId,
              ...(p.taskId !== undefined ? { taskId: p.taskId } : ev.taskId !== undefined ? { taskId: ev.taskId } : {}),
              defectId: 'auto.model.args_parse_error',
              title: 'Repeated malformed tool-call JSON arguments from model',
              severity: 'medium',
              ownerLayer: 'prompt',
              signalTier: 'deterministic',
              summary: `Model produced ${doc.data.argsParseErrorCount} malformed tool argument payload(s).`,
              dedupeKey: 'auto-model:args_parse_error',
            });
          }
          if (p.status === 'error' && doc.data.modelErrors >= threshold) {
            const closedErr = sanitizeClosedToken(p.errorCode, 'MODEL_CALL_FAILED');
            const slug = closedErr.toLowerCase().replace(/[^a-z0-9._-]+/g, '_');
            await synthesizeAutoDefect(rt, ctx, {
              runId,
              ...(p.taskId !== undefined ? { taskId: p.taskId } : ev.taskId !== undefined ? { taskId: ev.taskId } : {}),
              defectId: `auto.model.${slug}`,
              title: `Repeated model call error (${closedErr})`,
              severity: 'medium',
              ownerLayer: 'model_route',
              signalTier: 'deterministic',
              summary: `Model error ${closedErr} occurred ${doc.data.modelErrors} time(s).`,
              dedupeKey: `auto-model-error:${closedErr}`,
            });
          }
        }
      }
    },

    [EVENT_AGENT_TOOL_CALLED]: async (ev, ctx) => {
      // A tool call inside an external agent (a CLI agent's own Edit or Bash): counted like a
      // tools@1 call, under the adapter's name, so a run's summary shows what the agent did.
      const p = (ev.payload ?? {}) as Partial<AgentToolCalledPayload>;
      if (p.toolName === undefined) return;
      const toolName = `${p.adapter ?? 'agent'}:${p.toolName}`;
      const runId = ev.runId ?? p.runId;
      await apply(rt, ctx, ev, {
        ...(runId !== undefined ? { runId } : {}),
        run: (s) => {
          if (!Object.hasOwn(s.tools, toolName)) {
            s.tools[toolName] = { calls: 0, failed: 0, outcomes: {} };
          }
          const stats = s.tools[toolName]!;
          stats.calls++;
          s.toolCalls++;
          if (p.status !== 'ok') {
            stats.failed++;
            s.toolFailures++;
            increment(stats.outcomes, p.exitCode !== undefined ? `exit ${p.exitCode}` : 'error');
          }
        },
        session: (s) => {
          s.toolCalls++;
          if (p.status !== 'ok') s.toolFailures++;
          if (runId === undefined) s.toolCallsOutsideRuns++;
        },
      });
      // External CLI agent self-reports are untrusted: always keep at `signalTier: 'heuristic'`.
      if (rt.autoDefectRules.enabled && p.status !== 'ok' && runId !== undefined) {
        const doc = await rt.handles.storeFor(ctx).get<StoredSummary>(RUNS, runId);
        const failed = doc?.data.tools[toolName]?.failed ?? 0;
        if (failed >= rt.autoDefectRules.toolFailureThreshold) {
          const closedTool = sanitizeClosedToken(toolName, 'agent_tool');
          const slug = closedTool.toLowerCase().replace(/[^a-z0-9._-]+/g, '_');
          await synthesizeAutoDefect(rt, ctx, {
            runId,
            ...(p.taskId !== undefined ? { taskId: p.taskId } : ev.taskId !== undefined ? { taskId: ev.taskId } : {}),
            defectId: `auto.agent_tool.${slug}`,
            title: `Repeated external agent tool failure (${closedTool})`,
            severity: 'low',
            ownerLayer: 'prompt',
            signalTier: 'heuristic',
            summary: `External agent tool ${closedTool} reported ${failed} failure(s).`,
            dedupeKey: `auto-agent-tool:${closedTool}`,
          });
        }
      }
    },

    [EVENT_ACTION_COMPLETED]: async (ev, ctx) => {
      const p = (ev.payload ?? {}) as Partial<ActionCompletedPayload>;
      if (p.toolName === undefined) return;
      const toolName = p.toolName;
      // Tool calls made outside a run (direct invocations) count for their session only.
      const runId = ev.runId ?? p.runId;
      await apply(rt, ctx, ev, {
        ...(runId !== undefined ? { runId } : {}),
        run: (s) => {
          if (!Object.hasOwn(s.tools, toolName)) {
            s.tools[toolName] = { calls: 0, failed: 0, outcomes: {} };
          }
          const stats = s.tools[toolName]!;
          stats.calls++;
          s.toolCalls++;
          if (p.status !== 'ok') {
            stats.failed++;
            s.toolFailures++;
            increment(stats.outcomes, p.code ?? p.status ?? 'unknown');
          }
        },
        session: (s) => {
          s.toolCalls++;
          if (p.status !== 'ok') s.toolFailures++;
          if (runId === undefined) s.toolCallsOutsideRuns++;
        },
      });
      if (rt.autoDefectRules.enabled && p.status !== 'ok' && runId !== undefined) {
        const closedTool = sanitizeClosedToken(toolName, 'tool');
        const closedCode = sanitizeClosedToken(p.code ?? p.status, 'TOOL_ERROR');
        if (rt.autoDefectRules.onMcpSchemaDrift && p.code === 'MCP_SCHEMA_DRIFT') {
          await synthesizeAutoDefect(rt, ctx, {
            runId,
            ...(p.taskId !== undefined ? { taskId: p.taskId } : ev.taskId !== undefined ? { taskId: ev.taskId } : {}),
            defectId: 'auto.tool.mcp_schema_drift',
            title: 'MCP connector schema drift detected',
            severity: 'high',
            ownerLayer: 'harness_tool',
            signalTier: 'deterministic',
            summary: `Tool ${closedTool} failed with code MCP_SCHEMA_DRIFT.`,
            dedupeKey: `auto-mcp-drift:${closedTool}`,
          });
          return;
        }
        const doc = await rt.handles.storeFor(ctx).get<StoredSummary>(RUNS, runId);
        const failed = doc?.data.tools[toolName]?.failed ?? 0;
        if (failed >= rt.autoDefectRules.toolFailureThreshold) {
          const isInvalidArgs = p.status === 'invalid_args' || p.code === 'INVALID_ARGS';
          const slug = closedTool.toLowerCase().replace(/[^a-z0-9._-]+/g, '_');
          await synthesizeAutoDefect(rt, ctx, {
            runId,
            ...(p.taskId !== undefined ? { taskId: p.taskId } : ev.taskId !== undefined ? { taskId: ev.taskId } : {}),
            defectId: isInvalidArgs ? `auto.tool.invalid_args.${slug}` : `auto.tool.failure.${slug}`,
            title: isInvalidArgs
              ? `Repeated invalid arguments to tool (${closedTool})`
              : `Repeated tool execution failure (${closedTool})`,
            severity: 'medium',
            ownerLayer: isInvalidArgs ? 'prompt' : 'harness_tool',
            signalTier: 'deterministic',
            summary: `Tool ${closedTool} failed ${failed} time(s) with code ${closedCode}.`,
            dedupeKey: `auto-tool:${closedTool}:${isInvalidArgs ? 'invalid_args' : 'failure'}`,
          });
        }
      }
    },

    [EVENT_GUARD_REFUSED]: async (ev, ctx) => {
      // Only the kernel publishes refusals; it refuses the event type from every kit.
      if (ev.source !== KERNEL_EVENT_SOURCE) return;
      const p = (ev.payload ?? {}) as Partial<GuardRefusedPayload>;
      if (p.point === undefined) return;
      const point = p.point;
      const decidedBy = p.decidedBy ?? KERNEL_EVENT_SOURCE;
      const refusedKey = `${point} ${decidedBy}`;
      const code = p.code ?? 'GUARD_DENIED';
      await apply(rt, ctx, ev, {
        ...(ev.runId !== undefined ? { runId: ev.runId } : {}),
        run: (s) => {
          if (!Object.hasOwn(s.refusedBy, refusedKey)) {
            s.refusedBy[refusedKey] = { point, decidedBy, count: 0, codes: {} };
          }
          const stats = s.refusedBy[refusedKey]!;
          stats.count++;
          s.refusals++;
          increment(stats.codes, code);
        },
        session: (s) => {
          s.refusals++;
          if (ev.runId === undefined) s.refusalsOutsideRuns++;
        },
      });
      if (rt.autoDefectRules.enabled && ev.runId !== undefined) {
        const doc = await rt.handles.storeFor(ctx).get<StoredSummary>(RUNS, ev.runId);
        let codeTotal = 0;
        for (const stats of Object.values(doc?.data.refusedBy ?? {})) {
          codeTotal += stats.codes[code] ?? 0;
        }
        if (codeTotal >= rt.autoDefectRules.guardRefusalThreshold) {
          const closedCode = sanitizeClosedToken(code, 'GUARD_DENIED');
          const closedPoint = sanitizeClosedToken(point, 'guard');
          const slug = closedCode.toLowerCase().replace(/[^a-z0-9._-]+/g, '_');
          await synthesizeAutoDefect(rt, ctx, {
            runId: ev.runId,
            ...(ev.taskId !== undefined ? { taskId: ev.taskId } : {}),
            defectId: `auto.guard.${slug}`,
            title: `Repeated guard refusal (${closedCode})`,
            severity: 'medium',
            ownerLayer: 'policy_rule',
            signalTier: 'deterministic',
            summary: `Guard refused ${codeTotal} time(s) at ${closedPoint} with code ${closedCode}.`,
            dedupeKey: `auto-guard:${closedCode}`,
          });
        }
      }
    },

    [EVENT_CONVERGENCE_STALLED]: async (ev, ctx) => {
      if (!rt.autoDefectRules.enabled) return;
      const p = (ev.payload ?? {}) as Partial<ConvergenceStalledPayload>;
      const haltCode = p.haltCode ?? HALT_SAME_SAW_REPEATED;
      if (!rt.autoDefectRules.haltCodes.has(haltCode) && !rt.autoDefectRules.haltCodes.has(HALT_SAME_SAW_REPEATED)) {
        return;
      }
      const closedScope = sanitizeClosedToken(p.scopeId, 'unknown');
      const closedStage = sanitizeClosedToken(p.stageReached, 'unknown');
      const closedSaw = sanitizeClosedToken(p.sawHash, 'saw');
      await synthesizeAutoDefect(rt, ctx, {
        ...(ev.runId !== undefined ? { runId: ev.runId } : {}),
        ...(ev.taskId !== undefined ? { taskId: ev.taskId } : {}),
        defectId: 'auto.convergence.same_saw_repeated',
        title: 'Repeated identical failure state without progress (SAW stall)',
        severity: 'high',
        ownerLayer: 'harness_memory',
        signalTier: 'deterministic',
        summary: `Convergence stalled in scope ${closedScope} at stage ${closedStage} after ${p.attempts ?? 0} attempt(s).`,
        dedupeKey: `auto-convergence:${closedScope}:${closedSaw}`,
      });
    },

    [EVENT_REVIEW_COMPLETED]: async (ev, ctx) => {
      if (!rt.autoDefectRules.enabled || !rt.autoDefectRules.onReviewRejected) return;
      const p = (ev.payload ?? {}) as Partial<ReviewCompletedPayload>;
      if (p.status !== 'rejected') return;
      // The event is committed from a reviewer's run (or the arbiter's context), so its envelope
      // never names the work under review: the defect belongs to the reviewed task's latest run, or,
      // for an action or artifact, to the run of the task that requested the review.
      const taskId = p.subjectKind === 'task' ? p.subjectId : p.parentTaskId;
      if (taskId === undefined) return;
      const closedReviewId = sanitizeClosedToken(p.reviewId, 'unknown');
      const closedKind = sanitizeClosedToken(p.subjectKind, 'subject');
      const closedSubjectId = sanitizeClosedToken(p.subjectId, 'unknown');
      await synthesizeAutoDefect(rt, ctx, {
        taskId,
        defectId: 'auto.review.rejected',
        title: 'Independent review quorum rejected output or action',
        severity: 'high',
        ownerLayer: 'harness_memory',
        signalTier: 'deterministic',
        summary: `Independent review ${closedReviewId} rejected ${closedKind} ${closedSubjectId}.`,
        dedupeKey: `auto-review:${closedReviewId}`,
      });
    },

    [EVENT_SAGA_COMPENSATION_FAILED]: async (ev, ctx) => {
      if (!rt.autoDefectRules.enabled || !rt.autoDefectRules.onSagaCompensationFailed) return;
      const p = (ev.payload ?? {}) as Partial<SagaCompensationFailedPayload>;
      const closedSaga = sanitizeClosedToken(p.sagaKey ?? p.sagaId, 'unknown');
      const closedStep = sanitizeClosedToken(p.stepKey, 'unknown');
      const closedErr = p.errorCode !== undefined ? ` (${sanitizeClosedToken(p.errorCode, 'ERROR')})` : '';
      await synthesizeAutoDefect(rt, ctx, {
        ...(ev.runId !== undefined ? { runId: ev.runId } : {}),
        ...(ev.taskId !== undefined ? { taskId: ev.taskId } : {}),
        defectId: 'auto.saga.compensation_failed',
        title: 'Saga compensation step failed definitively',
        severity: 'critical',
        ownerLayer: 'policy_rule',
        signalTier: 'deterministic',
        summary: `Saga ${closedSaga} compensation failed at step ${closedStep}${closedErr}.`,
        dedupeKey: `auto-saga:${sanitizeClosedToken(p.sagaId, 'saga')}:${closedStep}`,
      });
    },

    [EVENT_PLAN_STEP_FAILED]: async (ev, ctx) => {
      if (!rt.autoDefectRules.enabled || !rt.autoDefectRules.onPlanStepFailed) return;
      const p = (ev.payload ?? {}) as Partial<PlanStepFailedPayload>;
      const taskId = p.taskId ?? ev.taskId;
      if (taskId === undefined && ev.runId === undefined) return;
      const closedPlan = sanitizeClosedToken(p.planId, 'unknown');
      const closedStep = sanitizeClosedToken(p.stepId, 'unknown');
      const closedCode = p.failureCode !== undefined ? ` (${sanitizeClosedToken(p.failureCode, 'FAILED')})` : '';
      await synthesizeAutoDefect(rt, ctx, {
        ...(ev.runId !== undefined ? { runId: ev.runId } : {}),
        ...(taskId !== undefined ? { taskId } : {}),
        defectId: 'auto.plan.step_failed',
        title: 'Plan step execution failed',
        severity: 'high',
        ownerLayer: 'loop_check',
        signalTier: 'deterministic',
        summary: `Plan ${closedPlan} step ${closedStep} failed${closedCode}.`,
        dedupeKey: `auto-plan-step:${closedPlan}:${closedStep}`,
      });
    },

    [EVENT_BUDGET_EXCEEDED]: async (ev, ctx) => {
      if (!rt.autoDefectRules.enabled || !rt.autoDefectRules.onBudgetExceeded) return;
      if (ev.runId === undefined && ev.taskId === undefined) return;
      const p = (ev.payload ?? {}) as Partial<BudgetExceededPayload>;
      const closedScope = sanitizeClosedToken(p.scopeId, 'unknown');
      const usedTokens = typeof p.usedTokens === 'number' && Number.isFinite(p.usedTokens) ? Math.floor(p.usedTokens) : 0;
      const usedCostUsd = typeof p.usedCostUsd === 'number' && Number.isFinite(p.usedCostUsd) ? round(p.usedCostUsd) : 0;
      await synthesizeAutoDefect(rt, ctx, {
        ...(ev.runId !== undefined ? { runId: ev.runId } : {}),
        ...(ev.taskId !== undefined ? { taskId: ev.taskId } : {}),
        defectId: 'auto.budget.exceeded',
        title: 'Run exceeded allocated budget ceiling',
        severity: 'high',
        ownerLayer: 'loop_check',
        signalTier: 'deterministic',
        summary: `Budget exceeded on scope ${closedScope} (tokens=${usedTokens}, costUsd=${usedCostUsd}).`,
        dedupeKey: `auto-budget:${closedScope}`,
      });
    },

    // Admissions belong to no run yet: they count for their session only.
    [EVENT_INTAKE_ACCEPTED]: async (ev, ctx) => {
      await apply(rt, ctx, ev, {
        session: (s) => {
          s.admissions.accepted++;
        },
      });
    },

    [EVENT_INTAKE_REJECTED]: async (ev, ctx) => {
      const p = (ev.payload ?? {}) as Partial<IntakeRejectedPayload>;
      await apply(rt, ctx, ev, {
        session: (s) => {
          s.admissions.rejected++;
          increment(s.admissions.rejectedCodes, p.code ?? 'TRIGGER_REJECTED');
        },
      });
    },
  };
}
