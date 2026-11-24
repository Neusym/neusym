import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { APPROVALS_PORT, type ApprovalsPort } from '@nsym/contract-approvals';
import { AUDIT_PORT, type AuditPort } from '@nsym/contract-audit';
import { OPERATIONS_PORT, type OperationsPort } from '@nsym/contract-operations';
import { PROPOSALS_PORT, type ProposalRecord, type ProposalsPort } from '@nsym/contract-proposals';
import { RELEASES_PORT, type ReleaseRecord, type ReleasesPort } from '@nsym/contract-releases';
import {
  EVENT_TASK_CHANGED,
  TASKS_EVENTS,
  TASKS_PORT,
  type RunRecord,
  type TaskRecord,
  type TasksPort,
} from '@nsym/contract-tasks';
import { TELEMETRY_PORT, type TelemetryEngine } from '@nsym/contract-telemetry';
import {
  WORKSPACE_UI_PORT,
  buildWorkspaceUiContractCases,
  type WorkspaceUiPort,
} from '@nsym/contract-workspace-ui';
import inprocBusEngine from '@nsym/engine-bus-inproc';
import memoryStoreEngine from '@nsym/engine-store-memory';
import memoryTelemetryEngine from '@nsym/engine-telemetry-memory';
import type { EngineDefinition } from '@nsym/sdk';
import { bootKitInIsolation, FakeClock } from '@nsym/testkit';
import workspaceUiKit from '../src/index.js';

const engines = (): Map<string, EngineDefinition> =>
  new Map<string, EngineDefinition>([
    ['store', memoryStoreEngine],
    ['bus', inprocBusEngine],
    ['telemetry', memoryTelemetryEngine],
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

describe('@nsym/kit-workspace-ui (standalone isolation)', () => {
  for (const tc of buildWorkspaceUiContractCases(async () => {
    const h = await bootKitInIsolation(workspaceUiKit, {
      level: 'review',
      engineDefinitions: engines(),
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
      engineDefinitions: engines(),
      kitConfig: { maxActivityPerTask: 2 },
      stubPorts: { [TASKS_PORT]: stubTasks({ tasks: [taskA, taskB], runs: [runA] }) },
      extraContracts: { events: [...TASKS_EVENTS] },
    });
    try {
      const ctxA = h.kernel.createContext({ tenantId: 'tenant-a' });
      const ctxB = h.kernel.createContext({ tenantId: 'tenant-b' });
      const ui = h.kernel.requirePort<WorkspaceUiPort>(WORKSPACE_UI_PORT);
      const telemetry = h.kernel.requirePort<TelemetryEngine>(TELEMETRY_PORT);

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
      engineDefinitions: engines(),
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

    // Export-only telemetry engine (omits readSpans, matching telemetry-otel-genai under self-host).
    const writeOnlyTelemetry: EngineDefinition = {
      manifest: {
        ...memoryTelemetryEngine.manifest,
        id: 'telemetry-write-only',
        capabilities: ['traces', 'cost'],
      },
      contract: memoryTelemetryEngine.contract,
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
      engineDefinitions: new Map<string, EngineDefinition>([
        ['store', memoryStoreEngine],
        ['bus', inprocBusEngine],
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

      // getRunView surfaces spansAvailable: false when telemetry engine is write-only.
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
      engineDefinitions: engines(),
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
});
