import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { APPROVALS_PORT, type ApprovalsPort } from '@neusym/contract-approvals';
import { ARTIFACTS_PORT, type ArtifactsPort } from '@neusym/contract-artifacts';
import { GRANTS_PORT, type GrantsPort } from '@neusym/contract-grants';
import {
  CODE_UNDO_TIER_EVIDENCE_REQUIRED,
  CODE_UNDO_TIER_NO_UNDO,
  CODE_UNDO_TIER_REVIEW_REQUIRED,
  CODE_UNDO_TIER_TRACE_REQUIRED,
  REVERSIBILITY_PORT,
  type ReversibilityPort,
} from '@neusym/contract-reversibility';
import { REVIEW_PORT, type ReviewPort, type ReviewVerdictOutput } from '@neusym/contract-review';
import { TASKS_PORT, type TasksPort } from '@neusym/contract-tasks';
import { TOOLS_PORT, type ToolsPort } from '@neusym/contract-tools';
import memoryBlobsDriver from '@neusym/driver-blobs-memory';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import memoryStoreDriver from '@neusym/driver-store-memory';
import actionGateKit from '@neusym/kit-action-gate';
import approvalsKit from '@neusym/kit-approvals';
import artifactsKit from '@neusym/kit-artifacts';
import completionGateKit from '@neusym/kit-completion-gate';
import goalsKit from '@neusym/kit-goals';
import independentReviewKit from '@neusym/kit-independent-review';
import reversibilityGateKit from '@neusym/kit-reversibility-gate';
import tasksKit from '@neusym/kit-tasks';
import toolGatewayKit from '@neusym/kit-tool-gateway';
import type { DriverDefinition } from '@neusym/sdk';
import { createBaseplateHarness } from '@neusym/testkit';

describe('Reversibility + Independent Review 3-tier ladder (OSS)', () => {
  it('enforces one_click -> cleanup (Tier-01 evidence + Tier-02 trace + Tier-03 review) -> no_undo (wakeable approval on execute tool)', async () => {
    const verdicts = new Map<string, ReviewVerdictOutput>();
    let shipCalls = 0;

    const h = await createBaseplateHarness({
      level: 'commit',
      levelRules: [],
      kits: [
        tasksKit,
        goalsKit,
        artifactsKit,
        completionGateKit,
        toolGatewayKit,
        actionGateKit,
        approvalsKit,
        independentReviewKit,
        reversibilityGateKit,
      ],
      kitConfigs: {
        'action-gate': { standingSealMode: 'enforce' },
        'completion-gate': { requireEvidenceArtifacts: true, requireTrustedEvidence: true },
        'independent-review': { defaultReviewerCount: 2 },
      },
      driverDefinitions: new Map<string, DriverDefinition>([
        ['store', memoryStoreDriver],
        ['bus', inprocBusDriver],
        ['blobs', memoryBlobsDriver],
      ]),
    });

    try {
      const agentCtx = h.kernel.createContext({ tenantId: 't1', actorId: 'agent-1' });
      const approverCtx = h.kernel.createContext({ tenantId: 't1', actorId: 'human-approver' });
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const artifacts = h.kernel.requirePort<ArtifactsPort>(ARTIFACTS_PORT);
      const tools = h.kernel.requirePort<ToolsPort>(TOOLS_PORT);
      const grants = h.kernel.requirePort<GrantsPort>(GRANTS_PORT);
      const approvals = h.kernel.requirePort<ApprovalsPort>(APPROVALS_PORT);
      const review = h.kernel.requirePort<ReviewPort>(REVIEW_PORT);
      const revGate = h.kernel.requirePort<ReversibilityPort>(REVERSIBILITY_PORT);

      let runLadderInsideTask: ((runCtx: import('@neusym/sdk').RuntimeContext, runId: string) => Promise<void>) | undefined;
      tasks.registerExecutor(async (runCtx, task, run) => {
        if (task.prompt === 'Ship changes' && runLadderInsideTask) {
          await runLadderInsideTask(runCtx, run.id);
          return tasks.transitionTask(runCtx, task.id, 'halted', { haltCode: 'TEST_DONE', haltReason: 'done' });
        }
        const verdict = verdicts.get(task.id) ?? { verdict: 'approve', findings: [] };
        const done = await tasks.completeTask(runCtx, task.id, {
          output: JSON.stringify(verdict),
          structuredOutput: verdict,
        });
        assert.equal(done.completed, true);
        return done.task;
      });

      tools.registerTool({
        name: 'deploy.ship',
        description: 'Execute-effect ship tool',
        effect: 'execute',
        inputSchema: {
          type: 'object',
          required: ['paths'],
          additionalProperties: false,
          properties: {
            paths: { type: 'array' },
            changeLabels: { type: 'array' },
          },
        },
        async execute() {
          shipCalls++;
          return { untrusted: false, data: { shipped: true } };
        },
      });

      await grants.issueStandingSeal(agentCtx, {
        id: 'seal-ship',
        workKind: 'deploy',
        tools: ['deploy.ship'],
        effects: ['execute'],
      });

      await revGate.upsertPolicy(agentCtx, {
        name: 'ship-ladder',
        active: true,
        rules: [
          { id: 'api-cleanup', tier: 'cleanup', mutatedPathPrefixes: ['src/api/'] },
          { id: 'mig-no-undo', tier: 'no_undo', mutatedPathPrefixes: ['db/migrations/'] },
        ],
        labelTierMap: { cosmetic: 'one_click' },
        requireTrustedEvidenceTiers: ['one_click', 'cleanup', 'no_undo'],
        requiredTraceToolsForCleanup: ['verifier.check'],
      });

      // Create an active task + run so we can attach evidence and observations
      const workTask = await tasks.createTask(agentCtx, { prompt: 'Ship changes' });
      runLadderInsideTask = async (taskCtx, runId) => {
        // 1. Even one_click is blocked before Tier-01 trusted evidence exists
        const noEvidence = await tools.invoke(taskCtx, {
          toolName: 'deploy.ship',
          args: { paths: ['docs/guide.md'] },
        });
        assert.equal(noEvidence.status, 'denied');
        assert.equal(noEvidence.code, CODE_UNDO_TIER_EVIDENCE_REQUIRED);

        // Save trusted JSON evidence (passed: true) -> one_click ships automatically!
        await artifacts.saveArtifact(taskCtx, {
          key: 'verify-result',
          kind: 'evidence',
          trusted: true,
          content: JSON.stringify({ passed: true }),
          contentType: 'application/json',
          taskId: workTask.id,
          runId,
        });
        const oneClick = await tools.invoke(taskCtx, {
          toolName: 'deploy.ship',
          args: { paths: ['docs/guide.md'] },
        });
        assert.equal(oneClick.status, 'ok');
        assert.equal(shipCalls, 1);

        // 2. cleanup tier: first blocked by Tier-02 missing trace observation
        const cleanupNoTrace = await tools.invoke(taskCtx, {
          toolName: 'deploy.ship',
          args: { paths: ['src/api/users.ts'] },
        });
        assert.equal(cleanupNoTrace.status, 'denied');
        assert.equal(cleanupNoTrace.code, CODE_UNDO_TIER_TRACE_REQUIRED);

        // Record ok observation of verifier.check -> now blocked by Tier-03 missing independent review!
        await tasks.saveCheckpoint(taskCtx, runId, {
          step: 1,
          tainted: false,
          observations: [
            { id: 'obs-1', toolName: 'verifier.check', effect: 'draft', status: 'ok', untrusted: false, step: 0 },
          ],
        });
        const cleanupNoReview = await tools.invoke(taskCtx, {
          toolName: 'deploy.ship',
          args: { paths: ['src/api/users.ts'] },
        });
        assert.equal(cleanupNoReview.status, 'denied');
        assert.equal(cleanupNoReview.code, CODE_UNDO_TIER_REVIEW_REQUIRED);

        // Complete 2-reviewer unanimous independent review -> cleanup tier ships automatically!
        const req = await review.requestReview(taskCtx, {
          subjectKind: 'action',
          subjectId: 'deploy.ship',
          args: { paths: ['src/api/users.ts'] },
          reviewerCount: 2,
        });
        for (const rId of req.reviewerTaskIds) {
          verdicts.set(rId, { verdict: 'approve', findings: [] });
          await tasks.runTask(agentCtx, rId);
        }
        await h.kernel.drainEvents('t1');

        const cleanupOk = await tools.invoke(taskCtx, {
          toolName: 'deploy.ship',
          args: { paths: ['src/api/users.ts'] },
        });
        assert.equal(cleanupOk.status, 'ok');
        assert.equal(shipCalls, 2);

        // 3. no_undo tier (even with model label 'cosmetic' attempting downgrade!) -> parks on wakeable approval
        const noUndoParked = await tools.invoke(taskCtx, {
          toolName: 'deploy.ship',
          args: { paths: ['db/migrations/002.sql'], changeLabels: ['cosmetic'] },
        });
        assert.equal(noUndoParked.status, 'require_approval');
        assert.equal(noUndoParked.code, CODE_UNDO_TIER_NO_UNDO);
        assert.equal(noUndoParked.wait?.kind, 'approval');
        assert.ok(noUndoParked.wait?.ref);

        // Human approves -> re-invoke succeeds and consumes single-use approval!
        await approvals.decideApproval(approverCtx, noUndoParked.wait!.ref, { decision: 'approved' });
        const noUndoOk = await tools.invoke(taskCtx, {
          toolName: 'deploy.ship',
          args: { paths: ['db/migrations/002.sql'], changeLabels: ['cosmetic'] },
        });
        assert.equal(noUndoOk.status, 'ok');
        assert.equal(shipCalls, 3);
      };
      await tasks.runTask(agentCtx, workTask.id);
      assert.equal(shipCalls, 3);
    } finally {
      await h.stop();
    }
  });
});
