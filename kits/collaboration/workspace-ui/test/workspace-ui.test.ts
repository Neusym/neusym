import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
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
});
