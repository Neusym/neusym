import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DIAGNOSTICS_CONTRACT,
  DIAGNOSTICS_EVENTS,
  DIAGNOSTICS_PORT,
  EVENT_FEEDBACK_RECORDED,
  type DiagnosticsPort,
  type FeedbackRecord,
  type FeedbackRecordedPayload,
  type RunSummary,
  type SessionSummary,
} from '@neusym/contract-diagnostics';
import {
  CODE_EVAL_SUITE_HELD_OUT_IMMUTABLE,
  CODE_EVAL_SUITE_LOCKED,
  EVALS_PORT,
  EVENT_EVAL_COMPLETED,
  type EvalCompletedPayload,
  type EvalsPort,
} from '@neusym/contract-evals';
import { MODEL_CONTRACT, MODEL_PORT } from '@neusym/contract-model';
import {
  TASKS_PORT,
  type RunRecord,
  type TaskRecord,
  type TasksPort,
} from '@neusym/contract-tasks';
import { POINT_ACTION_EXECUTE, TOOLS_POINTS } from '@neusym/contract-tools';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import { createScriptedModel } from '@neusym/driver-model-scripted';
import memoryStoreDriver from '@neusym/driver-store-memory';
import { EMPTY_CONFIG_SCHEMA, type DriverDefinition, type KitDefinition, type RuntimeContext, type RuntimeHandles } from '@neusym/sdk';
import { bootKitInIsolation, FakeClock } from '@neusym/testkit';
import evalsKit, {
  compareEvalCosts,
  evaluateAnswerScorer,
  scoreExact,
  scoreRule,
  scoreTokenOverlap,
  scoreWithModelJudge,
} from '../src/index.js';
import { MAX_JUDGE_CACHE_ENTRIES } from '../src/constants.js';
import { rememberJudgeVerdict } from '../src/helpers.js';
import type { JudgeCacheEntry } from '../src/types.js';

function drivers(): Map<string, DriverDefinition> {
  return new Map<string, DriverDefinition>([
    ['store', memoryStoreDriver],
    ['bus', inprocBusDriver],
  ]);
}

function createStubTasksAndDiagnostics(captureHandles?: (h: RuntimeHandles) => void) {
  let handles!: RuntimeHandles;
  const tasks = new Map<string, TaskRecord>();
  const runs = new Map<string, RunRecord>();
  const feedbackByRun = new Map<string, FeedbackRecord[]>();
  const runSummaries = new Map<string, RunSummary>();
  const sessions = new Map<string, SessionSummary>();
  const turnQueue: Array<{
    text: string;
    status?: TaskRecord['status'];
    haltCode?: string;
    costUsd?: number;
    inputTokens?: number;
    outputTokens?: number;
    steps?: number;
    manifestId?: string;
  }> = [];

  const stubKit: KitDefinition = {
    manifest: {
      id: 'scorer-stub',
      version: '0.1.0',
      needs: { minLevel: 'review' },
      provides: [],
      requires: [],
      optional: [],
      owns: [],
      collections: [],
      runs: [POINT_ACTION_EXECUTE],
      contributes: [],
      events: { publishes: [EVENT_FEEDBACK_RECORDED], listens: [] },
      configSchema: EMPTY_CONFIG_SCHEMA,
    },
    contracts: { points: TOOLS_POINTS, events: DIAGNOSTICS_EVENTS, ports: [DIAGNOSTICS_CONTRACT, MODEL_CONTRACT] },
    create(h) {
      handles = h;
      captureHandles?.(h);
      return {};
    },
  };

  const tasksPort: TasksPort = {
    async checkCreateTask() {},
    async createTask(ctx, input) {
      const id = input.id ?? ctx.nextId('task');
      const task: TaskRecord = {
        id,
        tenantId: ctx.tenantId,
        status: 'queued',
        prompt: input.prompt,
        contextItems: input.contextItems ?? [],
        ...(input.agentDefId ? { agentDefId: input.agentDefId } : {}),
        ...(input.outputSchema ? { outputSchema: input.outputSchema } : {}),
        createdAt: ctx.nowIso(),
        updatedAt: ctx.nowIso(),
      };
      tasks.set(id, task);
      return task;
    },
    async getTask(_ctx, id) {
      return tasks.get(id);
    },
    async getRun(_ctx, id) {
      return runs.get(id);
    },
    async getLatestRunForTask(_ctx, taskId) {
      return [...runs.values()].filter((r) => r.taskId === taskId).at(-1);
    },
    async saveCheckpoint() {
      throw new Error('unused');
    },
    async transitionTask() {
      throw new Error('unused');
    },
    async completeTask() {
      throw new Error('unused');
    },
    registerExecutor() {
      throw new Error('unused');
    },
    async runTask(ctx, taskId) {
      const task = tasks.get(taskId)!;
      const spec = turnQueue.shift() ?? { text: 'default reply' };
      const runId = ctx.nextId('run');
      const status = spec.status ?? 'completed';
      const costUsd = spec.costUsd ?? 0.001;
      const inputTokens = spec.inputTokens ?? 50;
      const outputTokens = spec.outputTokens ?? 25;
      const steps = spec.steps ?? 1;
      const run: RunRecord = {
        id: runId,
        taskId,
        tenantId: ctx.tenantId,
        status: status === 'completed' ? 'completed' : 'failed',
        checkpoint: {
          step: steps,
          tainted: false,
          usage: { inputTokens, outputTokens, costUsd, modelCalls: steps, modelIds: ['m-test'] },
          ...(spec.manifestId ? { manifestId: spec.manifestId } : {}),
          ...(task.agentDefId ? { agentDefId: task.agentDefId } : {}),
        },
        createdAt: ctx.nowIso(),
        updatedAt: ctx.nowIso(),
      };
      const updatedTask: TaskRecord = {
        ...task,
        status,
        activeRunId: runId,
        ...(spec.haltCode ? { haltCode: spec.haltCode } : {}),
        output: spec.text,
      };
      runs.set(runId, run);
      tasks.set(taskId, updatedTask);
      return updatedTask;
    },
  };

  const diagnosticsPort: DiagnosticsPort = {
    async getRun(_ctx, runId) {
      return runSummaries.get(runId);
    },
    async listRuns() {
      return [...runSummaries.values()];
    },
    async report() {
      throw new Error('unused');
    },
    async recordFeedback(ctx, input) {
      const runId = input.runId ?? 'unknown';
      const rec: FeedbackRecord = {
        id: ctx.nextId('fb'),
        runId,
        taskId: input.taskId,
        rating: input.rating,
        comment: input.comment,
        correction: input.correction,
        labels: [...(input.labels ?? [])],
        source: input.source ?? 'person',
        createdAt: ctx.nowIso(),
      };
      const arr = feedbackByRun.get(runId) ?? [];
      arr.push(rec);
      feedbackByRun.set(runId, arr);
      const payload: FeedbackRecordedPayload = {
        feedbackId: rec.id,
        runId,
        ...(rec.taskId ? { taskId: rec.taskId } : {}),
        rating: rec.rating,
        labels: rec.labels,
        hasCorrection: rec.correction !== undefined,
        source: rec.source,
      };
      await handles.storeFor(ctx).commit({
        events: [{ type: EVENT_FEEDBACK_RECORDED, source: 'scorer-stub', traceId: ctx.traceId, payload }],
      });
      return rec;
    },
    async listFeedback(_ctx, runId) {
      return feedbackByRun.get(runId) ?? [];
    },
    async getSession(_ctx, sessionId) {
      return sessions.get(sessionId);
    },
    async listSessions() {
      return [...sessions.values()];
    },
  };

  return {
    stubKit,
    tasksPort,
    diagnosticsPort,
    tasks,
    runs,
    runSummaries,
    sessions,
    enqueueTurn: (t: (typeof turnQueue)[number]) => void turnQueue.push(t),
  };
}

describe('@neusym/kit-evals scorers, cost comparison, held-out suites, and session signals', () => {
  it('scores exact, token-overlap, rule, model-judge, and compares candidate costs accurately', async () => {
    assert.equal(scoreExact('Use mTLS certs.', { correction: 'use mtls   certs.' }).passed, true);
    assert.equal(scoreExact('Yes, use mTLS certs.', { correction: 'Use mTLS certs.' }).score, 0.5);
    assert.equal(scoreExact('Use API keys.', { correction: 'Use mTLS certs.' }).passed, false);

    const overlapGood = scoreTokenOverlap('Service authentication uses mTLS certificates on 8443.', {
      correction: 'Service auth uses mTLS certificates.',
      scorer: { kind: 'token-overlap', minScore: 0.6 },
    });
    assert.equal(overlapGood.passed, true);
    const overlapBad = scoreTokenOverlap('Restart the browser and retry.', {
      correction: 'Service auth uses mTLS certificates.',
      scorer: { kind: 'token-overlap', minScore: 0.6 },
    });
    assert.equal(overlapBad.passed, false);

    const ruleOk = scoreRule('Use mTLS certificates and rotate weekly.', {
      scorer: { kind: 'rule', requiredConcepts: ['mTLS', 'rotate'], forbiddenConcepts: ['API key'], minScore: 1 },
    });
    assert.equal(ruleOk.passed, true);
    const ruleForbidden = scoreRule('Use API key or mTLS and rotate.', {
      scorer: { kind: 'rule', requiredConcepts: ['mTLS'], forbiddenConcepts: ['API key'] },
    });
    assert.equal(ruleForbidden.passed, false);
    assert.equal(ruleForbidden.score, 0);

    const clock = new FakeClock(Date.parse('2026-11-23T12:00:00Z'));
    const h = await bootKitInIsolation(evalsKit, {
      driverDefinitions: drivers(),
      stubPorts: { [TASKS_PORT]: createStubTasksAndDiagnostics().tasksPort },
      clock,
    });
    const ctx = h.kernel.createContext({ tenantId: 't1' });

    const judgeModel = createScriptedModel({
      turns: [
        { structured: { pass: true, score: 0.92, rationale: 'Matches correction.' }, usage: { inputTokens: 20, outputTokens: 10, costUsd: 0.004 } },
        { text: 'not valid json', usage: { inputTokens: 10, outputTokens: 5, costUsd: 0.002 } },
      ],
    });
    const judgedPass = await scoreWithModelJudge(ctx, judgeModel, {
      prompt: 'How do services auth?',
      answer: 'With mTLS.',
      expect: { correction: 'mTLS certificates', scorer: { kind: 'model-judge', minScore: 0.85 } },
    });
    assert.equal(judgedPass.passed, true);
    assert.equal(judgedPass.score, 0.92);
    assert.equal(judgedPass.judgeCostUsd, 0.004);

    // Fails closed on invalid judge output.
    const judgedFail = await scoreWithModelJudge(ctx, judgeModel, {
      prompt: 'How do services auth?',
      answer: 'With mTLS.',
      expect: { scorer: { kind: 'model-judge', minScore: 0.85 } },
    });
    assert.equal(judgedFail.passed, false);

    // Without model@1, model-judge fails closed cleanly with skipped: 'no_model'.
    const noModel = await evaluateAnswerScorer(ctx, {
      prompt: 'p',
      answer: 'a',
      expect: { scorer: { kind: 'model-judge', minScore: 0.8 } },
    });
    assert.equal(noModel?.passed, false);
    assert.equal(noModel?.skipped, 'no_model');

    // Cost comparison surfaces same-success cost increases (`v5-12`).
    const cmp = compareEvalCosts(
      [{ status: 'completed', steps: 1, inputTokens: 50, outputTokens: 20, costUsd: 0.001 }],
      [{ status: 'completed', steps: 2, inputTokens: 150, outputTokens: 80, costUsd: 0.01 }],
      1.2
    );
    assert.equal(cmp.moreExpensive, true);
    assert.equal(cmp.costRatio, 10);
    assert.equal(cmp.stepDelta, 1);
    assert.ok(cmp.reasons.some((r) => r.includes('cost increased')));
    await h.stop();
  });

  it('supports two-tier gating, judge cooldown & cost cap, previewSuiteCost, and held-out auto-capture guard', async () => {
    const world = createStubTasksAndDiagnostics();
    const judgeModel = createScriptedModel({
      turns: [
        // Judge called once for repeat 1; repeat 2 hits cooldown cache within 60s.
        { structured: { pass: true, score: 0.91, rationale: 'Accurate.' }, usage: { inputTokens: 20, outputTokens: 10, costUsd: 0.005 } },
        // Second run with different answer calls judge again unless cooldown hit.
        { structured: { pass: false, score: 0.4, rationale: 'Off-topic.' }, usage: { inputTokens: 20, outputTokens: 10, costUsd: 0.005 } },
      ],
    });
    const clock = new FakeClock(Date.parse('2026-11-23T12:00:00Z'));
    const h = await bootKitInIsolation(evalsKit, {
      driverDefinitions: drivers(),
      extraKits: [world.stubKit],
      stubPorts: {
        [TASKS_PORT]: world.tasksPort,
        [DIAGNOSTICS_PORT]: world.diagnosticsPort,
        [MODEL_PORT]: judgeModel,
      },
      kitConfig: {
        autoCaptureSuite: 'held-suite',
        judgeCooldownMs: 60_000,
        judgeEstimatedCostPerCallUsd: 0.005,
        costRegressionRatio: 1.2,
      },
      clock,
    });
    const evals = h.kernel.requirePort<EvalsPort>(EVALS_PORT);
    const ctx = h.kernel.createContext({ tenantId: 't1' });

    // Record baseline run (cost $0.001) and capture into held-out suite.
    world.enqueueTurn({ text: 'Use mTLS certificates.', costUsd: 0.001, inputTokens: 40, outputTokens: 20, steps: 1 });
    const baseTask = await world.tasksPort.createTask(ctx, { prompt: 'How do services auth?' });
    const doneBase = await world.tasksPort.runTask(ctx, baseTask.id);
    const c1 = await evals.captureCase(ctx, {
      suite: 'held-suite',
      runId: doneBase.activeRunId!,
      heldOut: true,
      expect: {
        outputIncludes: ['mTLS'],
        correction: 'Use mTLS certificates.',
        scorer: { kind: 'model-judge', minScore: 0.85 },
      },
    });
    assert.equal(c1.baselinePassed, true);

    // Mismatching heldOut flag on existing suite throws.
    await assert.rejects(
      evals.captureCase(ctx, { suite: 'held-suite', runId: doneBase.activeRunId!, heldOut: false }),
      /heldOut/
    );

    // Production feedback auto-capture skips held-out suites!
    world.enqueueTurn({ text: 'Wrong answer', costUsd: 0.001 });
    const liveBad = await world.tasksPort.createTask(ctx, { prompt: 'Another question' });
    await world.tasksPort.runTask(ctx, liveBad.id);
    await world.diagnosticsPort.recordFeedback(ctx, { runId: liveBad.activeRunId!, rating: 'down', correction: 'Fix it' });
    await h.kernel.drainEvents('t1');
    assert.equal((await evals.listCases(ctx, 'held-suite')).length, 1);

    // Preview upfront cost before running suite.
    const preview = await evals.previewSuiteCost!(ctx, 'held-suite', { repeats: 2 });
    assert.deepEqual(preview, {
      suite: 'held-suite',
      cases: 1,
      repeats: 2,
      totalReplays: 2,
      estimatedReplayCostUsd: 0.002,
      estimatedJudgeCalls: 2,
      estimatedJudgeCostUsd: 0.01,
      totalEstimatedCostUsd: 0.012,
    });

    // Run suite with repeats=2 and candidate agentDefId: Tier 1 passes twice, Judge called once + cached once on cooldown.
    world.enqueueTurn({ text: 'Service auth uses mTLS.', costUsd: 0.005, inputTokens: 100, outputTokens: 50, steps: 2, manifestId: 'rm_v2' });
    world.enqueueTurn({ text: 'Service auth uses mTLS.', costUsd: 0.005, inputTokens: 100, outputTokens: 50, steps: 2, manifestId: 'rm_v2' });
    const report = await evals.runSuite(ctx, 'held-suite', { repeats: 2, agentDefId: 'assistant@v2' });
    assert.equal(report.heldOut, true);
    assert.equal(report.agentDefId, 'assistant@v2');
    assert.deepEqual(report.manifestIds, ['rm_v2']);
    assert.equal(report.deterministicPassRate, 1);
    assert.equal(report.scoredPassRate, 1);
    assert.equal(report.judgeCalls, 1);
    assert.equal(report.judgeSkippedCooldown, 1);
    assert.equal(report.judgeCostUsd, 0.005);
    assert.equal(report.costRegressed, true);
    assert.equal(report.costSummary?.costRatio, 5);
    assert.equal(judgeModel.getCalls().length, 1);

    // Deterministic failure skips Tier 2 judge completely; different answer within cooldown fails closed.
    world.enqueueTurn({ text: 'Missing keyword entirely', costUsd: 0.001 });
    const detFailReport = await evals.runSuite(ctx, 'held-suite', { repeats: 1, agentDefId: 'assistant@v3' });
    assert.equal(detFailReport.deterministicPassRate, 0);
    assert.equal(detFailReport.judgeCalls, 0);
    assert.equal(judgeModel.getCalls().length, 1);

    // Move past cooldown, score another answer -> judge fails below threshold.
    clock.advance(61_000);
    world.enqueueTurn({ text: 'mTLS maybe?', costUsd: 0.001 });
    const judgeFailReport = await evals.runSuite(ctx, 'held-suite', { repeats: 1, agentDefId: 'assistant@v4' });
    assert.equal(judgeFailReport.deterministicPassRate, 1);
    assert.equal(judgeFailReport.scoredPassRate, 0);
    assert.equal(judgeFailReport.regressed, 1);

    // Check eval.completed event carried new release-gating fields.
    const events = await h.store.readEvents({ tenantId: 't1', types: [EVENT_EVAL_COMPLETED] });
    const lastEv = events.at(-1)?.payload as EvalCompletedPayload;
    assert.equal(lastEv.agentDefId, 'assistant@v4');
    assert.equal(lastEv.heldOut, true);
    assert.equal(lastEv.deterministicPassRate, 1);
    assert.equal(lastEv.scoredPassRate, 0);

    // configureSuite updates heldOut / description cleanly.
    const updatedSuite = await evals.configureSuite!(ctx, 'held-suite', { description: 'Critical gate' });
    assert.equal(updatedSuite.description, 'Critical gate');
    assert.equal(updatedSuite.heldOut, true);

    await h.stop();
  });

  it('review #89: a suite with cases cannot become held-out, and capture refuses a suite flipped to held-out', async () => {
    const world = createStubTasksAndDiagnostics();
    const h = await bootKitInIsolation(evalsKit, {
      driverDefinitions: drivers(),
      extraKits: [world.stubKit],
      stubPorts: { [TASKS_PORT]: world.tasksPort, [DIAGNOSTICS_PORT]: world.diagnosticsPort },
    });
    try {
      const evals = h.kernel.requirePort<EvalsPort>(EVALS_PORT);
      const ctx = h.kernel.createContext({ tenantId: 't1' });
      const runOnce = async (text: string) => {
        world.enqueueTurn({ text, costUsd: 0.001 });
        const t = await world.tasksPort.createTask(ctx, { prompt: 'q' });
        return (await world.tasksPort.runTask(ctx, t.id)).activeRunId!;
      };
      await evals.captureCase(ctx, { suite: 'from-prod', runId: await runOnce('a1') });
      await assert.rejects(evals.configureSuite!(ctx, 'from-prod', { heldOut: true }), { code: 'SUITE_NOT_EMPTY' });

      // A capture that expects a non-held-out suite (what auto-capture passes) refuses a held-out one.
      await evals.configureSuite!(ctx, 'gate', { heldOut: true });
      await assert.rejects(
        evals.captureCase(ctx, { suite: 'gate', runId: await runOnce('a2'), heldOut: false }),
        { code: 'SUITE_HELD_OUT_MISMATCH' }
      );
      assert.equal((await evals.listCases(ctx, 'gate')).length, 0);
    } finally {
      await h.stop();
    }
  });

  it('review #88: a suite run under capture "metadata" keeps verdicts and metrics, never answers or failure text', async () => {
    const world = createStubTasksAndDiagnostics();
    const h = await bootKitInIsolation(evalsKit, {
      driverDefinitions: drivers(),
      extraKits: [world.stubKit],
      stubPorts: { [TASKS_PORT]: world.tasksPort, [DIAGNOSTICS_PORT]: world.diagnosticsPort },
    });
    try {
      const evals = h.kernel.requirePort<EvalsPort>(EVALS_PORT);
      const full = h.kernel.createContext({ tenantId: 't1' });
      world.enqueueTurn({ text: 'Use mTLS certificates.', costUsd: 0.001 });
      const baseTask = await world.tasksPort.createTask(full, { prompt: 'How do services auth?' });
      const doneBase = await world.tasksPort.runTask(full, baseTask.id);
      await evals.captureCase(full, { suite: 'quiet', runId: doneBase.activeRunId!, expect: { outputIncludes: ['mTLS'] } });

      const metadataOnly = h.kernel.createContext({ tenantId: 't1', capture: 'metadata' });
      world.enqueueTurn({ text: 'The patient record says: diabetic, ward 4.', costUsd: 0.001 });
      const report = await evals.runSuite(metadataOnly, 'quiet', { repeats: 1 });
      assert.equal(report.passRate, 0);
      const stored = await evals.getReport(full, report.id);
      const text = JSON.stringify(stored);
      assert.ok(!text.includes('diabetic'), 'the answer was kept');
      assert.ok(!text.includes('mTLS'), 'a failure quote was kept');
      const attempt = stored!.cases[0]!.attempts[0]!;
      assert.equal(attempt.outcome.output, undefined);
      assert.equal(attempt.passed, false);
      assert.ok(attempt.failures.length > 0);
    } finally {
      await h.stop();
    }
  });

  it('review #91: compares cost over successful runs only, and an unrecorded baseline cost is unknown, not $0', () => {
    const ok = (costUsd: number | undefined, tokens = 100) => ({
      status: 'completed',
      steps: 1,
      inputTokens: tokens,
      outputTokens: 0,
      ...(costUsd !== undefined ? { costUsd } : {}),
    });
    // A candidate that failed fast and cheaply does not pull its average under the baseline's.
    const failedCheap = { status: 'failed', steps: 1, inputTokens: 1, outputTokens: 0, costUsd: 0.0001 };
    const mixed = compareEvalCosts([ok(0.01)], [ok(0.03), failedCheap], 1.2);
    assert.equal(mixed.candidateCostUsd, 0.03);
    assert.equal(mixed.moreExpensive, true);

    // A baseline captured without a cost (a scripted model) never flags a paid candidate by cost.
    const unknownBase = compareEvalCosts([ok(undefined)], [ok(0.02)], 1.2);
    assert.equal(unknownBase.moreExpensive, false);
    // Nor does a $0 baseline: an unpriced model records 0, which cannot be told from free.
    assert.equal(compareEvalCosts([ok(0)], [ok(0.02)], 1.2).moreExpensive, false);
    // Token growth is still caught against it.
    assert.equal(compareEvalCosts([ok(0, 100)], [ok(0.02, 300)], 1.2).moreExpensive, true);
    // No successful run on one side: nothing to compare.
    assert.equal(compareEvalCosts([ok(0.01)], [failedCheap], 1.2).moreExpensive, false);
  });

  it('review #90/#92: a cooldown-skipped judge is unscored, and a judge reply that fails to parse keeps its cost', async () => {
    // #92: the judge was paid for even when its reply is not JSON.
    const unparsable = createScriptedModel({
      turns: [{ text: 'not json at all {', usage: { inputTokens: 20, outputTokens: 10, costUsd: 0.007 } }],
    });
    const parseCtx = { nowMs: () => 0 } as unknown as RuntimeContext;
    const failed = await scoreWithModelJudge(parseCtx, unparsable, {
      prompt: 'p',
      answer: 'a',
      expect: { scorer: { kind: 'model-judge' } },
    });
    assert.equal(failed.passed, false);
    assert.equal(failed.judgeCostUsd, 0.007);

    // #90: within the cooldown, a different answer gets no verdict; it is left unscored, not failed.
    const world = createStubTasksAndDiagnostics();
    const judgeModel = createScriptedModel({
      turns: [{ structured: { pass: true, score: 0.95, rationale: 'Accurate.' }, usage: { inputTokens: 20, outputTokens: 10, costUsd: 0.005 } }],
    });
    const clock = new FakeClock(Date.parse('2026-11-23T12:00:00Z'));
    const h = await bootKitInIsolation(evalsKit, {
      driverDefinitions: drivers(),
      extraKits: [world.stubKit],
      stubPorts: { [TASKS_PORT]: world.tasksPort, [DIAGNOSTICS_PORT]: world.diagnosticsPort, [MODEL_PORT]: judgeModel },
      kitConfig: { judgeCooldownMs: 60_000 },
      clock,
    });
    try {
      const evals = h.kernel.requirePort<EvalsPort>(EVALS_PORT);
      const ctx = h.kernel.createContext({ tenantId: 't1' });
      world.enqueueTurn({ text: 'Use mTLS certificates.', costUsd: 0.001 });
      const baseTask = await world.tasksPort.createTask(ctx, { prompt: 'How do services auth?' });
      const doneBase = await world.tasksPort.runTask(ctx, baseTask.id);
      await evals.captureCase(ctx, {
        suite: 'judged',
        runId: doneBase.activeRunId!,
        expect: { outputIncludes: ['mTLS'], correction: 'Use mTLS certificates.', scorer: { kind: 'model-judge', minScore: 0.85 } },
      });

      world.enqueueTurn({ text: 'Services use mTLS.', costUsd: 0.001 });
      const first = await evals.runSuite(ctx, 'judged', { repeats: 1 });
      assert.equal(first.scoredPassRate, 1);

      world.enqueueTurn({ text: 'Auth is mTLS between services.', costUsd: 0.001 });
      const second = await evals.runSuite(ctx, 'judged', { repeats: 1 });
      assert.equal(second.judgeSkippedCooldown, 1);
      assert.equal(second.scoredPassRate, undefined, 'an unjudged answer must not count as a failed score');
      assert.equal(second.passRate, 1);
      assert.equal(second.deterministicPassRate, 1);
      // A run with an unjudged answer says so, in its report and its event, so a gate can refuse it.
      assert.equal(first.unscoredAttempts, 0);
      assert.equal(second.unscoredAttempts, 1);
      const completed = (await h.store.readEvents({ tenantId: 't1', types: [EVENT_EVAL_COMPLETED] })).map(
        (e) => e.payload as EvalCompletedPayload
      );
      assert.equal(completed.find((p) => p.evalRunId === second.id)?.unscoredAttempts, 1);
      assert.equal(completed.find((p) => p.evalRunId === first.id)?.unscoredAttempts, undefined);
    } finally {
      await h.stop();
    }
  });

  it('keeps judge verdicts only for the cooldown, and at most MAX_JUDGE_CACHE_ENTRIES of them', () => {
    const cache = new Map<string, JudgeCacheEntry>();
    const verdict = (atMs: number): JudgeCacheEntry => ({
      atMs,
      answerHash: 'h',
      result: { kind: 'model-judge', passed: true, score: 1, threshold: 0.85, rationale: 'ok' },
    });
    const cooldownMs = 60_000;
    // More cases than the cap within one cooldown: the oldest go first.
    for (let i = 0; i <= MAX_JUDGE_CACHE_ENTRIES; i++) rememberJudgeVerdict(cache, `case-${i}`, verdict(1_000 + i), cooldownMs);
    assert.equal(cache.size, MAX_JUDGE_CACHE_ENTRIES);
    assert.equal(cache.has('case-0'), false);
    assert.equal(cache.has(`case-${MAX_JUDGE_CACHE_ENTRIES}`), true);
    // A case judged again is the newest, so it outlives the ones judged before it.
    rememberJudgeVerdict(cache, 'case-1', verdict(30_000), cooldownMs);
    // Past their cooldown, every older verdict goes on the next one kept.
    rememberJudgeVerdict(cache, 'late', verdict(1_000 + MAX_JUDGE_CACHE_ENTRIES + cooldownMs), cooldownMs);
    assert.deepEqual([...cache.keys()], ['case-1', 'late']);
  });

  it('review #90: the judge cooldown of one candidate never leaves another candidate unjudged', async () => {
    const world = createStubTasksAndDiagnostics();
    const verdict = { structured: { pass: true, score: 0.95, rationale: 'Accurate.' }, usage: { inputTokens: 20, outputTokens: 10, costUsd: 0.005 } };
    const judgeModel = createScriptedModel({ turns: [verdict, verdict] });
    const clock = new FakeClock(Date.parse('2026-11-23T12:00:00Z'));
    const h = await bootKitInIsolation(evalsKit, {
      driverDefinitions: drivers(),
      extraKits: [world.stubKit],
      stubPorts: { [TASKS_PORT]: world.tasksPort, [DIAGNOSTICS_PORT]: world.diagnosticsPort, [MODEL_PORT]: judgeModel },
      kitConfig: { judgeCooldownMs: 60_000 },
      clock,
    });
    try {
      const evals = h.kernel.requirePort<EvalsPort>(EVALS_PORT);
      const ctx = h.kernel.createContext({ tenantId: 't1' });
      world.enqueueTurn({ text: 'Use mTLS certificates.', costUsd: 0.001 });
      const baseTask = await world.tasksPort.createTask(ctx, { prompt: 'How do services auth?' });
      const doneBase = await world.tasksPort.runTask(ctx, baseTask.id);
      await evals.captureCase(ctx, {
        suite: 'judged',
        runId: doneBase.activeRunId!,
        expect: { outputIncludes: ['mTLS'], correction: 'Use mTLS certificates.', scorer: { kind: 'model-judge', minScore: 0.85 } },
      });

      world.enqueueTurn({ text: 'Services use mTLS.', costUsd: 0.001 });
      const v1 = await evals.runSuite(ctx, 'judged', { agentDefId: 'assistant@v1' });
      world.enqueueTurn({ text: 'Auth is mTLS between services.', costUsd: 0.001 });
      const v2 = await evals.runSuite(ctx, 'judged', { agentDefId: 'assistant@v2' });
      assert.equal(v1.judgeCalls, 1);
      assert.equal(v2.judgeCalls, 1, "v1's cooldown must not skip v2's judge");
      assert.equal(v2.judgeSkippedCooldown, 0);
      assert.equal(v2.unscoredAttempts, 0);
      assert.equal(v2.scoredPassRate, 1);
    } finally {
      await h.stop();
    }
  });

  it('auto-captures person corrections with token-overlap scorer while ignoring scorer feedback by default, and detects session signals', async () => {
    const world = createStubTasksAndDiagnostics();
    const h = await bootKitInIsolation(evalsKit, {
      driverDefinitions: drivers(),
      extraKits: [world.stubKit],
      stubPorts: {
        [TASKS_PORT]: world.tasksPort,
        [DIAGNOSTICS_PORT]: world.diagnosticsPort,
      },
      kitConfig: { autoCaptureSuite: 'regressions' },
    });
    const evals = h.kernel.requirePort<EvalsPort>(EVALS_PORT);
    const ctx = h.kernel.createContext({ tenantId: 't1' });

    // 1. Run with person feedback + correction auto-captures with token-overlap scorer.
    world.enqueueTurn({ text: 'Use API keys.' });
    const t1 = await world.tasksPort.createTask(ctx, { prompt: 'How do services auth?' });
    const t1Done = await world.tasksPort.runTask(ctx, t1.id);
    await world.diagnosticsPort.recordFeedback(ctx, {
      runId: t1Done.activeRunId!,
      rating: 'down',
      source: 'person',
      correction: 'Services authenticate with mTLS certificates.',
    });
    await h.kernel.drainEvents('t1');
    const captured = await evals.listCases(ctx, 'regressions');
    assert.equal(captured.length, 1);
    assert.equal(captured[0]!.expect.correction, 'Services authenticate with mTLS certificates.');
    assert.equal(captured[0]!.expect.scorer?.kind, 'token-overlap');

    // 2. Implicit session signals record scorer feedback (and do NOT auto-capture without autoCaptureScorerFeedback).
    world.enqueueTurn({ text: 'Wrong first try' });
    const sTask1 = await world.tasksPort.createTask(ctx, { prompt: 'Deploy status?' });
    const sTask1Done = await world.tasksPort.runTask(ctx, sTask1.id);
    world.enqueueTurn({ text: '', status: 'blocked_output', haltCode: 'SECRET_LEAK' });
    const sTask2 = await world.tasksPort.createTask(ctx, { prompt: 'Deploy   status?' });
    const sTask2Done = await world.tasksPort.runTask(ctx, sTask2.id);

    const run1Id = sTask1Done.activeRunId!;
    const run2Id = sTask2Done.activeRunId!;
    world.runSummaries.set(run1Id, {
      runId: run1Id,
      taskId: sTask1.id,
      traceId: 'tr-1',
      mode: 'live',
      status: 'completed',
      category: 'ok',
      modelIds: ['m'],
      steps: 1,
      modelCalls: 1,
      modelErrors: 0,
      inputTokens: 10,
      outputTokens: 10,
      costUsd: 0.001,
      modelMs: 10,
      toolCalls: 0,
      toolFailures: 0,
      tools: {},
      refusals: 0,
      refusedBy: {},
      feedback: { up: 0, down: 0 },
      sessionId: 'ses-sig',
      firstEventAt: '2026-11-23T12:00:00.000Z',
      lastEventAt: '2026-11-23T12:00:01.000Z',
    });
    world.runSummaries.set(run2Id, {
      runId: run2Id,
      taskId: sTask2.id,
      traceId: 'tr-2',
      mode: 'live',
      status: 'blocked_output',
      haltCode: 'SECRET_LEAK',
      category: 'output_blocked',
      modelIds: ['m'],
      steps: 1,
      modelCalls: 1,
      modelErrors: 0,
      inputTokens: 10,
      outputTokens: 10,
      costUsd: 0.001,
      modelMs: 10,
      toolCalls: 0,
      toolFailures: 0,
      tools: {},
      refusals: 1,
      refusedBy: {},
      feedback: { up: 0, down: 0 },
      sessionId: 'ses-sig',
      firstEventAt: '2026-11-23T12:00:05.000Z',
      lastEventAt: '2026-11-23T12:00:06.000Z',
    });
    world.sessions.set('ses-sig', {
      sessionId: 'ses-sig',
      traces: 2,
      traceIds: ['tr-1', 'tr-2'],
      actorIds: ['u1'],
      admissions: { accepted: 2, rejected: 0, rejectedCodes: {} },
      tasks: 2,
      taskIds: [sTask1.id, sTask2.id],
      runs: 2,
      runIds: [run1Id, run2Id],
      outcomes: { completed: 1, blocked_output: 1 },
      modelCalls: 2,
      modelErrors: 0,
      inputTokens: 20,
      outputTokens: 20,
      costUsd: 0.002,
      toolCalls: 0,
      toolFailures: 0,
      toolCallsOutsideRuns: 0,
      refusals: 1,
      refusalsOutsideRuns: 0,
      feedback: { up: 0, down: 0 },
      firstEventAt: '2026-11-23T12:00:00.000Z',
      lastEventAt: '2026-11-23T12:00:06.000Z',
    });

    const sig1 = await evals.scoreSessionSignals!(ctx, 'ses-sig');
    assert.equal(sig1.signalsDetected.length, 2);
    assert.equal(sig1.recordedFeedbackIds.length, 2);
    await h.kernel.drainEvents('t1');
    // Still 1 auto-captured case because implicit scorer feedback is NOT auto-captured when autoCaptureScorerFeedback is false.
    assert.equal((await evals.listCases(ctx, 'regressions')).length, 1);

    // Calling scoreSessionSignals a second time is idempotent.
    const sig2 = await evals.scoreSessionSignals!(ctx, 'ses-sig');
    assert.equal(sig2.recordedFeedbackIds.length, 0);

    await h.stop();
  });

  it('R1-2: enforces hostMembers on configureSuite/createTrialCase, one-way heldOut, and immutable suite locking', async () => {
    const world = createStubTasksAndDiagnostics();
    let kitEvalsFacade: EvalsPort | undefined;
    const probeKit: KitDefinition = {
      manifest: {
        id: 'probe-evals-consumer',
        version: '0.1.0',
        needs: { minLevel: 'review' },
        provides: [],
        requires: [EVALS_PORT],
        optional: [],
        owns: [],
        collections: [],
        runs: [],
        contributes: [],
        events: { publishes: [], listens: [] },
        configSchema: EMPTY_CONFIG_SCHEMA,
      },
      create(handles) {
        kitEvalsFacade = handles.requirePort<EvalsPort>(EVALS_PORT);
        return {};
      },
    };
    const h = await bootKitInIsolation(evalsKit, {
      driverDefinitions: drivers(),
      extraKits: [world.stubKit, probeKit],
      stubPorts: { [TASKS_PORT]: world.tasksPort, [DIAGNOSTICS_PORT]: world.diagnosticsPort },
    });
    try {
      // Kits cannot access host-only suite mutation members; hosts retain full access.
      assert.ok(kitEvalsFacade !== undefined);
      assert.equal(kitEvalsFacade.configureSuite, undefined, 'configureSuite must be stripped from kit facades');
      assert.equal(kitEvalsFacade.createTrialCase, undefined, 'createTrialCase must be stripped from kit facades');

      const evals = h.kernel.requirePort<EvalsPort>(EVALS_PORT);
      assert.equal(typeof evals.configureSuite, 'function');
      assert.equal(typeof evals.createTrialCase, 'function');

      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'operator-1' });
      const runOnce = async (text: string) => {
        world.enqueueTurn({ text, costUsd: 0.001 });
        const t = await world.tasksPort.createTask(ctx, { prompt: 'q' });
        return (await world.tasksPort.runTask(ctx, t.id)).activeRunId!;
      };

      // One-way heldOut: cannot flip heldOut from true back to false.
      const heldReplay = await evals.configureSuite!(ctx, 'held-replay', { heldOut: true, description: 'v1 gate' });
      assert.equal(heldReplay.heldOut, true);
      await assert.rejects(
        () => evals.configureSuite!(ctx, 'held-replay', { heldOut: false }),
        { code: CODE_EVAL_SUITE_HELD_OUT_IMMUTABLE }
      );

      // Capture one case, then lock the replay suite; further captures, unlocks, and edits are refused.
      await evals.captureCase(ctx, { suite: 'held-replay', runId: await runOnce('baseline-1'), heldOut: true });
      const lockedReplay = await evals.configureSuite!(ctx, 'held-replay', { locked: true });
      assert.equal(lockedReplay.locked, true);
      // Idempotent lock call succeeds.
      assert.equal((await evals.configureSuite!(ctx, 'held-replay', { locked: true })).locked, true);

      await assert.rejects(
        () => evals.configureSuite!(ctx, 'held-replay', { locked: false }),
        { code: CODE_EVAL_SUITE_LOCKED }
      );
      await assert.rejects(
        () => evals.configureSuite!(ctx, 'held-replay', { description: 'tampered' }),
        { code: CODE_EVAL_SUITE_LOCKED }
      );
      const secondRunId = await runOnce('baseline-2');
      await assert.rejects(
        () => evals.captureCase(ctx, { suite: 'held-replay', runId: secondRunId, heldOut: true }),
        { code: CODE_EVAL_SUITE_LOCKED }
      );
      // A run of the locked suite says so, for a release gate that requires it.
      const lockedRun = await evals.runSuite(ctx, 'held-replay');
      assert.deepEqual([lockedRun.heldOut, lockedRun.locked], [true, true]);

      // Trial suite: heldOut + sourceRunId + immutable locking.
      await evals.configureSuite!(ctx, 'held-trials', { kind: 'trial', heldOut: true });
      const tc = await evals.createTrialCase!(ctx, 'held-trials', {
        name: 'Curated regression',
        input: { prompt: 'Check edge case' },
        check: { expect: { status: 'completed' } },
        sourceRunId: 'run-prod-curated-1',
      });
      assert.equal(tc.sourceRunId, 'run-prod-curated-1');
      await evals.configureSuite!(ctx, 'held-trials', { locked: true });
      await assert.rejects(
        () =>
          evals.createTrialCase!(ctx, 'held-trials', {
            name: 'Injected easy case',
            input: { prompt: 'Say ok' },
            check: { expect: { status: 'completed' } },
          }),
        { code: CODE_EVAL_SUITE_LOCKED }
      );
      await assert.rejects(
        () => evals.configureSuite!(ctx, 'held-trials', { heldOut: false }),
        { code: CODE_EVAL_SUITE_HELD_OUT_IMMUTABLE }
      );
    } finally {
      await h.stop();
    }
  });
});
