import { EVENT_CONVERGENCE_STALLED, type ConvergenceStalledPayload } from '@neusym/contract-convergence';
import {
  DIAGNOSTICS_PORT,
  EVENT_DEFECT_RECORDED,
  EVENT_RUN_RECOVERED,
  type DefectRecordedPayload,
  type DiagnosticsPort,
  type RunRecoveredPayload,
} from '@neusym/contract-diagnostics';
import { EVENT_RELEASE_CHANGED, type ReleaseChangedPayload } from '@neusym/contract-releases';
import { EVENT_REVIEW_COMPLETED, type ReviewCompletedPayload } from '@neusym/contract-review';
import { TASKS_PORT, type TasksPort } from '@neusym/contract-tasks';
import { captureAllows, captureOf, type KitInstance, type RuntimeContext } from '@neusym/sdk';
import { requestRefinement } from './refine-job.js';
import { listStoredRefinements, mutateRefinement, revertedEvent } from './store.js';
import type { HarnessRefinementRuntime } from './types.js';

async function resolveSessionForRun(
  rt: HarnessRefinementRuntime,
  ctx: RuntimeContext,
  runId: string | undefined
): Promise<string | undefined> {
  if (ctx.sessionId) return ctx.sessionId;
  if (!runId) return undefined;
  const diagnostics = rt.handles.requirePort<DiagnosticsPort>(DIAGNOSTICS_PORT);
  const summary = await diagnostics.getRun(ctx, runId);
  return summary?.sessionId;
}

export function createHarnessRefinementEvents(
  rt: HarnessRefinementRuntime
): NonNullable<KitInstance['events']> {
  return {
    [EVENT_DEFECT_RECORDED]: async (ev, ctx) => {
      if (!rt.autoRefineOnDefects || (ev.mode ?? 'live') !== 'live') return;
      if (!captureAllows(captureOf(ctx), 'content')) return;
      const p = (ev.payload ?? {}) as Partial<DefectRecordedPayload>;
      if (typeof p.runId !== 'string' || typeof p.defectId !== 'string') return;
      const sessionId = await resolveSessionForRun(rt, ctx, p.runId);
      if (!sessionId) return;
      await requestRefinement(rt, ctx, {
        scope: 'session',
        sessionId,
        targetKey: p.defectId,
        runIds: [p.runId],
        defectIds: [p.defectId],
        triggerKind: 'defect',
        reason: `Auto-refine after defect ${p.defectId} on run ${p.runId}.`,
      });
    },

    [EVENT_CONVERGENCE_STALLED]: async (ev, ctx) => {
      if (!rt.autoRefineOnStalls || (ev.mode ?? 'live') !== 'live') return;
      if (!captureAllows(captureOf(ctx), 'content')) return;
      const p = (ev.payload ?? {}) as Partial<ConvergenceStalledPayload>;
      const runId = ev.runId;
      const sessionId = await resolveSessionForRun(rt, ctx, runId);
      if (!sessionId) return;
      await requestRefinement(rt, ctx, {
        scope: 'session',
        sessionId,
        targetKey: `stall-${p.stageReached ?? 'step'}`,
        ...(runId !== undefined ? { runIds: [runId] } : {}),
        triggerKind: 'convergence_stall',
        reason: `Auto-refine after convergence stall at stage ${p.stageReached ?? 'unknown'}.`,
      });
    },

    [EVENT_RUN_RECOVERED]: async (ev, ctx) => {
      if (!rt.autoRefineOnRecovered || (ev.mode ?? 'live') !== 'live') return;
      if (!captureAllows(captureOf(ctx), 'content')) return;
      const p = (ev.payload ?? {}) as Partial<RunRecoveredPayload>;
      if (typeof p.runId !== 'string') return;
      const sessionId = await resolveSessionForRun(rt, ctx, p.runId);
      if (!sessionId) return;
      const toolLabel = (p.failedTools ?? [])[0] ?? 'recovery';
      await requestRefinement(rt, ctx, {
        scope: 'session',
        sessionId,
        targetKey: `recovery-${toolLabel}`,
        runIds: [p.runId],
        triggerKind: 'run_recovered',
        reason: `Auto-refine from recovered run ${p.runId} (failed tools: ${(p.failedTools ?? []).join(', ') || 'none'}).`,
      });
    },

    [EVENT_REVIEW_COMPLETED]: async (ev, ctx) => {
      if (!rt.autoRefineOnReviewRejected || (ev.mode ?? 'live') !== 'live') return;
      if (!captureAllows(captureOf(ctx), 'content')) return;
      const p = (ev.payload ?? {}) as Partial<ReviewCompletedPayload>;
      if (p.status !== 'rejected') return;
      const taskId = p.subjectKind === 'task' ? p.subjectId : p.parentTaskId;
      if (!taskId) return;
      const tasks = rt.handles.requirePort<TasksPort>(TASKS_PORT);
      const run = await tasks.getLatestRunForTask(ctx, taskId);
      if (!run) return;
      const sessionId = await resolveSessionForRun(rt, ctx, run.id);
      if (!sessionId) return;
      await requestRefinement(rt, ctx, {
        scope: 'session',
        sessionId,
        targetKey: `review-${p.reviewId ?? taskId}`,
        runIds: [run.id],
        triggerKind: 'review_rejected',
        reason: `Auto-refine after rejected independent review on task ${taskId}.`,
      });
    },

    [EVENT_RELEASE_CHANGED]: async (ev, ctx) => {
      const r = (ev.payload ?? {}) as Partial<ReleaseChangedPayload>;
      if (typeof r.releaseId !== 'string' || (r.state !== 'rolled_back' && r.state !== 'revoked')) return;
      const proposed = await listStoredRefinements(rt, ctx, { scope: 'global', status: 'proposed', limit: 100 });
      for (const ref of proposed) {
        if (ref.releaseId !== r.releaseId) continue;
        const reason =
          r.state === 'rolled_back'
            ? `Release "${r.releaseId}" was rolled back.`
            : `Release "${r.releaseId}" was revoked.`;
        await mutateRefinement(rt, ctx, ref.id, (curr) => {
          if (curr.status === 'reverted') return undefined;
          const next = {
            ...curr,
            status: 'reverted' as const,
            revertedAt: ctx.nowIso(),
            revertReason: reason,
            updatedAt: ctx.nowIso(),
          };
          return { next, events: [revertedEvent(ctx, next, reason)] };
        });
      }
    },
  };
}
