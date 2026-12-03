import { DIAGNOSTICS_PORT, type DiagnosticsPort } from '@neusym/contract-diagnostics';
import {
  CODE_EVAL_TRIAL_CANCELLED,
  CODE_EVAL_TRIAL_DEADLINE,
  type EvalRunReport,
  type EvalsPort,
  type ImplicitSessionSignalResult,
} from '@neusym/contract-evals';
import { TASKS_PORT, type TasksPort } from '@neusym/contract-tasks';
import { compareText } from '@neusym/sdk';
import { RUN_NOT_FOUND, RUNS, SUITE_KIND, SUITES } from './constants.js';
import { codedError, toSuiteSummary } from './helpers.js';
import { captureCase, listCases } from './recording.js';
import { previewSuiteCost, runSuite } from './run-suite.js';
import { startTrialRun } from './start-trial.js';
import { configureSuite, createTrialCase } from './suite-config.js';
import { pruneRecordings, rotateHeldOutSuite } from './suites.js';
import { closeOpenTrialRun, listTrialCases } from './trial-lifecycle.js';
import { stripTrialInternal, type StoredTrialRun } from './trials.js';
import type { EvalsRuntime, StoredSuite } from './types.js';

export function createEvalsPort(rt: EvalsRuntime): EvalsPort {
  const { handles } = rt;
  const port: EvalsPort = {
    captureCase: (ctx, input) => captureCase(rt, ctx, input),

    async listSuites(ctx) {
      const docs = await handles.storeFor(ctx).query<StoredSuite>(SUITES, { index: 'by_kind', values: [SUITE_KIND] });
      return docs.map(({ data }) => toSuiteSummary(data));
    },

    listCases: (ctx, suite) => listCases(rt, ctx, suite),

    listTrialCases: (ctx, suite) => listTrialCases(rt, ctx, suite),

    createTrialCase: (ctx, suite, input) => createTrialCase(rt, ctx, suite, input),

    configureSuite: (ctx, suite, input) => configureSuite(rt, ctx, suite, input),

    previewSuiteCost: (ctx, suite, options) => previewSuiteCost(rt, ctx, suite, options),

    async scoreSessionSignals(ctx, sessionId): Promise<ImplicitSessionSignalResult> {
      const diagnostics = handles.getPort<DiagnosticsPort>(DIAGNOSTICS_PORT);
      if (!diagnostics) {
        throw new Error('scoreSessionSignals requires diagnostics@1.');
      }
      const tasks = handles.requirePort<TasksPort>(TASKS_PORT);
      const session = await diagnostics.getSession(ctx, sessionId);
      if (!session) {
        return { sessionId, signalsDetected: [], recordedFeedbackIds: [] };
      }
      const summaries = (
        await Promise.all(session.runIds.map((id) => diagnostics.getRun(ctx, id)))
      )
        .filter((s): s is NonNullable<typeof s> => s !== undefined)
        .sort((a, b) => compareText(a.firstEventAt, b.firstEventAt));

      const seenPrompts = new Map<string, string>();
      const detectedMap = new Map<string, { runId: string; reasons: string[]; labels: Set<string> }>();
      const addSignal = (runId: string, reason: string, labels: readonly string[]) => {
        let entry = detectedMap.get(runId);
        if (!entry) {
          entry = { runId, reasons: [], labels: new Set(['implicit']) };
          detectedMap.set(runId, entry);
        }
        if (!entry.reasons.includes(reason)) entry.reasons.push(reason);
        for (const l of labels) entry.labels.add(l);
      };

      for (const summary of summaries) {
        if (summary.status === 'failed' || summary.status === 'blocked_output' || summary.status === 'halted') {
          addSignal(
            summary.runId,
            `Run ended "${summary.status}"${summary.haltCode ? ` (${summary.haltCode})` : ''}.`,
            [summary.category]
          );
        }
        if (summary.taskId) {
          const task = await tasks.getTask(ctx, summary.taskId);
          if (task) {
            const norm = task.prompt.trim().toLowerCase().replace(/\s+/g, ' ');
            const earlierRunId = seenPrompts.get(norm);
            if (earlierRunId !== undefined && earlierRunId !== summary.runId) {
              addSignal(
                earlierRunId,
                'Prompt was repeated later in the same session.',
                ['re-asked-question']
              );
            }
            seenPrompts.set(norm, summary.runId);
          }
        }
      }

      const signalsDetected: Array<{ runId: string; reason: string; labels: readonly string[] }> = [];
      const recordedFeedbackIds: string[] = [];
      for (const entry of detectedMap.values()) {
        const existingFeedback = await diagnostics.listFeedback(ctx, entry.runId);
        if (existingFeedback.some((fb) => fb.source === 'scorer' && fb.labels.includes('implicit'))) {
          continue;
        }
        const reason = entry.reasons.join(' ');
        const labels = [...entry.labels];
        // One implicit signal per run, even when two scorings of the session race (review #94).
        const rec = await diagnostics.recordFeedback(ctx, {
          runId: entry.runId,
          rating: 'down',
          source: 'scorer',
          comment: reason,
          labels,
          dedupeKey: 'implicit-session-signal',
        });
        signalsDetected.push({ runId: entry.runId, reason, labels });
        recordedFeedbackIds.push(rec.id);
      }
      return { sessionId, signalsDetected, recordedFeedbackIds };
    },

    runSuite: (ctx, suite, options) => runSuite(rt, ctx, suite, options),

    startTrialRun: (ctx, suite, options) => startTrialRun(rt, ctx, suite, options),

    async cancelTrialRun(ctx, evalRunId): Promise<EvalRunReport> {
      const closed = await closeOpenTrialRun(rt, ctx, evalRunId, CODE_EVAL_TRIAL_CANCELLED, 'cancelled');
      if (!closed) {
        throw codedError(RUN_NOT_FOUND, `No eval run found with id "${evalRunId}".`);
      }
      return closed;
    },

    async getReport(ctx, evalRunId) {
      const doc = (await handles.storeFor(ctx).get<StoredTrialRun>(RUNS, evalRunId))?.data;
      if (!doc) return undefined;
      if (
        doc.state === 'running' &&
        doc.deadlineAt !== undefined &&
        ctx.nowMs() >= Date.parse(doc.deadlineAt)
      ) {
        return closeOpenTrialRun(rt, ctx, evalRunId, CODE_EVAL_TRIAL_DEADLINE, 'completed');
      }
      return stripTrialInternal(doc);
    },

    pruneRecordings: (ctx, options) => pruneRecordings(rt, ctx, options),
    rotateHeldOutSuite: (ctx, input) => rotateHeldOutSuite(rt, ctx, input),
  };
  return port;
}
