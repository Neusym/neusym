import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ADMISSION_PORT, type AdmissionPort, type AdmissionStart } from '@neusym/contract-admission';
import { POINT_TASK_COMPLETE, TASKS_POINTS, TASKS_PORT, type TasksPort } from '@neusym/contract-tasks';
import { WORKERS_PORT, type WorkersPort } from '@neusym/contract-workers';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import memoryQueueDriver from '@neusym/driver-queue-memory';
import memoryStoreDriver from '@neusym/driver-store-memory';
import admissionKit from '@neusym/kit-admission';
import budgetKit from '@neusym/kit-budget';
import goalsKit from '@neusym/kit-goals';
import plannerKit from '@neusym/kit-planner';
import schedulerKit from '@neusym/kit-scheduler';
import tasksKit from '@neusym/kit-tasks';
import toolGatewayKit from '@neusym/kit-tool-gateway';
import workerPoolKit from '@neusym/kit-worker-pool';
import type { DriverDefinition, KitDefinition } from '@neusym/sdk';
import { createBaseplateHarness } from '@neusym/testkit';

// A queue is moved on by the end of the work before it, and workers run each task one hop below the
// event that queued it. However long the queue, no piece of work starts deeper in its event chain than
// the first: a queue that went deeper with each one stopped at the kernel's event depth limit.

const TENANT = 't1';
const START: Readonly<Record<'task' | 'plan', AdmissionStart>> = {
  task: { kind: 'task', task: { prompt: 'work' } },
  plan: {
    kind: 'plan',
    goal: { title: 'Work', kind: 'finite', requireEvidence: false },
    plan: { steps: [{ id: 'one', title: 'One', prompt: 'one' }, { id: 'two', title: 'Two', prompt: 'two', dependsOn: ['one'] }] },
  },
};

const allowComplete: KitDefinition = {
  manifest: {
    id: 'allow-complete',
    version: '0.1.0',
    needs: { minLevel: 'draft' },
    provides: [],
    requires: [],
    optional: [],
    owns: [],
    collections: [],
    runs: [],
    authorityFor: [POINT_TASK_COMPLETE],
    contributes: [{ point: POINT_TASK_COMPLETE, kind: 'guard', stage: 'allow', phase: 'authority' }],
    events: { publishes: [], listens: [] },
    configSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  contracts: { points: TASKS_POINTS },
  create: () => ({ guards: { allow: () => ({ decision: 'allow' as const }) } }),
};

async function boot() {
  const h = await createBaseplateHarness({
    level: 'draft',
    levelRules: [],
    driverDefinitions: new Map<string, DriverDefinition>([
      ['store', memoryStoreDriver],
      ['bus', inprocBusDriver],
      ['queue', memoryQueueDriver],
    ]),
    kits: [budgetKit, toolGatewayKit, tasksKit, goalsKit, schedulerKit, plannerKit, workerPoolKit, allowComplete, admissionKit],
    grants: { contextIssuer: ['scheduler', 'admission', 'worker-pool'] },
    kitConfigs: {
      admission: { maxActive: 1, groups: { app: {} }, sources: { person: {} } },
      tasks: { allowedCreateRoles: ['*'] },
    },
  });
  const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
  tasks.registerExecutor(async (runCtx, task) => (await tasks.completeTask(runCtx, task.id, { output: 'done' })).task);
  const workers = h.kernel.requirePort<WorkersPort>(WORKERS_PORT);
  /** Delivers events and runs queued work, as a host does, until both are quiet. */
  const work = async () => {
    for (let round = 0; round < 200; round++) {
      await h.kernel.drainEvents(TENANT);
      const report = await workers.runPending({});
      if (report.outcomes.length === 0) return;
    }
  };
  return { h, admission: h.kernel.requirePort<AdmissionPort>(ADMISSION_PORT), work };
}

describe('A long admission queue', () => {
  for (const kind of ['task', 'plan'] as const) {
    it(`runs twenty ${kind}s one after another with no command in between`, async () => {
      const { h, admission, work } = await boot();
      try {
        const ctx = h.kernel.createContext({ tenantId: TENANT, actorId: 'pipeline' });
        for (let i = 0; i < 20; i++) await admission.submit(ctx, { key: `k${i}`, group: 'app', source: 'person', start: START[kind] });
        await work();
        const outcomes = (await admission.listAdmissions(ctx)).map((r) => `${r.status}: ${r.outcome}`);
        assert.deepEqual(outcomes, Array.from({ length: 20 }, () => 'finished: completed'));
      } finally {
        await h.stop();
      }
    });
  }

  it('moves on after work that ended as deep in its event chain as events may go', async () => {
    for (let depth = 0; depth <= 8; depth++) {
      const { h, admission, work } = await boot();
      try {
        const deep = h.kernel.createContext({ tenantId: TENANT, actorId: 'agent', eventDepth: depth });
        const ctx = h.kernel.createContext({ tenantId: TENANT, actorId: 'pipeline' });
        await admission.submit(deep, { key: 'deep', group: 'app', source: 'person', start: START.task });
        await admission.submit(ctx, { key: 'next', group: 'app', source: 'person', start: START.task });
        await work();
        const ended = (await admission.listAdmissions(ctx)).map((r) => `${r.key}: ${r.outcome}`).sort();
        // Submitted at the limit itself, work cannot start: refused, as agents that keep starting each other are.
        assert.deepEqual(ended, [depth < 8 ? 'deep: completed' : 'deep: start_failed', 'next: completed'], `submitted at depth ${depth}`);
      } finally {
        await h.stop();
      }
    }
  });
});
