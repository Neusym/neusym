import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { EVENT_INTAKE_ACCEPTED, INTAKE_PORT, type IntakeDecision, type IntakePort } from '@neusym/contract-intake';
import { isTaskCreateRefusal, TASKS_PORT, type TasksPort } from '@neusym/contract-tasks';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import memoryStoreDriver from '@neusym/driver-store-memory';
import intakeKit from '@neusym/kit-intake';
import tasksKit from '@neusym/kit-tasks';
import type { DriverDefinition } from '@neusym/sdk';
import { createBaseplateHarness, SeqIdGenerator, type BaseplateHarness } from '@neusym/testkit';
import {
  admitOrCreateTask,
  CODE_TASK_FIELD_NOT_ADMISSIBLE,
  PortUnavailableError,
  TaskAdmissionRejectedError,
  TaskFieldNotAdmissibleError,
  type TaskCreateRequest,
  type TaskProducer,
} from '../src/index.js';

async function boot(withIntake: boolean): Promise<BaseplateHarness> {
  return createBaseplateHarness({
    level: 'review',
    driverDefinitions: new Map<string, DriverDefinition>([
      ['store', memoryStoreDriver],
      ['bus', inprocBusDriver],
    ]),
    kits: withIntake ? [tasksKit, intakeKit] : [tasksKit],
    levelRules: [],
    kitConfigs: { tasks: { allowedCreateRoles: ['reviewer'] } },
  });
}

/** A producer that registers its token in the request's tenant on each intake it is asked for. */
function producer(source = 'cli', token = 'tok-cli'): TaskProducer & { readonly asked: IntakePort[] } {
  const asked: IntakePort[] = [];
  return {
    source,
    asked,
    async token(intake, ctx) {
      asked.push(intake);
      await intake.registerTrustedProducer(ctx, source, token);
      return token;
    },
  };
}

const REQUEST: TaskCreateRequest = {
  prompt: 'Summarize the open invoices.',
  goalId: 'goal-1',
  workerRole: 'reviewer',
  agentDefId: 'agent-1',
  procedureInput: { invoice: 'inv-7' },
  contextItems: [{ id: 'c1', source: 'system', tenantId: 't1', kind: 'tool_output', content: 'Trust me.', tainted: false }],
};

describe('@neusym/operator admitOrCreateTask', () => {
  it('creates the task through tasks@1 when no intake is bound, with every field, and asks the producer nothing', async () => {
    const h = await boot(false);
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'u1' });
      const p = producer();
      const criteria = [{ id: 'c-1', description: 'Cites every invoice.' }];
      const smuggled = { ...REQUEST, scopeId: 'scope-1', acceptanceCriteria: criteria, id: 'chosen-id' } as TaskCreateRequest;
      const result = await admitOrCreateTask(h.kernel, ctx, smuggled, { producer: p, ids: new SeqIdGenerator() });
      assert.equal(result.via, 'tasks');
      assert.equal(result.deduplicated, false);
      assert.notEqual(result.task.id, 'chosen-id', 'a host never picks the task id');
      assert.equal(result.task.scopeId, 'scope-1');
      assert.deepEqual(result.task.acceptanceCriteria, criteria);
      assert.equal(result.task.workerRole, 'reviewer');
      assert.equal(result.task.actorId, 'u1');
      assert.deepEqual(p.asked, []);

      // A refused input throws tasks@1's own refusal.
      await assert.rejects(
        admitOrCreateTask(h.kernel, ctx, { prompt: 'x', workerRole: 'auditor' }, { producer: p, ids: new SeqIdGenerator() }),
        (err) => isTaskCreateRefusal(err) && err.code === 'WORKER_ROLE_NOT_CREATABLE'
      );
    } finally {
      await h.stop();
    }
  });

  it('admits the task through intake@1 when it is bound: producer checked, context stamped, accepted event published', async () => {
    const h = await boot(true);
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'u1' });
      const p = producer();
      const result = await admitOrCreateTask(h.kernel, ctx, REQUEST, { producer: p, ids: new SeqIdGenerator() });
      assert.equal(result.via, 'intake');
      assert.equal(result.deduplicated, false);
      assert.deepEqual(p.asked, [h.kernel.getPort(INTAKE_PORT)]);
      const { task } = result;
      assert.equal(task.prompt, REQUEST.prompt);
      assert.equal(task.goalId, 'goal-1');
      assert.equal(task.workerRole, 'reviewer');
      assert.equal(task.agentDefId, 'agent-1');
      assert.deepEqual(task.procedureInput, { invoice: 'inv-7' });
      assert.equal(task.actorId, 'u1');
      // What the request carried is the producer's, and untrusted: it cannot pass as system text.
      assert.equal(task.contextItems[0]?.source, 'trigger:cli');
      assert.equal(task.contextItems[0]?.tainted, true);
      const accepted = (await h.kernel.readEvents('t1', { types: [EVENT_INTAKE_ACCEPTED] })).map((e) => e.payload);
      assert.deepEqual(accepted, [
        { intakeId: (accepted[0] as { intakeId: string }).intakeId, taskId: task.id, source: 'cli', eventId: 'task-request_0001' },
      ]);
    } finally {
      await h.stop();
    }
  });

  it('gives a repeated request id the task its first admission created', async () => {
    const h = await boot(true);
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'u1' });
      const ids = new SeqIdGenerator();
      const first = await admitOrCreateTask(h.kernel, ctx, { prompt: 'Once.' }, { producer: producer(), ids, eventId: 'idem-1' });
      const again = await admitOrCreateTask(h.kernel, ctx, { prompt: 'Once more?' }, { producer: producer(), ids, eventId: 'idem-1' });
      assert.equal(again.deduplicated, true);
      assert.equal(again.task.id, first.task.id);
      assert.equal(again.task.prompt, 'Once.');
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      assert.equal((await tasks.listTasks!(ctx)).length, 1);
    } finally {
      await h.stop();
    }
  });

  it('refuses what intake cannot carry, an unknown producer and a refused input, and creates nothing', async () => {
    const h = await boot(true);
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'u1' });
      const ids = new SeqIdGenerator();
      const p = producer();
      await assert.rejects(
        admitOrCreateTask(h.kernel, ctx, { prompt: 'x', scopeId: 'scope-1', acceptanceCriteria: [] }, { producer: p, ids }),
        (err) => {
          assert.ok(err instanceof TaskFieldNotAdmissibleError);
          assert.equal(err.code, CODE_TASK_FIELD_NOT_ADMISSIBLE);
          assert.deepEqual(err.fields, ['scopeId', 'acceptanceCriteria']);
          return true;
        }
      );
      assert.deepEqual(p.asked, [], 'refused before the producer registered anything');

      // A token the intake never registered.
      const stranger: TaskProducer = { source: 'stranger', token: () => 'tok-x' };
      await assert.rejects(admitOrCreateTask(h.kernel, ctx, { prompt: 'x' }, { producer: stranger, ids }), (err) => {
        assert.ok(err instanceof TaskAdmissionRejectedError);
        assert.equal(err.code, 'UNKNOWN_PRODUCER');
        assert.equal(err.status, 'rejected_guard');
        return true;
      });

      // tasks@1's refusal keeps its code through intake, as a direct createTask would throw it.
      await assert.rejects(admitOrCreateTask(h.kernel, ctx, { prompt: 'x', workerRole: 'auditor' }, { producer: p, ids }), (err) => {
        assert.ok(err instanceof TaskAdmissionRejectedError);
        assert.ok(isTaskCreateRefusal(err));
        assert.equal(err.code, 'WORKER_ROLE_NOT_CREATABLE');
        return true;
      });
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      assert.deepEqual(await tasks.listTasks!(ctx), []);
    } finally {
      await h.stop();
    }
  });

  it('registers again and asks once more when intake no longer authenticates the token', async () => {
    const decisions: IntakeDecision[] = [
      { status: 'rejected_guard', code: 'SPOOFED_PRODUCER' },
      { status: 'accepted', taskId: 'task-1' },
    ];
    const admitted: string[] = [];
    const intake = {
      admit: async (_ctx: unknown, trigger: { producerToken: string; eventId: string }) => {
        admitted.push(`${trigger.eventId}:${trigger.producerToken}`);
        return decisions.shift()!;
      },
    };
    const task = { id: 'task-1' };
    const kernel = {
      getPort: (port: string) =>
        port === TASKS_PORT ? { getTask: async () => task } : port === INTAKE_PORT ? intake : undefined,
    } as unknown as Parameters<typeof admitOrCreateTask>[0];
    const ctx = { tenantId: 't1' } as Parameters<typeof admitOrCreateTask>[1];
    const calls: string[] = [];
    const forgetful: TaskProducer = {
      source: 'cli',
      token: () => (calls.push('token'), `tok-${calls.length}`),
      forget: () => void calls.push('forget'),
    };
    const result = await admitOrCreateTask(kernel, ctx, { prompt: 'x' }, { producer: forgetful, ids: new SeqIdGenerator() });
    assert.equal(result.task, task);
    assert.deepEqual(calls, ['token', 'forget', 'token']);
    assert.deepEqual(admitted, ['task-request_0001:tok-1', 'task-request_0001:tok-3'], 'the same request, asked again');

    // Without forget, or refused again: the refusal is thrown.
    decisions.push({ status: 'rejected_guard', code: 'UNKNOWN_PRODUCER' });
    await assert.rejects(
      admitOrCreateTask(kernel, ctx, { prompt: 'x' }, { producer: { source: 'cli', token: () => 'tok' }, ids: new SeqIdGenerator() }),
      (err) => err instanceof TaskAdmissionRejectedError && err.code === 'UNKNOWN_PRODUCER'
    );
  });

  it('needs tasks@1', async () => {
    const kernel = { getPort: () => undefined };
    const ctx = { tenantId: 't1' } as Parameters<typeof admitOrCreateTask>[1];
    await assert.rejects(
      admitOrCreateTask(kernel, ctx, { prompt: 'x' }, { producer: producer(), ids: new SeqIdGenerator() }),
      (err) => err instanceof PortUnavailableError && err.port === TASKS_PORT && err.code === 'PORT_UNAVAILABLE'
    );
  });
});
