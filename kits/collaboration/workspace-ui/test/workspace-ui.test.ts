import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AUDIT_PORT, type AuditPort } from '@nsym/contract-audit';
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
import { bootKitInIsolation } from '@nsym/testkit';
import workspaceUiKit from '../src/index.js';

const engines = (): Map<string, EngineDefinition> =>
  new Map<string, EngineDefinition>([
    ['store', memoryStoreEngine],
    ['bus', inprocBusEngine],
    ['telemetry', memoryTelemetryEngine],
  ]);

function stubTasks(records: { tasks: TaskRecord[]; runs: RunRecord[] }): TasksPort {
  return {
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
    const auditStub: AuditPort = {
      async listEntries() {
        return [];
      },
      async getEntry() {
        return undefined;
      },
      async verifyChain() {
        return chainValid
          ? { valid: true, count: 4 }
          : { valid: false, count: 4, brokenAtSeq: 3, reason: 'hash mismatch <bad>' };
      },
      async getAnchor(ctx) {
        if (!chainValid) throw new Error('must not call getAnchor on invalid chain');
        return { tenantId: ctx.tenantId, seq: 4, hash: 'a'.repeat(64) };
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
      },
      extraContracts: { events: [...TASKS_EVENTS] },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a' });
      const ui = h.kernel.requirePort<WorkspaceUiPort>(WORKSPACE_UI_PORT);

      const snap = await ui.getWorkspaceSnapshot(ctx);
      assert.equal(snap.counts.openProposals, 1);
      assert.equal(snap.counts.releases, 1);
      assert.equal(snap.counts.auditEntries, 4);
      assert.equal(snap.proposals[0]?.id, 'prop-1');
      assert.equal(snap.releases[0]?.id, 'rel-2');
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
      const brokenSnap = await ui.getWorkspaceSnapshot(ctx);
      assert.equal(brokenSnap.audit?.chainValid, false);
      assert.equal(brokenSnap.audit?.brokenAtSeq, 3);
      const brokenHtml = await ui.renderSnapshotHtml(ctx, brokenSnap);
      assert.ok(brokenHtml.includes('BROKEN'));
      assert.ok(brokenHtml.includes('hash mismatch &lt;bad&gt;'));
    } finally {
      await h.stop();
    }
  });
});
