import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { APPROVALS_PORT, type ApprovalsPort } from '@neusym/contract-approvals';
import { ARTIFACTS_PORT, type ArtifactRecord, type ArtifactsPort } from '@neusym/contract-artifacts';
import { AUDIT_PORT, type AuditPort } from '@neusym/contract-audit';
import { BLACKBOARD_PORT, type BlackboardPort, type PathLease } from '@neusym/contract-blackboard';
import { DELEGATION_PORT, type DelegationPort, type DelegationRecord } from '@neusym/contract-delegation';
import { DIAGNOSTICS_PORT, type DiagnosticsPort } from '@neusym/contract-diagnostics';
import { OPERATIONS_PORT, type OperationsPort } from '@neusym/contract-operations';
import { PROPOSALS_PORT, type ProposalRecord, type ProposalsPort } from '@neusym/contract-proposals';
import { RELEASES_PORT, type ReleaseRecord, type ReleasesPort } from '@neusym/contract-releases';
import {
  EVENT_TASK_CHANGED,
  TASKS_EVENTS,
  TASKS_PORT,
  type RunRecord,
  type TaskRecord,
  type TasksPort,
} from '@neusym/contract-tasks';
import { TELEMETRY_PORT, type TelemetryDriver } from '@neusym/contract-telemetry';
import {
  WORKSPACE_UI_PORT,
  buildWorkspaceUiContractCases,
  type WorkspaceUiPort,
} from '@neusym/contract-workspace-ui';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import memoryStoreDriver from '@neusym/driver-store-memory';
import memoryTelemetryDriver from '@neusym/driver-telemetry-memory';
import type { DriverDefinition } from '@neusym/sdk';
import { bootKitInIsolation, FakeClock } from '@neusym/testkit';
import workspaceUiKit from '../src/index.js';

const drivers = (): Map<string, DriverDefinition> =>
  new Map<string, DriverDefinition>([
    ['store', memoryStoreDriver],
    ['bus', inprocBusDriver],
    ['telemetry', memoryTelemetryDriver],
  ]);

function stubTasks(records: { tasks: TaskRecord[]; runs: RunRecord[] }): TasksPort {
  return {
    async checkCreateTask() {},
    async createTask() {
      throw new Error('read-only');
    },
    async getTask(ctx, taskId) {
      return records.tasks.find((t) => t.id === taskId && t.tenantId === ctx.tenantId);
    },
    async getRun(ctx, runId) {
      return records.runs.find((r) => r.id === runId && r.tenantId === ctx.tenantId);
    },
    async getLatestRunForTask(ctx, taskId) {
      return records.runs.find((r) => r.taskId === taskId && r.tenantId === ctx.tenantId);
    },
    async saveCheckpoint() {
      throw new Error('read-only');
    },
    async transitionTask() {
      throw new Error('read-only');
    },
    async completeTask() {
      throw new Error('read-only');
    },
    registerExecutor() {},
    async runTask() {
      throw new Error('read-only');
    },
  };
}

describe('@neusym/kit-workspace-ui (standalone isolation)', () => {
  for (const tc of buildWorkspaceUiContractCases(async () => {
    const h = await bootKitInIsolation(workspaceUiKit, {
      level: 'review',
      driverDefinitions: drivers(),
      stubPorts: { [TASKS_PORT]: stubTasks({ tasks: [], runs: [] }) },
      extraContracts: { events: [...TASKS_EVENTS] },
    });
    const ctx = h.kernel.createContext({ tenantId: 'tenant-a' });
    const workspaceUi = h.kernel.requirePort<WorkspaceUiPort>(WORKSPACE_UI_PORT);
    return { workspaceUi, ctx, cleanup: () => h.stop() };
  })) {
    it(tc.name, async () => {
      await tc.run();
    });
  }

  it('tracks bounded task activity per tenant, joins spans on getRunView, and degrades gracefully without optional ports', async () => {
    const taskA: TaskRecord = {
      id: 't-1',
      tenantId: 'tenant-a',
      status: 'waiting',
      prompt: 'Inspect status & <script>',
      contextItems: [],
      activeRunId: 'run-1',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:01:00.000Z',
    };
    const runA: RunRecord = {
      id: 'run-1',
      taskId: 't-1',
      tenantId: 'tenant-a',
      status: 'running',
      checkpoint: { step: 1, tainted: false, observations: [] },
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:01:00.000Z',
    };
    const taskB: TaskRecord = {
      ...taskA,
      id: 't-b',
      tenantId: 'tenant-b',
      status: 'queued',
    };

    const h = await bootKitInIsolation(workspaceUiKit, {
      level: 'review',
      driverDefinitions: drivers(),
      kitConfig: { maxActivityPerTask: 2 },
      stubPorts: { [TASKS_PORT]: stubTasks({ tasks: [taskA, taskB], runs: [runA] }) },
      extraContracts: { events: [...TASKS_EVENTS] },
    });
    try {
      const ctxA = h.kernel.createContext({ tenantId: 'tenant-a' });
      const ctxB = h.kernel.createContext({ tenantId: 'tenant-b' });
      const ui = h.kernel.requirePort<WorkspaceUiPort>(WORKSPACE_UI_PORT);
      const telemetry = h.kernel.requirePort<TelemetryDriver>(TELEMETRY_PORT);

      await h.store.commit({
        tenantId: 'tenant-a',
        events: [
          { type: EVENT_TASK_CHANGED, source: 'tasks', traceId: ctxA.traceId, payload: { taskId: 't-1', status: 'queued' } },
          { type: EVENT_TASK_CHANGED, source: 'tasks', traceId: ctxA.traceId, payload: { taskId: 't-1', status: 'running', runId: 'run-1' } },
          { type: EVENT_TASK_CHANGED, source: 'tasks', traceId: ctxA.traceId, payload: { taskId: 't-1', status: 'waiting', runId: 'run-1' } },
        ],
      });
      await h.store.commit({
        tenantId: 'tenant-b',
        events: [
          { type: EVENT_TASK_CHANGED, source: 'tasks', traceId: ctxB.traceId, payload: { taskId: 't-b', status: 'queued' } },
        ],
      });
      await h.kernel.drainEvents('tenant-a');
      await h.kernel.drainEvents('tenant-b');

      telemetry.recordSpan({
        spanId: 'sp-1',
        traceId: ctxA.traceId,
        tenantId: 'tenant-a',
        taskId: 't-1',
        runId: 'run-1',
        kitId: 'tasks',
        name: 'task.run',
        status: 'ok',
        startedAt: '2026-01-01T00:00:00.000Z',
        endedAt: '2026-01-01T00:00:00.012Z',
        durationMs: 12,
      });

      const snapA = await ui.getWorkspaceSnapshot(ctxA);
      assert.equal(snapA.counts.tasks, 1);
      assert.equal(snapA.counts.waitingTasks, 1);
      assert.equal(snapA.recentActivity.length, 2); // capped at maxActivityPerTask: 2

      const runView = await ui.getRunView(ctxA, 'run-1');
      assert.equal(runView?.task?.id, 't-1');
      assert.equal(runView?.spansAvailable, true);
      assert.equal(runView?.spans.length, 1);
      assert.equal(runView?.activity.length, 2);

      // Tenant B never sees Tenant A's run or activity
      assert.equal(await ui.getRunView(ctxB, 'run-1'), undefined);
      const snapB = await ui.getWorkspaceSnapshot(ctxB);
      assert.equal(snapB.tasks[0]?.id, 't-b');

      const html = await ui.renderSnapshotHtml(ctxA, snapA);
      assert.ok(html.includes('&lt;script&gt;'));
      assert.equal(html.includes('<script>'), false);
    } finally {
      await h.stop();
    }
  });

  it('surfaces proposals, releases, and audit-ledger status with escaped action links when optional ports are loaded', async () => {
    const proposal: ProposalRecord = {
      id: 'prop-1',
      agentDefName: 'assistant<img src=x>',
      baseAgentDefId: 'assistant@v1',
      baseVersion: 1,
      state: 'evaluated',
      trigger: 'on_demand',
      tainted: false,
      sources: [],
      heldOutSuite: 'held-gate',
      releaseId: 'rel-2',
      verdict: {
        evalRunId: 'ev-1',
        suite: 'held-gate',
        heldOut: true,
        passed: true,
        reasons: [],
        costWarnings: [],
        passRate: 1,
        passAllRate: 1,
        regressed: 0,
        fixed: 1,
        costRegressed: false,
        evaluatedAt: '2026-01-01T00:05:00.000Z',
      },
      createdAt: '2026-01-01T00:01:00.000Z',
      updatedAt: '2026-01-01T00:05:00.000Z',
    };
    const release: ReleaseRecord = {
      id: 'rel-2',
      name: 'assistant',
      version: 2,
      agentDefId: 'assistant@v2',
      state: 'candidate',
      minCompatibleVersion: 1,
      createdAt: '2026-01-01T00:02:00.000Z',
      updatedAt: '2026-01-01T00:05:00.000Z',
    };

    const proposalsStub: ProposalsPort = {
      async draftProposal() {
        throw new Error('read-only');
      },
      async getProposal() {
        return proposal;
      },
      async listProposals() {
        return [proposal];
      },
      async rejectProposal() {
        throw new Error('read-only');
      },
    };
    const releasesStub: ReleasesPort = {
      async createCandidate() {
        throw new Error('read-only');
      },
      async evaluateRelease() {
        throw new Error('read-only');
      },
      async promote() {
        throw new Error('read-only');
      },
      async rollback() {
        throw new Error('read-only');
      },
      async revokeRelease() {
        throw new Error('read-only');
      },
      async getRelease() {
        return release;
      },
      async getActiveRelease() {
        return undefined;
      },
      async listReleases() {
        return [release];
      },
    };
    let chainValid = true;
    let verifyChainCalls = 0;
    const auditStub: AuditPort = {
      async listEntries() {
        return [];
      },
      async getEntry() {
        return undefined;
      },
      async verifyChain() {
        verifyChainCalls++;
        return chainValid
          ? { valid: true, count: 4 }
          : { valid: false, count: 4, brokenAtSeq: 3, reason: 'hash mismatch <bad>' };
      },
      async getAnchor(ctx) {
        if (!chainValid) throw new Error('must not call getAnchor on invalid chain');
        return { tenantId: ctx.tenantId, seq: 4, hash: 'a'.repeat(64) };
      },
    };
    let listApprovalsCalls = 0;
    let listOperationsCalls = 0;
    const approvalsStub: Partial<ApprovalsPort> = {
      async listApprovals() {
        listApprovalsCalls++;
        return [];
      },
    };
    const operationsStub: Partial<OperationsPort> = {
      async listOperations() {
        listOperationsCalls++;
        return [];
      },
    };

    const h = await bootKitInIsolation(workspaceUiKit, {
      level: 'review',
      driverDefinitions: drivers(),
      stubPorts: {
        [TASKS_PORT]: stubTasks({ tasks: [], runs: [] }),
        [PROPOSALS_PORT]: proposalsStub,
        [RELEASES_PORT]: releasesStub,
        [AUDIT_PORT]: auditStub,
        [APPROVALS_PORT]: approvalsStub,
        [OPERATIONS_PORT]: operationsStub,
      },
      extraContracts: { events: [...TASKS_EVENTS] },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a' });
      const ui = h.kernel.requirePort<WorkspaceUiPort>(WORKSPACE_UI_PORT);

      // Default snapshot uses O(1) getAnchor() (never re-hashes audit chain) and queries approvals/operations once.
      const fastSnap = await ui.getWorkspaceSnapshot(ctx);
      assert.equal(verifyChainCalls, 0);
      assert.equal(listApprovalsCalls, 1);
      assert.equal(listOperationsCalls, 2); // 1x UNKNOWN + 1x PREPARED (never queried a second time)
      assert.equal(fastSnap.counts.auditEntries, 4);
      assert.equal(fastSnap.audit?.verified, false);
      assert.equal(fastSnap.audit?.chainValid, undefined);
      assert.equal(fastSnap.audit?.latestAnchor?.seq, 4);

      const fastHtml = await ui.renderSnapshotHtml(ctx, fastSnap);
      assert.ok(fastHtml.includes('UNVERIFIED'));

      // Explicit verifyAudit: true runs full chain verification.
      const snap = await ui.getWorkspaceSnapshot(ctx, { verifyAudit: true });
      assert.equal(verifyChainCalls, 1);
      assert.equal(snap.counts.openProposals, 1);
      assert.equal(snap.counts.releases, 1);
      assert.equal(snap.counts.auditEntries, 4);
      assert.equal(snap.proposals[0]?.id, 'prop-1');
      assert.equal(snap.releases[0]?.id, 'rel-2');
      assert.equal(snap.audit?.verified, true);
      assert.equal(snap.audit?.chainValid, true);
      assert.equal(snap.audit?.auditChainVerified, true);
      assert.equal(snap.audit?.latestAnchor?.seq, 4);

      const html = await ui.renderSnapshotHtml(ctx, snap);
      assert.ok(html.includes('data-section="proposals"'));
      assert.ok(html.includes('data-section="releases"'));
      assert.ok(html.includes('data-section="audit"'));
      assert.ok(html.includes('POST /proposals/prop-1/reject'));
      assert.ok(html.includes('POST /releases/rel-2/promote'));
      assert.ok(html.includes('/audit/verify'));
      assert.ok(html.includes('assistant&lt;img src=x&gt;'));
      assert.equal(html.includes('<img src=x>'), false);

      // Broken audit chain surfaces cleanly without throwing from getAnchor
      chainValid = false;
      const brokenSnap = await ui.getWorkspaceSnapshot(ctx, { verifyAudit: true });
      assert.equal(brokenSnap.audit?.verified, true);
      assert.equal(brokenSnap.audit?.chainValid, false);
      assert.equal(brokenSnap.audit?.auditChainVerified, false);
      assert.equal(brokenSnap.audit?.brokenAtSeq, 3);
      const brokenHtml = await ui.renderSnapshotHtml(ctx, brokenSnap);
      assert.ok(brokenHtml.includes('BROKEN'));
      assert.ok(brokenHtml.includes('hash mismatch &lt;bad&gt;'));
    } finally {
      await h.stop();
    }
  });

  it('bounds task hydration to limit + waiting tasks, prunes old activity, and flags spansAvailable: false on write-only telemetry', async () => {
    const tasksList: TaskRecord[] = [];
    for (let i = 1; i <= 10; i++) {
      tasksList.push({
        id: `task-${i}`,
        tenantId: 'tenant-a',
        status: i === 1 ? 'waiting' : 'completed',
        prompt: `Task ${i}`,
        contextItems: [],
        activeRunId: `run-${i}`,
        createdAt: `2026-01-${String(i).padStart(2, '0')}T00:00:00.000Z`,
        updatedAt: `2026-01-${String(i).padStart(2, '0')}T00:01:00.000Z`,
      });
    }
    const runsList: RunRecord[] = [
      {
        id: 'run-10',
        taskId: 'task-10',
        tenantId: 'tenant-a',
        status: 'completed',
        checkpoint: { step: 1, tainted: false, observations: [] },
        createdAt: '2026-01-10T00:00:00.000Z',
        updatedAt: '2026-01-10T00:01:00.000Z',
      },
    ];
    const hydratedIds: string[] = [];
    const baseStub = stubTasks({ tasks: tasksList, runs: runsList });
    const countingTasks: TasksPort = {
      ...baseStub,
      async getTask(ctx, id) {
        hydratedIds.push(id);
        return baseStub.getTask(ctx, id);
      },
    };

    // Export-only telemetry driver (omits readSpans, matching telemetry-otel-genai under self-host).
    const writeOnlyTelemetry: DriverDefinition = {
      manifest: {
        ...memoryTelemetryDriver.manifest,
        id: 'telemetry-write-only',
        capabilities: ['traces', 'cost'],
      },
      contract: memoryTelemetryDriver.contract,
      create() {
        return {
          recordSpan() {},
          recordEvent() {},
          recordCost() {},
        };
      },
    };

    const clock = new FakeClock(Date.parse('2026-01-01T00:00:00.000Z'));

    const h = await bootKitInIsolation(workspaceUiKit, {
      level: 'review',
      clock,
      driverDefinitions: new Map<string, DriverDefinition>([
        ['store', memoryStoreDriver],
        ['bus', inprocBusDriver],
        ['telemetry', writeOnlyTelemetry],
      ]),
      stubPorts: { [TASKS_PORT]: countingTasks },
      extraContracts: { events: [...TASKS_EVENTS] },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a' });
      const ui = h.kernel.requirePort<WorkspaceUiPort>(WORKSPACE_UI_PORT);

      for (let i = 1; i <= 10; i++) {
        clock.set(Date.parse(`2026-01-${String(i).padStart(2, '0')}T00:00:00.000Z`));
        await h.store.commit({
          tenantId: 'tenant-a',
          events: [
            {
              type: EVENT_TASK_CHANGED,
              source: 'tasks',
              traceId: ctx.traceId,
              payload: { taskId: `task-${i}`, status: i === 1 ? 'waiting' : 'completed', runId: `run-${i}` },
            },
          ],
        });
      }
      await h.kernel.drainEvents('tenant-a');

      // Request limit: 2 -> hydrates only the 2 most-recent completed tasks + the 1 waiting task (3 total, NOT all 10!).
      const snap = await ui.getWorkspaceSnapshot(ctx, { limit: 2 });
      assert.equal(hydratedIds.length, 3);
      assert.equal(snap.tasks.length, 2);
      assert.equal(snap.waiting.waitingTasks.length, 1);
      assert.equal(snap.waiting.waitingTasks[0]?.id, 'task-1');

      // getRunView surfaces spansAvailable: false when telemetry driver is write-only.
      const runView = await ui.getRunView(ctx, 'run-10');
      assert.ok(runView);
      assert.equal(runView.spansAvailable, false);
      assert.deepEqual(runView.spans, []);

      // pruneActivity removes activity older than 2026-01-06 (tasks 1..5 -> 5 removed, 5 kept).
      const pruned = await ui.pruneActivity!(ctx, { beforeIso: '2026-01-06T00:00:00.000Z' });
      assert.deepEqual(pruned, { removed: 5, kept: 5 });
    } finally {
      await h.stop();
    }
  });

  it('uses O(1) audit.getHead by default and verifies the chain only once when verifyAudit is true', async () => {
    let headCalls = 0;
    let anchorCalls = 0;
    let verifyCalls = 0;
    const stubAudit: AuditPort = {
      async listEntries() {
        return [];
      },
      async getEntry() {
        return undefined;
      },
      async verifyChain() {
        verifyCalls++;
        return { valid: true, count: 42 };
      },
      async getAnchor() {
        anchorCalls++;
        throw new Error('getAnchor must not be called when getHead is provided');
      },
      async getHead(ctx) {
        headCalls++;
        return { tenantId: ctx.tenantId, seq: 42, hash: 'h42' };
      },
    };
    const h = await bootKitInIsolation(workspaceUiKit, {
      level: 'review',
      driverDefinitions: drivers(),
      stubPorts: {
        [TASKS_PORT]: stubTasks({ tasks: [], runs: [] }),
        [AUDIT_PORT]: stubAudit,
      },
      extraContracts: { events: [...TASKS_EVENTS] },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a' });
      const ui = h.kernel.requirePort<WorkspaceUiPort>(WORKSPACE_UI_PORT);

      const fastSnap = await ui.getWorkspaceSnapshot(ctx);
      assert.equal(fastSnap.audit?.verified, false);
      assert.equal(fastSnap.audit?.entryCount, 42);
      assert.equal(fastSnap.audit?.latestAnchor?.hash, 'h42');
      assert.deepEqual([headCalls, verifyCalls, anchorCalls], [1, 0, 0]);

      const verifiedSnap = await ui.getWorkspaceSnapshot(ctx, { verifyAudit: true });
      assert.equal(verifiedSnap.audit?.verified, true);
      assert.equal(verifiedSnap.audit?.chainValid, true);
      assert.equal(verifiedSnap.audit?.latestAnchor?.seq, 42);
      assert.deepEqual([headCalls, verifyCalls, anchorCalls], [2, 1, 0]);
    } finally {
      await h.stop();
    }
  });

  it('builds a bounded BFS delegation tree via getTaskTree without leaking executorState or child outputs', async () => {
    const root: TaskRecord = {
      id: 't-root',
      tenantId: 'tenant-a',
      status: 'running',
      prompt: 'Root prompt',
      contextItems: [],
      workerRole: 'lead',
      agentDefId: 'lead@v1',
      actorId: 'actor-1',
      activeRunId: 'run-root',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:01.000Z',
    };
    const child1: TaskRecord = {
      ...root,
      id: 't-c1',
      status: 'completed',
      workerRole: 'coder',
      activeRunId: 'run-c1',
    };
    const child2: TaskRecord = {
      ...root,
      id: 't-c2',
      status: 'queued',
      workerRole: 'tester',
      activeRunId: undefined,
    };
    const grandchild: TaskRecord = {
      ...root,
      id: 't-gc1',
      status: 'running',
      workerRole: 'coder',
      activeRunId: undefined,
    };

    const runRoot: RunRecord = {
      id: 'run-root',
      taskId: 't-root',
      tenantId: 'tenant-a',
      status: 'running',
      checkpoint: {
        step: 2,
        tainted: false,
        usage: { inputTokens: 120, outputTokens: 30, costUsd: 0.01, modelCalls: 2 },
        executorState: { secretConversation: 'NEVER_EXPOSE_THIS_CONVERSATION' },
      },
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:01.000Z',
    };

    let getLatestRunCalls = 0;
    const tasksPort: TasksPort = {
      ...stubTasks({ tasks: [root, child1, child2, grandchild], runs: [runRoot] }),
      async getLatestRunForTask() {
        getLatestRunCalls++;
        throw new Error('getTaskTree must never call getLatestRunForTask');
      },
    };

    const delegations: DelegationRecord[] = [
      {
        id: 'del-1',
        tenantId: 'tenant-a',
        parentTaskId: 't-root',
        childTaskId: 't-c1',
        scopeId: 't-root',
        assignee: 'coder',
        depth: 1,
        status: 'completed',
        output: 'NEVER_EXPOSE_CHILD_OUTPUT',
        structuredOutput: { secret: 'NEVER_EXPOSE_STRUCTURED' },
        createdAt: '2026-01-01T00:00:01.000Z',
        updatedAt: '2026-01-01T00:00:02.000Z',
      },
      {
        id: 'del-2',
        tenantId: 'tenant-a',
        parentTaskId: 't-root',
        childTaskId: 't-c2',
        scopeId: 't-root',
        assignee: 'tester',
        depth: 1,
        status: 'active',
        createdAt: '2026-01-01T00:00:01.000Z',
        updatedAt: '2026-01-01T00:00:01.000Z',
      },
      {
        id: 'del-3',
        tenantId: 'tenant-a',
        parentTaskId: 't-c1',
        childTaskId: 't-gc1',
        scopeId: 't-root',
        assignee: 'coder',
        depth: 2,
        status: 'active',
        createdAt: '2026-01-01T00:00:02.000Z',
        updatedAt: '2026-01-01T00:00:02.000Z',
      },
    ];

    const delegationStub: DelegationPort = {
      async spawn() {
        throw new Error('read-only');
      },
      async getDelegation() {
        return undefined;
      },
      async listForParent(_ctx, parentTaskId, opts) {
        const list = delegations.filter((d) => d.parentTaskId === parentTaskId);
        return opts?.limit !== undefined ? list.slice(0, opts.limit) : list;
      },
      async getByChildTask() {
        return undefined;
      },
      async raiseDispute() {
        throw new Error('read-only');
      },
      async getDispute() {
        return undefined;
      },
      async listDisputes() {
        return [];
      },
      async resolveDispute() {
        throw new Error('read-only');
      },
    };

    const artifactRec: ArtifactRecord = {
      id: 'art-1',
      key: 'evidence/test.json',
      version: 1,
      tenantId: 'tenant-a',
      kind: 'evidence',
      contentType: 'application/json',
      sha256: 'abc',
      sizeBytes: 42,
      taskId: 't-root',
      trusted: true,
      createdAt: '2026-01-01T00:00:01.000Z',
    };
    const artifactsStub: ArtifactsPort = {
      async saveArtifact() {
        throw new Error('read-only');
      },
      async getArtifact() {
        return undefined;
      },
      async getArtifactContent() {
        return undefined;
      },
      async getLatestByKey() {
        return undefined;
      },
      async listVersions() {
        return [];
      },
      async listArtifacts(_ctx, filter) {
        return filter?.taskId === 't-root' ? [artifactRec] : [];
      },
    };

    const leaseRec: PathLease = {
      id: 'lease-1',
      resourceScope: 'repo:main',
      holderRunId: 'run-root',
      holderTaskId: 't-root',
      paths: ['packages/auth'],
      acquiredAtMs: 1000,
      expiresAtMs: 999999,
      fencingToken: 1,
    };
    const blackboardStub: BlackboardPort = {
      async acquireLease() {
        throw new Error('read-only');
      },
      async renewLease() {
        throw new Error('read-only');
      },
      async releaseLease() {
        throw new Error('read-only');
      },
      async listLeases(_ctx, filter) {
        return filter.holderTaskId === 't-root' ? [leaseRec] : [];
      },
      async publishContract() {
        throw new Error('read-only');
      },
      async listContracts() {
        return [];
      },
      async invalidateContract() {
        return undefined;
      },
      async putNote() {
        throw new Error('read-only');
      },
      async listNotes() {
        return [];
      },
    };

    const diagnosticsStub: Partial<DiagnosticsPort> = {
      async listDefectDefinitions() {
        return [
          {
            id: 'hallucinated-citation',
            title: 'Hallucinated Citation',
            severity: 'high',
            createdAt: '2026-01-01T00:00:00.000Z',
          },
        ];
      },
      async listRunDefects(_ctx, filter) {
        return filter?.runId === 'run-root'
          ? [
              {
                id: 'rd-1',
                runId: 'run-root',
                taskId: 't-root',
                defectId: 'hallucinated-citation',
                source: 'verifier',
                createdAt: '2026-01-01T00:00:01.000Z',
              },
            ]
          : [];
      },
    };

    const h = await bootKitInIsolation(workspaceUiKit, {
      level: 'review',
      driverDefinitions: drivers(),
      stubPorts: {
        [TASKS_PORT]: tasksPort,
        [DELEGATION_PORT]: delegationStub,
        [ARTIFACTS_PORT]: artifactsStub,
        [BLACKBOARD_PORT]: blackboardStub,
        [DIAGNOSTICS_PORT]: diagnosticsStub,
      },
      extraContracts: { events: [...TASKS_EVENTS] },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a' });
      const ui = h.kernel.requirePort<WorkspaceUiPort>(WORKSPACE_UI_PORT);

      // Missing root -> undefined
      assert.equal(await ui.getTaskTree!(ctx, 'missing'), undefined);

      // Full detail BFS order + enrichment + redaction
      const fullTree = (await ui.getTaskTree!(ctx, 't-root', { detail: 'full' }))!;
      assert.equal(fullTree.rootTaskId, 't-root');
      assert.equal(fullTree.truncated, false);
      assert.deepEqual(
        fullTree.nodes.map((n) => [n.taskId, n.parentTaskId, n.depth]),
        [
          ['t-root', undefined, 0],
          ['t-c1', 't-root', 1],
          ['t-c2', 't-root', 1],
          ['t-gc1', 't-c1', 2],
        ]
      );
      assert.deepEqual(fullTree.nodes[0]?.usage, {
        inputTokens: 120,
        outputTokens: 30,
        costUsd: 0.01,
        modelCalls: 2,
      });
      assert.equal(fullTree.nodes[0]?.artifacts?.length, 1);
      assert.equal(fullTree.nodes[0]?.artifacts?.[0]?.trusted, true);
      assert.equal(fullTree.nodes[0]?.leases?.length, 1);
      assert.equal(fullTree.nodes[0]?.leases?.[0]?.id, 'lease-1');
      assert.deepEqual(fullTree.nodes[0]?.defects, [
        { defectId: 'hallucinated-citation', severity: 'high', source: 'verifier' },
      ]);

      const serialized = JSON.stringify(fullTree);
      assert.equal(serialized.includes('NEVER_EXPOSE'), false);
      assert.equal(serialized.includes('executorState'), false);
      assert.equal(getLatestRunCalls, 0);

      // Status-only detail omits usage, artifacts, leases, and defects
      const statusTree = (await ui.getTaskTree!(ctx, 't-root', { detail: 'status' }))!;
      assert.equal(statusTree.nodes[0]?.usage, undefined);
      assert.equal(statusTree.nodes[0]?.artifacts, undefined);
      assert.equal(statusTree.nodes[0]?.leases, undefined);
      assert.equal(statusTree.nodes[0]?.defects, undefined);

      // maxNodes truncation
      const limitedNodes = (await ui.getTaskTree!(ctx, 't-root', { maxNodes: 2 }))!;
      assert.equal(limitedNodes.nodes.length, 2);
      assert.equal(limitedNodes.truncated, true);

      // maxDepth truncation
      const limitedDepth = (await ui.getTaskTree!(ctx, 't-root', { maxDepth: 1 }))!;
      assert.deepEqual(
        limitedDepth.nodes.map((n) => n.taskId),
        ['t-root', 't-c1', 't-c2']
      );
      assert.equal(limitedDepth.truncated, true);
    } finally {
      await h.stop();
    }
  });

  it('lists a task that has waited long, however much newer waiting activity other tasks left', async () => {
    const parked: TaskRecord = {
      id: 'task-parked',
      tenantId: 'tenant-a',
      status: 'waiting',
      prompt: 'Parked on a delegation barrier',
      contextItems: [],
      waitingFor: { kind: 'delegation_barrier', ref: 'bar-1' },
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    const others: TaskRecord[] = Array.from({ length: 250 }, (_, i) => ({
      ...parked,
      id: `task-busy-${String(i).padStart(3, '0')}`,
      status: 'completed' as const,
      waitingFor: undefined,
      updatedAt: '2026-01-02T00:00:00.000Z',
    }));
    const all = [parked, ...others];
    const base = stubTasks({ tasks: all, runs: [] });
    const tasksPort: TasksPort = {
      ...base,
      async listTasks(ctx, filter) {
        const limit = Math.min(filter?.limit ?? 50, 200);
        return all
          .filter((t) => t.tenantId === ctx.tenantId && (filter?.status === undefined || t.status === filter.status))
          .filter((t) => filter?.afterId === undefined || t.id < filter.afterId)
          .sort((a, b) => (a.id < b.id ? 1 : -1))
          .slice(0, limit);
      },
    };
    const h = await bootKitInIsolation(workspaceUiKit, {
      level: 'review',
      driverDefinitions: drivers(),
      stubPorts: { [TASKS_PORT]: tasksPort },
      extraContracts: { events: [...TASKS_EVENTS] },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a' });
      const ui = h.kernel.requirePort<WorkspaceUiPort>(WORKSPACE_UI_PORT);
      // The parked task's 'waiting' row is the oldest; 250 busier tasks waited (and moved on) since.
      const events = [parked, ...others].map((t) => ({
        type: EVENT_TASK_CHANGED,
        source: 'tasks',
        traceId: ctx.traceId,
        payload: { taskId: t.id, status: 'waiting' },
      }));
      for (let i = 0; i < events.length; i += 50) {
        await h.store.commit({ tenantId: 'tenant-a', events: events.slice(i, i + 50) });
        await h.kernel.drainEvents('tenant-a');
      }

      const view = await ui.getWaitingView(ctx);
      assert.deepEqual(
        view.waitingTasks.map((t) => t.id),
        ['task-parked']
      );
      const snap = await ui.getWorkspaceSnapshot(ctx, { limit: 5 });
      assert.deepEqual(
        snap.waiting.waitingTasks.map((t) => t.id),
        ['task-parked']
      );
      assert.equal(snap.counts.waitingTasks, 1);
    } finally {
      await h.stop();
    }
  });
});
