import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ARTIFACTS_PORT, type ArtifactsPort } from '@neusym/contract-artifacts';
import { CONVERGENCE_PORT, type ConvergencePort } from '@neusym/contract-convergence';
import { EXECUTOR_CONTRACT, EXECUTOR_PORT, type AgentDefRecord, type ExecutorPort } from '@neusym/contract-executor';
import {
  CODE_INDEPENDENT_REVIEW_DISAGREED,
  CODE_INDEPENDENT_REVIEW_REQUIRED,
  REVIEW_PORT,
  REVIEW_REQUEST_TOOL,
  REVIEW_SIGNAL_KIND,
  buildReviewContractCases,
  CODE_REVIEW_DIVERSITY_UNSATISFIED,
  type ReviewPort,
  type ReviewVerdictOutput,
} from '@neusym/contract-review';
import { TASKS_PORT, type TasksPort } from '@neusym/contract-tasks';
import { POINT_ACTION_AUTHORIZE, TOOLS_PORT, type ToolsPort } from '@neusym/contract-tools';
import memoryBlobsDriver from '@neusym/driver-blobs-memory';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import memoryStoreDriver from '@neusym/driver-store-memory';
import artifactsKit from '@neusym/kit-artifacts';
import completionGateKit from '@neusym/kit-completion-gate';
import convergenceKit from '@neusym/kit-convergence';
import goalsKit from '@neusym/kit-goals';
import tasksKit from '@neusym/kit-tasks';
import toolGatewayKit from '@neusym/kit-tool-gateway';
import { EMPTY_CONFIG_SCHEMA, type DriverDefinition, type KitDefinition } from '@neusym/sdk';
import { createBaseplateHarness } from '@neusym/testkit';
import independentReviewKit from '../src/index.js';

const drivers = (): Map<string, DriverDefinition> =>
  new Map<string, DriverDefinition>([
    ['store', memoryStoreDriver],
    ['bus', inprocBusDriver],
    ['blobs', memoryBlobsDriver],
  ]);

describe('@neusym/kit-independent-review (contract suite + isolation + completion-gate interop)', () => {
  const cases = buildReviewContractCases(async () => {
    const verdicts = new Map<string, ReviewVerdictOutput>();
    const h = await createBaseplateHarness({
      level: 'draft',
      levelRules: [],
      kits: [tasksKit, goalsKit, artifactsKit, completionGateKit, toolGatewayKit, independentReviewKit],
      kitConfigs: { 'completion-gate': { requireEvidenceArtifacts: true, requireTrustedEvidence: true } },
      driverDefinitions: drivers(),
    });
    const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
    tasks.registerExecutor(async (runCtx, task) => {
      const verdict = verdicts.get(task.id) ?? { verdict: 'approve', findings: [] };
      const done = await tasks.completeTask(runCtx, task.id, {
        output: JSON.stringify(verdict),
        structuredOutput: verdict,
      });
      assert.equal(done.completed, true, `Reviewer task should complete cleanly under completion-gate: ${done.reason}`);
      return done.task;
    });
    const ctx = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'op-1' });
    return {
      review: h.kernel.requirePort<ReviewPort>(REVIEW_PORT),
      ctx,
      otherTenantCtx: h.kernel.createContext({ tenantId: 'tenant-b', actorId: 'op-2' }),
      completeReviewerTask: async (taskId, verdict) => {
        verdicts.set(taskId, verdict);
        await tasks.runTask(ctx, taskId);
      },
      drainEvents: (tid) => h.kernel.drainEvents(tid),
      cleanup: () => h.stop(),
    };
  });

  for (const c of cases) {
    it(`contract: ${c.name}`, () => c.run());
  }

  it('prevents producer transcript leakage, records unanimous rejections in convergence, and gates configured tools', async () => {
    const verdicts = new Map<string, ReviewVerdictOutput>();
    const h = await createBaseplateHarness({
      level: 'draft',
      levelRules: [],
      kits: [tasksKit, goalsKit, artifactsKit, completionGateKit, toolGatewayKit, convergenceKit, independentReviewKit],
      kitConfigs: {
        'completion-gate': { requireEvidenceArtifacts: true, requireTrustedEvidence: true },
        'independent-review': { defaultReviewerCount: 2, requireReviewForTools: ['ship.artifact'] },
      },
      driverDefinitions: drivers(),
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'op-1' });
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const artifacts = h.kernel.requirePort<ArtifactsPort>(ARTIFACTS_PORT);
      const review = h.kernel.requirePort<ReviewPort>(REVIEW_PORT);
      const conv = h.kernel.requirePort<ConvergencePort>(CONVERGENCE_PORT);

      tasks.registerExecutor(async (runCtx, task) => {
        const verdict = verdicts.get(task.id) ?? { verdict: 'approve', findings: [] };
        const done = await tasks.completeTask(runCtx, task.id, {
          output: JSON.stringify(verdict),
          structuredOutput: verdict,
        });
        assert.equal(done.completed, true);
        return done.task;
      });

      const producerTask = await tasks.createTask(ctx, {
        prompt: 'PRODUCER_PRIVATE_CHAIN_OF_THOUGHT_SECRET',
        contextItems: [
          { id: 'prod-1', source: 'user', tenantId: 't1', kind: 'notes', content: 'PRODUCER_PRIVATE_NOTE' },
        ],
      });
      const saved = await artifacts.saveArtifact(ctx, {
        key: 'candidate',
        kind: 'data',
        content: '{"delta":"v1"}',
        contentType: 'application/json',
        taskId: producerTask.id,
      });

      // Before review -> action.authorize denies with INDEPENDENT_REVIEW_REQUIRED
      const preGate = await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, {
        toolName: 'ship.artifact',
        effect: 'draft',
        args: { archiveArtifactId: saved.artifact.id },
      });
      assert.equal(preGate.decision, 'deny');
      assert.equal(preGate.code, CODE_INDEPENDENT_REVIEW_REQUIRED);

      // Request review -> inspect reviewer task context to prove ZERO producer transcript leakage
      const req = await review.requestReview(ctx, {
        subjectKind: 'action',
        subjectId: 'ship.artifact',
        artifactIds: [saved.artifact.id],
        args: { archiveArtifactId: saved.artifact.id },
        parentTaskId: producerTask.id,
      });
      for (const rTaskId of req.reviewerTaskIds) {
        const rTask = (await tasks.getTask(ctx, rTaskId))!;
        const serialized = JSON.stringify({ prompt: rTask.prompt, contextItems: rTask.contextItems });
        assert.doesNotMatch(serialized, /PRODUCER_PRIVATE/);
      }
      // Reviewers are told what to read and how: platform facts in the trusted subject, the
      // producer's own naming of the artifact in an untrusted item.
      const reviewer = (await tasks.getTask(ctx, req.reviewerTaskIds[0]!))!;
      const subject = reviewer.contextItems.find((c) => c.kind === 'review_subject')!;
      assert.equal(subject.tainted, false);
      assert.deepEqual((subject.content as { artifacts: unknown[] }).artifacts, [
        { artifactId: saved.artifact.id, kind: 'data', sizeBytes: saved.artifact.sizeBytes, contentType: 'application/json' },
      ]);
      assert.match(String((subject.content as { howToRead: string }).howToRead), /artifacts\.read/);
      const refs = reviewer.contextItems.find((c) => c.kind === 'review_subject_refs')!;
      assert.equal(refs.tainted, true);
      assert.deepEqual(refs.content, { artifacts: [{ artifactId: saved.artifact.id, key: 'candidate' }] });

      // Unanimous rejection feeds findings into convergence
      verdicts.set(req.reviewerTaskIds[0]!, {
        verdict: 'reject',
        findings: [{ severity: 'high', summary: 'Missing boundary guard' }],
      });
      verdicts.set(req.reviewerTaskIds[1]!, {
        verdict: 'reject',
        findings: [{ severity: 'high', summary: 'Missing boundary guard' }],
      });
      await tasks.runTask(ctx, req.reviewerTaskIds[0]!);
      await tasks.runTask(ctx, req.reviewerTaskIds[1]!);
      await h.kernel.drainEvents('t1');

      const ledger = await conv.getLedger(ctx, producerTask.id);
      assert.equal(ledger?.attempts.length, 1);
      assert.equal(ledger?.attempts[0]!.stageReached, 'independent_review');

      // Disagreement blocks with INDEPENDENT_REVIEW_DISAGREED until human resolves
      const req2 = await review.requestReview(ctx, {
        subjectKind: 'action',
        subjectId: 'ship.artifact',
        artifactIds: [saved.artifact.id],
        args: { archiveArtifactId: saved.artifact.id },
        parentTaskId: producerTask.id,
      });
      verdicts.set(req2.reviewerTaskIds[0]!, { verdict: 'approve', findings: [] });
      verdicts.set(req2.reviewerTaskIds[1]!, {
        verdict: 'reject',
        findings: [{ severity: 'medium', summary: 'Concern' }],
      });
      await tasks.runTask(ctx, req2.reviewerTaskIds[0]!);
      await tasks.runTask(ctx, req2.reviewerTaskIds[1]!);
      await h.kernel.drainEvents('t1');

      const splitGate = await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, {
        toolName: 'ship.artifact',
        effect: 'draft',
        args: { archiveArtifactId: saved.artifact.id },
      });
      assert.equal(splitGate.decision, 'deny');
      assert.equal(splitGate.code, CODE_INDEPENDENT_REVIEW_DISAGREED);

      // Human resolves disagreement -> approved -> guard no longer denies!
      await review.resolveDisagreement(ctx, req2.id, { decision: 'approved', note: 'Approved by arbiter' });
      const postGate = await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, {
        toolName: 'ship.artifact',
        effect: 'draft',
        args: { archiveArtifactId: saved.artifact.id },
      });
      assert.notEqual(postGate.code, CODE_INDEPENDENT_REVIEW_DISAGREED);
      assert.notEqual(postGate.code, CODE_INDEPENDENT_REVIEW_REQUIRED);
    } finally {
      await h.stop();
    }
  });
  it('saves the review before any reviewer exists, withdraws a review whose reviewers could not all be created, and rejects a threshold review approval can no longer reach', async () => {
    let harness: Awaited<ReturnType<typeof createBaseplateHarness>> | undefined;
    const recordExisted: boolean[] = [];
    let failSecondReviewer = false;
    const watchedTasksKit: KitDefinition = {
      ...tasksKit,
      async create(handles, config) {
        const inner = await tasksKit.create(handles, config);
        const port = inner.ports![TASKS_PORT] as TasksPort;
        const watched: TasksPort = {
          ...port,
          async createTask(ctx, input) {
            const reviewer = /^(.*)-r(\d+)$/.exec(input.id ?? '');
            if (reviewer && harness) {
              const record = await harness.kernel.requirePort<ReviewPort>(REVIEW_PORT).getReview(ctx, reviewer[1]!);
              recordExisted.push(record !== undefined);
              if (failSecondReviewer && reviewer[2] === '2') throw new Error('task store full');
            }
            return port.createTask(ctx, input);
          },
        };
        return { ...inner, ports: { ...inner.ports, [TASKS_PORT]: watched } };
      },
    };
    const verdicts = new Map<string, ReviewVerdictOutput>();
    const h = await createBaseplateHarness({
      level: 'draft',
      levelRules: [],
      kits: [watchedTasksKit, goalsKit, artifactsKit, completionGateKit, toolGatewayKit, independentReviewKit],
      kitConfigs: { 'completion-gate': { requireEvidenceArtifacts: false } },
      driverDefinitions: drivers(),
    });
    harness = h;
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'op-1' });
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const review = h.kernel.requirePort<ReviewPort>(REVIEW_PORT);
      tasks.registerExecutor(async (runCtx, task) => {
        const verdict = verdicts.get(task.id) ?? { verdict: 'approve', findings: [] };
        return (await tasks.completeTask(runCtx, task.id, { output: JSON.stringify(verdict), structuredOutput: verdict })).task;
      });

      // 2-of-3 threshold: one approval and two rejections can never reach two approvals.
      const req = await review.requestReview(ctx, {
        subjectKind: 'action',
        subjectId: 'deploy',
        reviewerCount: 3,
        quorumMode: 'threshold',
        minApproveCount: 2,
      });
      assert.deepEqual(recordExisted, [true, true, true], 'each reviewer is created after its review is saved');
      verdicts.set(req.reviewerTaskIds[0]!, { verdict: 'approve', findings: [] });
      verdicts.set(req.reviewerTaskIds[1]!, { verdict: 'reject', findings: [{ severity: 'high', summary: 'No rollback' }] });
      verdicts.set(req.reviewerTaskIds[2]!, { verdict: 'reject', findings: [{ severity: 'high', summary: 'No rollback' }] });
      for (const id of req.reviewerTaskIds) await tasks.runTask(ctx, id);
      await h.kernel.drainEvents('t1');
      assert.equal((await review.getReview(ctx, req.id))?.status, 'rejected');

      // The second reviewer cannot be created: the request fails and leaves no review behind.
      failSecondReviewer = true;
      await assert.rejects(review.requestReview(ctx, { subjectKind: 'action', subjectId: 'deploy', reviewerCount: 2 }), /task store full/);
      const reviews = await review.listReviews(ctx, {});
      assert.deepEqual(reviews.map((r) => r.id), [req.id]);
      const orphan = (await tasks.listTasks!(ctx, {})).find((t) => t.id.endsWith('-r1') && t.id !== req.reviewerTaskIds[0]);
      assert.equal(orphan?.status, 'halted');
      assert.equal(orphan?.haltCode, 'REVIEW_WITHDRAWN');
    } finally {
      await h.stop();
    }
  });
  it('requireDistinctModels: each reviewer runs on a model of its own, never the producer\'s', async () => {
    const def = (id: string, model?: string): AgentDefRecord => ({
      id,
      name: id,
      version: 1,
      instructions: `inst ${id}`,
      ...(model !== undefined ? { model } : {}),
      specHash: `h-${id}`,
      createdAt: '2026-12-02T00:00:00.000Z',
    });
    const defs = new Map(
      [def('rev-a', 'anthropic/claude-sonnet-4'), def('rev-b', 'openai/gpt-4.1'), def('rev-c', 'anthropic/claude-sonnet-4'), def('prod', 'openai/gpt-4.1'), def('plain')].map(
        (d) => [d.id, d] as const
      )
    );
    const executor: Partial<ExecutorPort> = { getAgentDef: async (_ctx, id) => defs.get(id) };
    const executorKit: KitDefinition = {
      manifest: {
        id: 'agent-defs-stub',
        version: '0.1.0',
        needs: { minLevel: 'review' },
        provides: [EXECUTOR_PORT],
        requires: [],
        optional: [],
        owns: [],
        collections: [],
        runs: [],
        contributes: [],
        events: { publishes: [], listens: [] },
        configSchema: EMPTY_CONFIG_SCHEMA,
      },
      contracts: { ports: [EXECUTOR_CONTRACT] },
      create: () => ({ ports: { [EXECUTOR_PORT]: executor } }),
    };
    const h = await createBaseplateHarness({
      level: 'draft',
      levelRules: [],
      kits: [tasksKit, goalsKit, artifactsKit, completionGateKit, toolGatewayKit, executorKit, independentReviewKit],
      kitConfigs: { 'independent-review': { requireDistinctModels: true } },
      driverDefinitions: drivers(),
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'op-1' });
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const review = h.kernel.requirePort<ReviewPort>(REVIEW_PORT);
      const producer = await tasks.createTask(ctx, { prompt: 'Write the migration', agentDefId: 'prod' });
      const request = (reviewerAgentDefIds: string[]) =>
        review.requestReview(ctx, { subjectKind: 'action', subjectId: 'migrate', reviewerCount: 2, reviewerAgentDefIds, parentTaskId: producer.id });
      const refused = (err: unknown) => (err as { code?: unknown }).code === CODE_REVIEW_DIVERSITY_UNSATISFIED;

      await assert.rejects(request(['rev-a', 'rev-c']), refused, 'two reviewers on one model');
      await assert.rejects(request(['rev-a', 'rev-b']), refused, "a reviewer on the producer's model");
      await assert.rejects(request(['rev-a', 'missing']), refused, 'a model that cannot be read');
      // Refused requests leave nothing behind.
      assert.deepEqual(await review.listReviews(ctx, {}), []);

      const ok = await request(['rev-a', 'plain']);
      assert.equal(ok.requireDistinctModels, true);
      assert.equal(ok.reviewerTaskIds.length, 2);
    } finally {
      await h.stop();
    }
  });

  it('requireDistinctModels with reviewers asked for by name: an approval stands only if the definitions their runs got still differ', async () => {
    const def = (id: string, model: string): AgentDefRecord => ({
      id,
      name: id.split('@')[0]!,
      version: Number(id.split('@v')[1]),
      instructions: `inst ${id}`,
      model,
      specHash: `h-${id}`,
      createdAt: '2026-12-02T00:00:00.000Z',
    });
    // checker-b@v2 is a canary candidate on checker-a's model.
    const defs = new Map([def('checker-a@v1', 'model-a'), def('checker-b@v1', 'model-b'), def('checker-b@v2', 'model-a')].map((d) => [d.id, d] as const));
    let tasks!: TasksPort;
    let canary = false;
    const executor: Partial<ExecutorPort> = {
      async executeTask(runCtx, task) {
        const run = (await tasks.getLatestRunForTask(runCtx, task.id))!;
        const agentDefId = `${task.agentDefName}@v${canary && task.agentDefName === 'checker-b' ? 2 : 1}`;
        await tasks.saveCheckpoint(runCtx, run.id, { step: 1, tainted: false, observations: [], agentDefId });
        return (await tasks.completeTask(runCtx, task.id, { output: 'verdict', structuredOutput: { verdict: 'approve', findings: [] } })).task;
      },
      getAgentDef: async (_ctx, id) => defs.get(id),
      getActiveAgentDef: async (ctx, name) => ({ id: name, tenantId: ctx.tenantId, name, agentDefId: `${name}@v1`, updatedAt: '2026-12-02T00:00:00.000Z' }) as never,
    };
    const executorKit: KitDefinition = {
      manifest: {
        id: 'agent-defs-stub',
        version: '0.1.0',
        needs: { minLevel: 'review' },
        provides: [EXECUTOR_PORT],
        requires: [],
        optional: [],
        owns: [],
        collections: [],
        runs: [],
        contributes: [],
        events: { publishes: [], listens: [] },
        configSchema: EMPTY_CONFIG_SCHEMA,
      },
      contracts: { ports: [EXECUTOR_CONTRACT] },
      create: () => ({ ports: { [EXECUTOR_PORT]: executor } }),
    };
    const h = await createBaseplateHarness({
      level: 'draft',
      levelRules: [],
      kits: [tasksKit, goalsKit, artifactsKit, completionGateKit, toolGatewayKit, executorKit, independentReviewKit],
      kitConfigs: { 'independent-review': { requireDistinctModels: true, reviewerAgentDefNames: ['checker-a', 'checker-b'] } },
      driverDefinitions: drivers(),
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'op-1' });
      tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const review = h.kernel.requirePort<ReviewPort>(REVIEW_PORT);
      const settle = async () => {
        const req = await review.requestReview(ctx, { subjectKind: 'action', subjectId: 'migrate' });
        for (const id of req.reviewerTaskIds) await tasks.runTask(ctx, id);
        await h.kernel.drainEvents('t1');
        const done = (await review.getReview(ctx, req.id))!;
        return [done.status, done.distinctModelsViolation];
      };
      assert.deepEqual(await settle(), ['approved', undefined]);
      canary = true;
      assert.deepEqual(await settle(), ['disagreed', 'Two reviewers ran on the same model (model-a).']);
    } finally {
      await h.stop();
    }
  });

  it("requireDistinctModels without agent definitions: checked when the review settles, from the models each run used", async () => {
    const h = await createBaseplateHarness({
      level: 'draft',
      levelRules: [],
      kits: [tasksKit, goalsKit, artifactsKit, completionGateKit, toolGatewayKit, independentReviewKit],
      kitConfigs: { 'independent-review': { requireDistinctModels: true } },
      driverDefinitions: drivers(),
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'op-1' });
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const review = h.kernel.requirePort<ReviewPort>(REVIEW_PORT);
      // Each run records the models it used, as an executor's checkpoint does; a verdict per task.
      const modelsByTask = new Map<string, string[]>();
      const verdictByTask = new Map<string, ReviewVerdictOutput>();
      tasks.registerExecutor(async (runCtx, task) => {
        const run = (await tasks.getLatestRunForTask(runCtx, task.id))!;
        const models = modelsByTask.get(task.id) ?? [];
        await tasks.saveCheckpoint(runCtx, run.id, {
          step: 1,
          tainted: false,
          observations: [],
          ...(models.length > 0 ? { usage: { inputTokens: 1, outputTokens: 1, costUsd: 0, modelCalls: 1, modelIds: models } } : {}),
        });
        const verdict = verdictByTask.get(task.id) ?? { verdict: 'approve', findings: [] };
        return (await tasks.completeTask(runCtx, task.id, { output: 'verdict', structuredOutput: verdict })).task;
      });
      const producer = await tasks.createTask(ctx, { prompt: 'Write it' });
      modelsByTask.set(producer.id, ['model-p']);
      await tasks.runTask(ctx, producer.id);

      const settleWith = async (models: (string[] | undefined)[], verdict: ReviewVerdictOutput['verdict'] = 'approve') => {
        // A model-free workspace: the request is not refused up front.
        const req = await review.requestReview(ctx, { subjectKind: 'task', subjectId: producer.id, reviewerCount: 2, parentTaskId: producer.id });
        assert.deepEqual([req.requireDistinctModels, req.distinctModelsCheckedAt], [true, 'settle']);
        req.reviewerTaskIds.forEach((id, i) => {
          if (models[i] !== undefined) modelsByTask.set(id, models[i]!);
          verdictByTask.set(id, { verdict, findings: verdict === 'reject' ? [{ severity: 'high', summary: 'no' }] : [] });
        });
        for (const id of req.reviewerTaskIds) await tasks.runTask(ctx, id);
        await h.kernel.drainEvents('t1');
        return (await review.getReview(ctx, req.id))!;
      };

      const distinct = await settleWith([['model-a'], ['model-b']]);
      assert.deepEqual([distinct.status, distinct.distinctModelsViolation], ['approved', undefined]);
      const shared = await settleWith([['model-a'], ['model-a', 'model-c']]);
      assert.equal(shared.status, 'disagreed', 'two reviewers on one model need a person');
      assert.match(shared.distinctModelsViolation ?? '', /both ran on model-a/);
      const producers = await settleWith([['model-a'], ['model-p']]);
      assert.equal(producers.status, 'disagreed');
      assert.match(producers.distinctModelsViolation ?? '', /producer's model \(model-p\)/);
      const unknown = await settleWith([['model-a'], undefined]);
      assert.equal(unknown.status, 'disagreed');
      assert.match(unknown.distinctModelsViolation ?? '', /recorded no model/);
      // A rejection does not depend on who rejected.
      const rejected = await settleWith([['model-a'], ['model-a']], 'reject');
      assert.deepEqual([rejected.status, rejected.distinctModelsViolation], ['rejected', undefined]);
    } finally {
      await h.stop();
    }
  });

  it('review.request tool is idempotent across pendingTurn resumes and returns closed-vocabulary verdicts without duplicates', async () => {
    const h = await createBaseplateHarness({
      level: 'draft',
      levelRules: [],
      kits: [tasksKit, goalsKit, artifactsKit, completionGateKit, toolGatewayKit, independentReviewKit],
      driverDefinitions: drivers(),
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'agent-1' });
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const tools = h.kernel.requirePort<ToolsPort>(TOOLS_PORT);
      const review = h.kernel.requirePort<ReviewPort>(REVIEW_PORT);

      tasks.registerExecutor(async (runCtx, task) => {
        const verdict: ReviewVerdictOutput = {
          verdict: 'approve',
          findings: [{ severity: 'low', summary: 'Untrusted free-form reviewer prose that must not leak back' }],
        };
        const done = await tasks.completeTask(runCtx, task.id, {
          output: JSON.stringify(verdict),
          structuredOutput: verdict,
        });
        assert.equal(done.completed, true);
        return done.task;
      });

      const parent = await tasks.createTask(ctx, { prompt: 'Ship reviewed change' });
      const runCtx = { ...ctx, taskId: parent.id, runId: 'run-parent-1' };
      const callArgs = {
        subjectKind: 'action',
        subjectId: 'release.ship',
        args: { version: '1.2.3' },
        instructions: 'Please check version bump',
      };

      // 1. Initial call creates one review and parks on a wakeable review signal.
      const first = await tools.invoke(runCtx, {
        toolName: REVIEW_REQUEST_TOOL,
        args: callArgs,
        callId: 'call-rev-1',
      });
      assert.equal(first.status, 'ok');
      assert.equal(first.untrusted, false);
      assert.equal(first.wait?.kind, REVIEW_SIGNAL_KIND);
      const revId = (first.data as { reviewId: string; status: string; reviewerTaskIds: string[] }).reviewId;
      assert.equal(first.wait?.ref, revId);
      assert.equal((first.data as { status: string }).status, 'pending');

      // 2. Re-invoking with the same (runId, callId) while pending re-parks on the SAME review (no duplicate).
      const whilePending = await tools.invoke(runCtx, {
        toolName: REVIEW_REQUEST_TOOL,
        args: callArgs,
        callId: 'call-rev-1',
      });
      assert.equal(whilePending.status, 'ok');
      assert.equal(whilePending.wait?.kind, REVIEW_SIGNAL_KIND);
      assert.equal(whilePending.wait?.ref, revId);
      assert.equal((await review.listReviews(ctx, {})).length, 1);

      // 3. Complete both reviewers so the review settles to approved.
      const reviewerIds = (first.data as { reviewerTaskIds: string[] }).reviewerTaskIds;
      for (const id of reviewerIds) await tasks.runTask(ctx, id);
      await h.kernel.drainEvents('t1');
      assert.equal((await review.getReview(ctx, revId))?.status, 'approved');

      // 4. Resuming the parked pendingTurn re-invokes the same (runId, callId): must return settled result with NO wait.
      const resumed = await tools.invoke(runCtx, {
        toolName: REVIEW_REQUEST_TOOL,
        args: callArgs,
        callId: 'call-rev-1',
      });
      assert.equal(resumed.status, 'ok');
      assert.equal(resumed.untrusted, false);
      assert.equal(resumed.wait, undefined);
      const resumedData = resumed.data as {
        reviewId: string;
        status: string;
        verdicts: Array<{ reviewerIndex: number; verdict: string; findingSeverities: string[] }>;
      };
      assert.equal(resumedData.reviewId, revId);
      assert.equal(resumedData.status, 'approved');
      assert.deepEqual(resumedData.verdicts, [
        { reviewerIndex: 0, verdict: 'approve', findingSeverities: ['low'] },
        { reviewerIndex: 1, verdict: 'approve', findingSeverities: ['low'] },
      ]);
      assert.equal(
        JSON.stringify(resumedData).includes('Untrusted free-form reviewer prose'),
        false,
        'closed-vocabulary summary must not leak untrusted reviewer free text into clean writer runs'
      );
      assert.equal((await review.listReviews(ctx, {})).length, 1);

      // 5. A fresh callId in the same run creates a new independent review normally.
      const second = await tools.invoke(runCtx, {
        toolName: REVIEW_REQUEST_TOOL,
        args: { ...callArgs, args: { version: '1.2.4' } },
        callId: 'call-rev-2',
      });
      assert.equal(second.status, 'ok');
      assert.equal(second.wait?.kind, REVIEW_SIGNAL_KIND);
      assert.notEqual(second.wait?.ref, revId);
      assert.equal((await review.listReviews(ctx, {})).length, 2);
    } finally {
      await h.stop();
    }
  });
});
