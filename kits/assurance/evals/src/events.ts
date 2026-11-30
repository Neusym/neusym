import { ARTIFACTS_PORT, type ArtifactsPort } from '@neusym/contract-artifacts';
import {
  DIAGNOSTICS_PORT,
  EVENT_FEEDBACK_RECORDED,
  type DiagnosticsPort,
  type FeedbackRecordedPayload,
} from '@neusym/contract-diagnostics';
import {
  CODE_EVAL_SUITE_IS_TRIAL,
  CODE_EVAL_TRIAL_CANCELLED,
  CODE_EVAL_TRIAL_DEADLINE,
  CODE_EVAL_TRIAL_NOT_CAPTURABLE,
  CODE_EVAL_TRIAL_PARKED,
  EVAL_CAPTURE_NOT_ALLOWED,
  EVENT_EVAL_COMPLETED,
  type EvalExpectation,
} from '@neusym/contract-evals';
import { TIMER_SIGNAL_KIND } from '@neusym/contract-scheduler';
import {
  EVENT_SIGNAL_RESOLVED,
  EVENT_TASK_CHANGED,
  isTerminalTaskStatus,
  TASKS_PORT,
  type SignalResolvedPayload,
  type TaskChangedPayload,
  type TasksPort,
} from '@neusym/contract-tasks';
import { captureAllows, captureOf, type KitInstance } from '@neusym/sdk';
import {
  CASE_EXISTS,
  EVALS_KIT,
  MAX_CAS_ATTEMPTS,
  RUN_NOT_FOUND,
  RUNS,
  SUITE_HELD_OUT_MISMATCH,
  SUITES,
} from './constants.js';
import { isCasConflict, resolvedSuiteKind } from './helpers.js';
import { captureCase } from './recording.js';
import { cancelDeadlineTimerBestEffort, closeOpenTrialRun } from './trial-lifecycle.js';
import { scoreTrialSlot } from './trial-scoring.js';
import {
  evalRunIdFromDeadlineTimer,
  finalizeTrialRun,
  resolveTrialVerifyInput,
  type StoredTrialRun,
  type TrialRunInternalState,
} from './trials.js';
import type { EvalsRuntime, StoredSuite } from './types.js';

export function createEvalsEvents(rt: EvalsRuntime): NonNullable<KitInstance['events']> {
  const { handles, autoCaptureSuite, autoCaptureScorerFeedback, verifyRole } = rt;
  return {
    /** With `autoCaptureSuite` set, every live run rated down becomes a case in that suite. */
    [EVENT_FEEDBACK_RECORDED]: async (ev, ctx) => {
      if (autoCaptureSuite === '' || (ev.mode ?? 'live') !== 'live') return;
      // The delivery carries the rated run's capture: a run that may not keep content is not captured.
      if (!captureAllows(captureOf(ctx), 'content')) return;
      const p = (ev.payload ?? {}) as Partial<FeedbackRecordedPayload>;
      if (p.rating !== 'down' || p.runId === undefined) return;
      if (p.source === 'scorer' && !autoCaptureScorerFeedback) return;
      // Held-out and trial suites must never be polluted by continuous auto-capture from production feedback.
      const targetSuite = await handles.storeFor(ctx).get<StoredSuite>(SUITES, autoCaptureSuite);
      if (targetSuite?.data.heldOut === true || resolvedSuiteKind(targetSuite?.data) === 'trial') return;
      try {
        // A run rated down may still have completed: the answer a person rejected must not come
        // back, so the recorded baseline fails its own case and a replay passes only by changing it.
        const tasks = handles.requirePort<TasksPort>(TASKS_PORT);
        const run = await tasks.getRun(ctx, p.runId);
        const task = run ? await tasks.getTask(ctx, run.taskId) : undefined;
        if (task?.evalTrial !== undefined) return;
        const rejected =
          task?.output !== undefined && task.output.trim() !== ''
            ? task.output
            : task?.structuredOutput !== undefined
              ? JSON.stringify(task.structuredOutput)
              : undefined;
        let correction: string | undefined;
        if (p.hasCorrection) {
          const diagnostics = handles.getPort<DiagnosticsPort>(DIAGNOSTICS_PORT);
          if (diagnostics) {
            const records = await diagnostics.listFeedback(ctx, p.runId);
            const match = p.feedbackId ? records.find((r) => r.id === p.feedbackId) : records.at(-1);
            if (match?.correction !== undefined && match.correction.trim().length > 0) {
              correction = match.correction;
            }
          }
        }
        const expect: EvalExpectation = {
          ...(rejected !== undefined && rejected.trim() !== '' ? { outputExcludes: [rejected] } : {}),
          ...(correction !== undefined
            ? { correction, scorer: { kind: 'token-overlap', minScore: 0.7 } }
            : {}),
        };
        // heldOut: false makes the capture refuse a suite that became held-out meanwhile (review #89).
        await captureCase(rt, ctx, {
          suite: autoCaptureSuite,
          runId: p.runId,
          heldOut: false,
          ...(p.feedbackId !== undefined ? { name: `rated down (${p.feedbackId})` } : {}),
          ...(Object.keys(expect).length > 0 ? { expect } : {}),
        });
      } catch (err) {
        const code = (err as { code?: unknown }).code;
        // Already captured, the run is gone, or it may not be kept: nothing to retry.
        if (
          code !== CASE_EXISTS &&
          code !== RUN_NOT_FOUND &&
          code !== EVAL_CAPTURE_NOT_ALLOWED &&
          code !== SUITE_HELD_OUT_MISMATCH &&
          code !== CODE_EVAL_TRIAL_NOT_CAPTURABLE &&
          code !== CODE_EVAL_SUITE_IS_TRIAL
        ) {
          throw err;
        }
      }
    },

    /** Scores terminal trial tasks, halts parked trials, and stops straggler sub-tasks of closed trials. */
    [EVENT_TASK_CHANGED]: async (ev, ctx) => {
      const p = (ev.payload ?? {}) as Partial<TaskChangedPayload>;
      if (!p.evalRunId || !p.taskId || !p.status) return;
      const tasks = handles.requirePort<TasksPort>(TASKS_PORT);
      const store = handles.storeFor(ctx);

      if (!isTerminalTaskStatus(p.status)) {
        const runDoc = await store.get<StoredTrialRun>(RUNS, p.evalRunId);
        if (runDoc && runDoc.data.state !== 'running') {
          const haltCode =
            runDoc.data.state === 'cancelled' ? CODE_EVAL_TRIAL_CANCELLED : CODE_EVAL_TRIAL_DEADLINE;
          try {
            await tasks.transitionTask(ctx, p.taskId, 'halted', {
              haltCode,
              haltReason: `Trial run "${p.evalRunId}" is already ${runDoc.data.state}.`,
            });
          } catch {
            // Already terminal concurrently.
          }
          return;
        }
      }

      if (p.status === 'waiting') {
        const task = await tasks.getTask(ctx, p.taskId);
        if (
          task?.evalTrial?.evalRunId === p.evalRunId &&
          task.status === 'waiting' &&
          (task.waitingFor?.kind === 'approval' || task.waitingFor?.kind === 'dispute')
        ) {
          try {
            await tasks.transitionTask(ctx, task.id, 'halted', {
              haltCode: CODE_EVAL_TRIAL_PARKED,
              haltReason: `Trial parked waiting on ${task.waitingFor.kind} (${task.waitingFor.ref}).`,
            });
          } catch {
            // Task already moved out of waiting concurrently.
          }
        }
        return;
      }

      if (!isTerminalTaskStatus(p.status)) return;

      for (let attempt = 1; ; attempt++) {
        const runDoc = await store.get<StoredTrialRun>(RUNS, p.evalRunId);
        if (!runDoc || runDoc.data.state !== 'running' || !runDoc.data._trial) return;
        const trialState: TrialRunInternalState = {
          ...runDoc.data._trial,
          slots: runDoc.data._trial.slots.map((s) => ({ ...s })),
        };
        const slot = trialState.slots.find((s) => s.taskId === p.taskId || s.verifyTaskId === p.taskId);
        if (!slot || slot.result !== undefined) return;
        const trialCase = trialState.cases.find((c) => c.id === slot.caseId);
        if (!trialCase) return;

        const isVerifyEvent = slot.verifyTaskId === p.taskId;
        if (!isVerifyEvent && trialCase.check.verify !== undefined && slot.verifyTaskId !== undefined) {
          const primaryTask = await tasks.getTask(ctx, slot.taskId);
          if (primaryTask?.status === 'completed') {
            if (slot.verifySpawned) return;
            const artifacts = handles.getPort<ArtifactsPort>(ARTIFACTS_PORT);
            const resolved = await resolveTrialVerifyInput(
              ctx,
              tasks,
              artifacts,
              slot.taskId,
              trialCase.check.verify.procedureInput
            );
            if (!resolved.ok) {
              slot.result = await scoreTrialSlot(rt, ctx, trialCase, slot, primaryTask, trialState, undefined, [
                `verify: ${resolved.error}`,
              ]);
            } else {
              try {
                // Strip primary taskId/runId so tasks@1 does not treat the eval-dispatched
                // verification stage as a child subtask inheriting the primary's workerRole.
                const { taskId: _primaryTaskId, runId: _primaryRunId, ...verifyCtx } = ctx;
                await tasks.createTask(verifyCtx, {
                  id: slot.verifyTaskId,
                  prompt: trialCase.check.verify.prompt ?? `Verify trial case "${trialCase.name}"`,
                  procedureInput: resolved.procedureInput,
                  workerRole: trialCase.check.verify.workerRole ?? verifyRole,
                  ...(runDoc.data.budgetScopeId !== undefined ? { scopeId: runDoc.data.budgetScopeId } : {}),
                  evalTrial: {
                    evalRunId: p.evalRunId,
                    caseId: trialCase.id,
                    attempt: slot.attempt,
                    ...(trialState.paired ? { arm: slot.arm } : {}),
                  },
                });
              } catch (err) {
                if (!isCasConflict(err)) throw err;
              }
              slot.verifySpawned = true;
              const updated: StoredTrialRun = { ...runDoc.data, _trial: trialState };
              try {
                await store.commit({
                  writes: [
                    {
                      kind: 'put',
                      collection: RUNS,
                      id: p.evalRunId,
                      data: updated as unknown as Record<string, unknown>,
                      expectedVersion: runDoc.version,
                    },
                  ],
                });
                return;
              } catch (err) {
                if (!isCasConflict(err) || attempt >= MAX_CAS_ATTEMPTS) throw err;
                continue;
              }
            }
          } else {
            // Primary attempt did not complete: skip verification and score immediately.
            slot.result = await scoreTrialSlot(rt, ctx, trialCase, slot, primaryTask, trialState);
          }
        } else if (isVerifyEvent) {
          const primaryTask = await tasks.getTask(ctx, slot.taskId);
          const verifyTask = await tasks.getTask(ctx, slot.verifyTaskId!);
          slot.result = await scoreTrialSlot(rt, ctx, trialCase, slot, primaryTask, trialState, verifyTask);
        } else {
          const task = await tasks.getTask(ctx, p.taskId);
          slot.result = await scoreTrialSlot(rt, ctx, trialCase, slot, task, trialState);
        }

        const allDone = trialState.slots.every((s) => s.result !== undefined);
        if (!allDone) {
          const updated: StoredTrialRun = { ...runDoc.data, _trial: trialState };
          try {
            await store.commit({
              writes: [
                {
                  kind: 'put',
                  collection: RUNS,
                  id: p.evalRunId,
                  data: updated as unknown as Record<string, unknown>,
                  expectedVersion: runDoc.version,
                },
              ],
            });
            return;
          } catch (err) {
            if (!isCasConflict(err) || attempt >= MAX_CAS_ATTEMPTS) throw err;
            continue;
          }
        }

        const finishedAt = ctx.nowIso();
        const { report, payload } = finalizeTrialRun(
          { ...runDoc.data, _trial: trialState },
          'completed',
          finishedAt
        );
        const suiteDoc = await store.get<StoredSuite>(SUITES, runDoc.data.suite);
        const writes: Array<{
          kind: 'put';
          collection: string;
          id: string;
          data: Record<string, unknown>;
          expectedVersion: number;
        }> = [
          {
            kind: 'put',
            collection: RUNS,
            id: p.evalRunId,
            data: report as unknown as Record<string, unknown>,
            expectedVersion: runDoc.version,
          },
        ];
        if (suiteDoc) {
          const nextSuite: StoredSuite = {
            ...suiteDoc.data,
            lastRun: {
              id: p.evalRunId,
              passRate: report.passRate,
              passAllRate: report.passAllRate,
              regressed: report.regressed,
              fixed: report.fixed,
              finishedAt: report.finishedAt,
            },
          };
          writes.push({
            kind: 'put',
            collection: SUITES,
            id: runDoc.data.suite,
            data: nextSuite as unknown as Record<string, unknown>,
            expectedVersion: suiteDoc.version,
          });
        }
        try {
          await store.commit({
            writes,
            events: [{ type: EVENT_EVAL_COMPLETED, source: EVALS_KIT.id, traceId: ctx.traceId, payload }],
          });
          await cancelDeadlineTimerBestEffort(rt, ctx, p.evalRunId);
          return;
        } catch (err) {
          if (!isCasConflict(err) || attempt >= MAX_CAS_ATTEMPTS) throw err;
        }
      }
    },

    /** Closes an in-flight trial run when its scheduled deadline timer fires. */
    [EVENT_SIGNAL_RESOLVED]: async (ev, ctx) => {
      const p = (ev.payload ?? {}) as Partial<SignalResolvedPayload>;
      if (p.kind !== TIMER_SIGNAL_KIND || typeof p.ref !== 'string') return;
      const evalRunId = evalRunIdFromDeadlineTimer(p.ref);
      if (!evalRunId) return;
      await closeOpenTrialRun(rt, ctx, evalRunId, CODE_EVAL_TRIAL_DEADLINE, 'completed');
    },
  };
}
