import { EVENT_GUARD_REFUSED, KERNEL_EVENT_SOURCE, type GuardRefusedPayload } from '@nsym/contract-events';
import {
  EVENT_AGENT_TOOL_CALLED,
  EVENT_MODEL_CALLED,
  type AgentToolCalledPayload,
  type ModelCalledPayload,
} from '@nsym/contract-executor';
import { EVENT_INTAKE_ACCEPTED, EVENT_INTAKE_REJECTED, type IntakeRejectedPayload } from '@nsym/contract-intake';
import { EVENT_TASK_CHANGED, type TaskChangedPayload } from '@nsym/contract-tasks';
import { EVENT_ACTION_COMPLETED, type ActionCompletedPayload } from '@nsym/contract-tools';
import { captureAllows, captureOf, type KitInstance } from '@nsym/sdk';
import { trackSessionId } from './classification.js';
import { TERMINAL_STATUSES } from './constants.js';
import { increment, round } from './helpers.js';
import { apply } from './store.js';
import type { DiagnosticsRuntime } from './types.js';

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
    },

    [EVENT_GUARD_REFUSED]: async (ev, ctx) => {
      // Only the kernel publishes refusals; it refuses the event type from every kit.
      if (ev.source !== KERNEL_EVENT_SOURCE) return;
      const p = (ev.payload ?? {}) as Partial<GuardRefusedPayload>;
      if (p.point === undefined) return;
      const point = p.point;
      const decidedBy = p.decidedBy ?? KERNEL_EVENT_SOURCE;
      const refusedKey = `${point} ${decidedBy}`;
      await apply(rt, ctx, ev, {
        ...(ev.runId !== undefined ? { runId: ev.runId } : {}),
        run: (s) => {
          if (!Object.hasOwn(s.refusedBy, refusedKey)) {
            s.refusedBy[refusedKey] = { point, decidedBy, count: 0, codes: {} };
          }
          const stats = s.refusedBy[refusedKey]!;
          stats.count++;
          s.refusals++;
          increment(stats.codes, p.code ?? 'GUARD_DENIED');
        },
        session: (s) => {
          s.refusals++;
          if (ev.runId === undefined) s.refusalsOutsideRuns++;
        },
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
