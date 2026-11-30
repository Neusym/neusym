import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ARTIFACTS_PORT, type ArtifactsPort } from '@neusym/contract-artifacts';
import { CONVERGENCE_PORT, type ConvergencePort } from '@neusym/contract-convergence';
import {
  CODE_INDEPENDENT_REVIEW_DISAGREED,
  CODE_INDEPENDENT_REVIEW_REQUIRED,
  REVIEW_PORT,
  buildReviewContractCases,
  type ReviewPort,
  type ReviewVerdictOutput,
} from '@neusym/contract-review';
import { TASKS_PORT, type TasksPort } from '@neusym/contract-tasks';
import { POINT_ACTION_AUTHORIZE } from '@neusym/contract-tools';
import memoryBlobsEngine from '@neusym/engine-blobs-memory';
import inprocBusEngine from '@neusym/engine-bus-inproc';
import memoryStoreEngine from '@neusym/engine-store-memory';
import artifactsKit from '@neusym/kit-artifacts';
import completionGateKit from '@neusym/kit-completion-gate';
import convergenceKit from '@neusym/kit-convergence';
import goalsKit from '@neusym/kit-goals';
import tasksKit from '@neusym/kit-tasks';
import toolGatewayKit from '@neusym/kit-tool-gateway';
import type { EngineDefinition } from '@neusym/sdk';
import { createBaseplateHarness } from '@neusym/testkit';
import independentReviewKit from '../src/index.js';

const engines = (): Map<string, EngineDefinition> =>
  new Map<string, EngineDefinition>([
    ['store', memoryStoreEngine],
    ['bus', inprocBusEngine],
    ['blobs', memoryBlobsEngine],
  ]);

describe('@neusym/kit-independent-review (contract suite + isolation + completion-gate interop)', () => {
  const cases = buildReviewContractCases(async () => {
    const verdicts = new Map<string, ReviewVerdictOutput>();
    const h = await createBaseplateHarness({
      level: 'draft',
      levelRules: [],
      kits: [tasksKit, goalsKit, artifactsKit, completionGateKit, toolGatewayKit, independentReviewKit],
      kitConfigs: { 'completion-gate': { requireEvidenceArtifacts: true, requireTrustedEvidence: true } },
      engineDefinitions: engines(),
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
      engineDefinitions: engines(),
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
});
