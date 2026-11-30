import {
  CODE_EVAL_TRIAL_CANCELLED,
  EVENT_EVAL_COMPLETED,
  type EvalRunReport,
  type EvalRunState,
  type TrialCase,
} from '@neusym/contract-evals';
import { SCHEDULER_PORT, type SchedulerPort } from '@neusym/contract-scheduler';
import { isTerminalTaskStatus, TASKS_PORT, type TaskRecord, type TasksPort } from '@neusym/contract-tasks';
import type { RuntimeContext } from '@neusym/sdk';
import { EVALS_KIT, MAX_CAS_ATTEMPTS, RUNS, SUITES, TRIAL_CASES } from './constants.js';
import { isCasConflict } from './helpers.js';
import { scoreTrialSlot } from './trial-scoring.js';
import {
  finalizeTrialRun,
  stripTrialInternal,
  trialDeadlineTimerId,
  type StoredTrialRun,
  type TrialRunInternalState,
} from './trials.js';
import type { EvalsRuntime, StoredSuite } from './types.js';

export const listTrialCases = async (rt: EvalsRuntime, ctx: RuntimeContext, suite: string): Promise<TrialCase[]> => {
  const { handles } = rt;
  const docs = await handles.storeFor(ctx).query<TrialCase>(TRIAL_CASES, { index: 'by_suite', values: [suite] });
  return docs.map((d) => d.data).sort((a, b) => a.seq - b.seq);
};

export const cancelDeadlineTimerBestEffort = async (rt: EvalsRuntime, ctx: RuntimeContext, evalRunId: string): Promise<void> => {
  const { handles } = rt;
  const scheduler = handles.getPort<SchedulerPort>(SCHEDULER_PORT);
  if (!scheduler) return;
  try {
    await scheduler.cancelTimer(ctx, trialDeadlineTimerId(evalRunId));
  } catch {
    // Best-effort cleanup; the timer may already have fired or been cancelled.
  }
};

export const closeOpenTrialRun = async (
  rt: EvalsRuntime,
  ctx: RuntimeContext,
  evalRunId: string,
  haltCode: string,
  finalState: Extract<EvalRunState, 'completed' | 'cancelled'>
): Promise<EvalRunReport | undefined> => {
  const { handles } = rt;
  const store = handles.storeFor(ctx);
  const tasks = handles.requirePort<TasksPort>(TASKS_PORT);
  for (let attempt = 1; ; attempt++) {
    const runDoc = await store.get<StoredTrialRun>(RUNS, evalRunId);
    if (!runDoc) return undefined;
    if (runDoc.data.state !== 'running' || !runDoc.data._trial) {
      return stripTrialInternal(runDoc.data);
    }
    const trialState: TrialRunInternalState = {
      ...runDoc.data._trial,
      slots: runDoc.data._trial.slots.map((s) => ({ ...s })),
    };
    const casesById = new Map(trialState.cases.map((c) => [c.id, c]));
    const haltReason =
      haltCode === CODE_EVAL_TRIAL_CANCELLED
        ? `Trial run "${evalRunId}" was cancelled.`
        : `Trial run "${evalRunId}" exceeded its deadline.`;
    // Halt every active task of this trial run (top-level attempts AND all spawned/delegated sub-tasks).
    if (tasks.haltTrialTasks) {
      await tasks.haltTrialTasks(ctx, evalRunId, { haltCode, haltReason });
    }
    for (const slot of trialState.slots) {
      if (slot.result !== undefined) continue;
      const trialCase = casesById.get(slot.caseId);
      if (!trialCase) continue;
      let task = await tasks.getTask(ctx, slot.taskId);
      if (task && !isTerminalTaskStatus(task.status)) {
        try {
          task = await tasks.transitionTask(ctx, task.id, 'halted', {
            haltCode,
            haltReason,
          });
        } catch {
          // Task transitioned concurrently; re-read its final state.
          task = await tasks.getTask(ctx, slot.taskId);
        }
      }
      let verifyTask: TaskRecord | undefined;
      if (slot.verifyTaskId !== undefined) {
        verifyTask = await tasks.getTask(ctx, slot.verifyTaskId);
        if (verifyTask && !isTerminalTaskStatus(verifyTask.status)) {
          try {
            verifyTask = await tasks.transitionTask(ctx, verifyTask.id, 'halted', {
              haltCode,
              haltReason,
            });
          } catch {
            verifyTask = await tasks.getTask(ctx, slot.verifyTaskId);
          }
        }
      }
      slot.result = await scoreTrialSlot(rt, ctx, trialCase, slot, task, trialState, verifyTask);
    }
    const finishedAt = ctx.nowIso();
    const { report, payload } = finalizeTrialRun(
      { ...runDoc.data, _trial: trialState },
      finalState,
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
        id: evalRunId,
        data: report as unknown as Record<string, unknown>,
        expectedVersion: runDoc.version,
      },
    ];
    if (suiteDoc) {
      const nextSuite: StoredSuite = {
        ...suiteDoc.data,
        lastRun: {
          id: evalRunId,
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
      await cancelDeadlineTimerBestEffort(rt, ctx, evalRunId);
      await tasks.haltTrialTasks?.(ctx, evalRunId, { haltCode, haltReason }).catch(() => undefined);
      return report;
    } catch (err) {
      if (!isCasConflict(err) || attempt >= MAX_CAS_ATTEMPTS) throw err;
    }
  }
};
