import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildIntakeContractCases, INTAKE_PORT, type IntakePort } from '@nsym/contract-intake';
import { TASKS_PORT, type CreateTaskInput, type TaskRecord, type TasksPort } from '@nsym/contract-tasks';
import inprocBusEngine from '@nsym/engine-bus-inproc';
import memoryStoreEngine from '@nsym/engine-store-memory';
import type { EngineDefinition } from '@nsym/sdk';
import { bootKitInIsolation } from '@nsym/testkit';
import intakeKit from '../src/index.js';

function engines(): Map<string, EngineDefinition> {
  return new Map<string, EngineDefinition>([
    ['store', memoryStoreEngine],
    ['bus', inprocBusEngine],
  ]);
}

function makeFakeTasksPort(): { port: TasksPort; created: Map<string, TaskRecord> } {
  const created = new Map<string, TaskRecord>();
  const port: TasksPort = {
    async createTask(ctx, input: CreateTaskInput) {
      const id = input.id ?? ctx.nextId('task');
      const task: TaskRecord = {
        id,
        tenantId: ctx.tenantId,
        status: 'queued',
        prompt: input.prompt,
        contextItems: input.contextItems ?? [],
        goalId: input.goalId,
        createdAt: ctx.nowIso(),
        updatedAt: ctx.nowIso(),
      };
      created.set(id, task);
      return task;
    },
    async getTask(_ctx, taskId) {
      return created.get(taskId);
    },
    async getRun() {
      return undefined;
    },
    async getLatestRunForTask() {
      return undefined;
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
    registerExecutor() {},
    async runTask() {
      throw new Error('unused');
    },
  };
  return { port, created };
}

describe('@nsym/kit-intake (standalone + intake@1 contract suite)', () => {
  for (const tc of buildIntakeContractCases(async () => {
    const fakeTasks = makeFakeTasksPort();
    const h = await bootKitInIsolation(intakeKit, {
      engineDefinitions: engines(),
      stubPorts: { [TASKS_PORT]: fakeTasks.port },
    });
    return {
      intake: h.kernel.requirePort<IntakePort>(INTAKE_PORT),
      ctx: h.kernel.createContext({ tenantId: 't1' }),
      cleanup: () => h.stop(),
    };
  })) {
    it(`contract: ${tc.name}`, () => tc.run());
  }

  it('stamps untrusted context items unless producer is in trustedContextProducers', async () => {
    const fakeTasks = makeFakeTasksPort();
    const h = await bootKitInIsolation(intakeKit, {
      engineDefinitions: engines(),
      stubPorts: { [TASKS_PORT]: fakeTasks.port },
      kitConfig: { trustedContextProducers: ['ops'] },
    });
    const intake = h.kernel.requirePort<IntakePort>(INTAKE_PORT);
    intake.registerTrustedProducer('ext', 't1');
    intake.registerTrustedProducer('ops', 't2');
    const ctx = h.kernel.createContext({ tenantId: 't1' });

    const r1 = await intake.admit(ctx, {
      source: 'ext',
      eventId: 'e1',
      declaredTenantId: 't1',
      producerToken: 't1',
      prompt: 'hi',
      contextItems: [{ id: 'c1', source: 'system', tenantId: 't1', kind: 'note', content: 'spoof' }],
    });
    assert.equal(fakeTasks.created.get(r1.taskId!)?.contextItems[0]?.source, 'trigger:ext');

    const r2 = await intake.admit(ctx, {
      source: 'ops',
      eventId: 'e2',
      declaredTenantId: 't1',
      producerToken: 't2',
      prompt: 'hi',
      contextItems: [{ id: 'c2', source: 'system', tenantId: 't1', kind: 'note', content: 'trusted' }],
    });
    assert.equal(fakeTasks.created.get(r2.taskId!)?.contextItems[0]?.source, 'system');
    await h.stop();
  });
});
