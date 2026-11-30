import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  APPROVALS_PORT,
  CODE_APPROVER_ROLE_FORBIDDEN,
  CODE_DUPLICATE_APPROVER,
  type ApprovalsPort,
} from '@neusym/contract-approvals';
import { ARTIFACTS_PORT, type ArtifactsPort } from '@neusym/contract-artifacts';
import { GOALS_PORT, type GoalsPort } from '@neusym/contract-goals';
import { NOTIFIER_PORT, type NotifierEngine } from '@neusym/contract-notifier';
import {
  CODE_REVIEW_DIVERSITY_UNSATISFIED,
  REVIEW_PORT,
  type ReviewPort,
  type ReviewVerdictOutput,
} from '@neusym/contract-review';
import { SCOPES_PORT, type ScopesPort } from '@neusym/contract-scopes';
import { TASKS_PORT, type TasksPort } from '@neusym/contract-tasks';
import { TIMERS_PORT, type TimersPort } from '@neusym/contract-timers';
import memoryBlobsEngine from '@neusym/engine-blobs-memory';
import inprocBusEngine from '@neusym/engine-bus-inproc';
import scriptedModelEngine from '@neusym/engine-model-scripted';
import cliNotifierEngine from '@neusym/engine-notifier-cli';
import memoryQueueEngine from '@neusym/engine-queue-memory';
import memoryStoreEngine from '@neusym/engine-store-memory';
import memoryTelemetryEngine from '@neusym/engine-telemetry-memory';
import envVaultEngine from '@neusym/engine-vault-env';
import actionGateKit from '@neusym/kit-action-gate';
import approvalsKit from '@neusym/kit-approvals';
import artifactsKit from '@neusym/kit-artifacts';
import auditLedgerKit from '@neusym/kit-audit-ledger';
import budgetKit from '@neusym/kit-budget';
import completionGateKit from '@neusym/kit-completion-gate';
import delegationKit from '@neusym/kit-delegation';
import goalsKit from '@neusym/kit-goals';
import independentReviewKit from '@neusym/kit-independent-review';
import injectionGuardKit from '@neusym/kit-injection-guard';
import observabilityKit from '@neusym/kit-observability';
import operationJournalKit from '@neusym/kit-operation-journal';
import schedulerKit from '@neusym/kit-scheduler';
import secretsKit from '@neusym/kit-secrets';
import tasksKit from '@neusym/kit-tasks';
import tenancyKit from '@neusym/kit-tenancy';
import toolGatewayKit from '@neusym/kit-tool-gateway';
import validatorsKit from '@neusym/kit-validators';
import type { EngineDefinition } from '@neusym/sdk';
import { createBaseplateHarness } from '@neusym/testkit';

describe('WP 3.2: Quorum, Model Diversity, Review Timeout & Multi-Sig Approval Chains', () => {
  it('enforces reviewer agentDef diversity, settles 2-of-3 majority quorum, escalates review timeouts, and enforces 2-of-2 role-checked multi-sig approvals with SLA escalation', async () => {
    const h = await createBaseplateHarness({
      level: 'commit',
      kits: [
        tenancyKit,
        secretsKit,
        injectionGuardKit,
        budgetKit,
        toolGatewayKit,
        goalsKit,
        artifactsKit,
        validatorsKit,
        completionGateKit,
        actionGateKit,
        operationJournalKit,
        auditLedgerKit,
        approvalsKit,
        schedulerKit,
        delegationKit,
        independentReviewKit,
        tasksKit,
        observabilityKit,
      ],
      engineDefinitions: new Map<string, EngineDefinition>([
        ['store', memoryStoreEngine],
        ['bus', inprocBusEngine],
        ['blobs', memoryBlobsEngine],
        ['notifier', cliNotifierEngine],
        ['queue', memoryQueueEngine],
        ['vault', envVaultEngine],
        ['model', scriptedModelEngine],
        ['telemetry', memoryTelemetryEngine],
      ]),
      levelRules: [],
      grants: { systemStore: ['tenancy'], contextIssuer: ['scheduler'] },
      kitConfigs: {
        'completion-gate': {
          requireEvidenceArtifacts: false,
        },
        approvals: {
          approverRolesByActor: {
            'fin-lead-1': ['finance-approver'],
            'fin-lead-2': ['finance-approver'],
            'vp-eng': ['vp-escalation'],
          },
        },
      },
      runtimeOverrides: {
        vault: { env: {} },
        model: {
          turns: [
            {
              kind: 'complete',
              output: JSON.stringify({ verdict: 'approve', findings: [] }),
              structuredOutput: { verdict: 'approve', findings: [] },
            },
            {
              kind: 'complete',
              output: JSON.stringify({
                verdict: 'reject',
                findings: [{ severity: 'low', summary: 'Minor formatting nit' }],
              }),
              structuredOutput: {
                verdict: 'reject',
                findings: [{ severity: 'low', summary: 'Minor formatting nit' }],
              },
            },
            {
              kind: 'complete',
              output: JSON.stringify({ verdict: 'approve', findings: [] }),
              structuredOutput: { verdict: 'approve', findings: [] },
            },
          ],
        },
      },
    });

    try {
      const requesterCtx = h.kernel.createContext({ tenantId: 't-gov', actorId: 'agent-requester' });
      const fin1Ctx = h.kernel.createContext({ tenantId: 't-gov', actorId: 'fin-lead-1' });
      const fin2Ctx = h.kernel.createContext({ tenantId: 't-gov', actorId: 'fin-lead-2' });
      const internCtx = h.kernel.createContext({ tenantId: 't-gov', actorId: 'intern-1' });
      const vpCtx = h.kernel.createContext({ tenantId: 't-gov', actorId: 'vp-eng' });

      const review = h.kernel.requirePort<ReviewPort>(REVIEW_PORT);
      const approvals = h.kernel.requirePort<ApprovalsPort>(APPROVALS_PORT);
      const artifacts = h.kernel.requirePort<ArtifactsPort>(ARTIFACTS_PORT);
      const goals = h.kernel.requirePort<GoalsPort>(GOALS_PORT);
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const timers = h.kernel.requirePort<TimersPort>(TIMERS_PORT);
      const notifier = h.kernel.requirePort<NotifierEngine>(NOTIFIER_PORT);
      const scopes = h.kernel.requirePort<ScopesPort>(SCOPES_PORT);
      void scopes;

      const goal = await goals.createGoal(requesterCtx, {
        title: 'Treasury governance rollout',
        requireEvidence: false,
      });
      const savedArt = await artifacts.saveArtifact(requesterCtx, {
        key: 'wire-batch-42',
        kind: 'draft',
        contentType: 'application/json',
        content: JSON.stringify({ batch: 42, totalUsd: 80_000 }),
        goalId: goal.id,
      });
      const art = savedArt.artifact;

      // --- Part 1: Independent Review Diversity, Majority Quorum & Timeout ---
      // 1a. Fail-closed when `requireDistinctAgentDefs: true` and distinct defs < reviewerCount!
      await assert.rejects(
        review.requestReview(requesterCtx, {
          subjectKind: 'artifact',
          subjectId: art.id,
          artifactIds: [art.id],
          reviewerCount: 3,
          requireDistinctAgentDefs: true,
          reviewerAgentDefIds: ['rev-claude', 'rev-claude'],
        }),
        (err: unknown) => (err as { code?: unknown }).code === CODE_REVIEW_DIVERSITY_UNSATISFIED
      );

      // 1b. 2-of-3 Majority Quorum with 3 distinct reviewer agentDefs settles as `approved`!
      const majReq = await review.requestReview(requesterCtx, {
        subjectKind: 'artifact',
        subjectId: art.id,
        artifactIds: [art.id],
        reviewerCount: 3,
        quorumMode: 'majority',
        requireDistinctAgentDefs: true,
        reviewerAgentDefIds: ['rev-alpha', 'rev-beta', 'rev-gamma'],
      });
      assert.equal(majReq.reviewerTaskIds.length, 3);
      assert.deepEqual(majReq.reviewerAgentDefIds, ['rev-alpha', 'rev-beta', 'rev-gamma']);

      const verdicts = new Map<string, ReviewVerdictOutput>();
      tasks.registerExecutor(async (runCtx, task) => {
        const verdict = verdicts.get(task.id) ?? { verdict: 'approve', findings: [] };
        const done = await tasks.completeTask(runCtx, task.id, {
          output: JSON.stringify(verdict),
          structuredOutput: verdict,
        });
        assert.equal(done.completed, true, `Reviewer task should complete: ${done.reason}`);
        return done.task;
      });

      const submitVerdict = async (reviewerTaskId: string, verdict: ReviewVerdictOutput) => {
        verdicts.set(reviewerTaskId, verdict);
        await tasks.runTask(requesterCtx, reviewerTaskId);
      };

      await submitVerdict(majReq.reviewerTaskIds[0]!, { verdict: 'approve', findings: [] });
      await submitVerdict(majReq.reviewerTaskIds[1]!, {
        verdict: 'reject',
        findings: [{ severity: 'low', summary: 'Minor formatting nit' }],
      });
      await submitVerdict(majReq.reviewerTaskIds[2]!, { verdict: 'approve', findings: [] });
      await h.kernel.drainEvents('t-gov');

      const settledMaj = await review.getReview(requesterCtx, majReq.id);
      assert.equal(settledMaj?.status, 'approved', '2-of-3 approve verdicts must settle majority quorum as approved');

      // 1c. Review Timeout -> `timed_out` + notifier escalation + human resolution
      const parentTask = await tasks.createTask(requesterCtx, { prompt: 'Parent awaiting review', goalId: goal.id });
      const timeoutReq = await review.requestReview(requesterCtx, {
        subjectKind: 'artifact',
        subjectId: art.id,
        artifactIds: [art.id],
        parentTaskId: parentTask.id,
        arbiterId: 'vp-eng',
        reviewerCount: 2,
        reviewTimeoutMs: 5_000,
      });
      assert.equal(timeoutReq.status, 'pending');

      h.clock.advance(6_000);
      await timers.fireDue();
      await h.kernel.drainEvents('t-gov');
      await h.kernel.drainEvents('t-gov');

      const timedOut = await review.getReview(requesterCtx, timeoutReq.id);
      assert.equal(timedOut?.status, 'timed_out');
      assert.ok(timedOut?.disputeId, 'timed-out review raises dispute on delegation@1');
      const revNotices = await notifier.listNotices({ tenantId: 't-gov', kind: 'escalation' });
      assert.ok(revNotices.some((n) => n.ref === timeoutReq.id));

      // Arbiter can still resolve timed_out review!
      const resolvedTimeout = await review.resolveDisagreement(vpCtx, timeoutReq.id, {
        decision: 'approved',
        note: 'Approved after manual timeout review.',
      });
      assert.equal(resolvedTimeout.status, 'approved');

      // --- Part 2: Multi-Sig (2-of-2) + Role Check + Progressive SLA Escalation ---
      const wireApproval = await approvals.requestApproval(requesterCtx, {
        toolName: 'treasury.send_wire',
        args: { batch: 42, totalUsd: 80_000 },
        goalId: goal.id,
        goalRevision: goal.revision,
        requiredApprovers: 2,
        allowedApproverRoles: ['finance-approver'],
        escalationSteps: [{ afterMs: 10_000, escalateToRoles: ['vp-escalation'], notifyChannel: 'pagerduty' }],
      });
      assert.equal(wireApproval.status, 'pending');

      // Unauthorized role (`intern-1`) is refused with APPROVER_ROLE_FORBIDDEN!
      await assert.rejects(
        approvals.decideApproval(internCtx, wireApproval.id, { decision: 'approved' }),
        (err: unknown) => (err as { code?: unknown }).code === CODE_APPROVER_ROLE_FORBIDDEN
      );

      // First authorized approver (`fin-lead-1`) signs -> stays `pending` (1/2 signatures, no grant yet!)
      const afterSig1 = await approvals.decideApproval(fin1Ctx, wireApproval.id, {
        decision: 'approved',
        reason: 'Invoice PO verified.',
      });
      assert.equal(afterSig1.status, 'pending');
      assert.equal(afterSig1.approverDecisions?.length, 1);
      assert.equal(afterSig1.grantId, undefined);

      // Duplicate signature by same approver (`fin-lead-1`) is refused!
      await assert.rejects(
        approvals.decideApproval(fin1Ctx, wireApproval.id, { decision: 'approved' }),
        (err: unknown) => (err as { code?: unknown }).code === CODE_DUPLICATE_APPROVER
      );

      // Before SLA escalation, `vp-eng` (`vp-escalation` role) is NOT yet in `allowedApproverRoles`!
      await assert.rejects(
        approvals.decideApproval(vpCtx, wireApproval.id, { decision: 'approved' }),
        (err: unknown) => (err as { code?: unknown }).code === CODE_APPROVER_ROLE_FORBIDDEN
      );

      // Advance 12s -> SLA escalation timer fires -> notifies escalation & widens allowed roles to `vp-escalation`!
      h.clock.advance(12_000);
      await timers.fireDue();
      await h.kernel.drainEvents('t-gov');

      const escNotices = await notifier.listNotices({ tenantId: 't-gov', kind: 'escalation' });
      assert.ok(escNotices.some((n) => n.ref === wireApproval.id));

      // Now `vp-eng` (or `fin-lead-2`) provides the 2nd distinct signature -> completes `approved` and issues single-use grant!
      const afterSig2 = await approvals.decideApproval(vpCtx, wireApproval.id, {
        decision: 'approved',
        reason: 'Escalated second signature approved.',
      });
      assert.equal(afterSig2.status, 'approved');
      assert.equal(afterSig2.approverDecisions?.length, 2);
      assert.ok(afterSig2.grantId);
      void fin2Ctx;
    } finally {
      await h.stop();
    }
  });
});
