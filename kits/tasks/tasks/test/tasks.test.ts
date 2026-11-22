import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { EVENT_BUDGET_EXCEEDED, EVENT_KILL_SWITCH_CHANGED, HALT_KILL_SWITCH_ACTIVE } from '@nsym/contract-budget';
import {
  buildTasksContractCases,
  EVENT_SIGNAL_RESOLVED,
  EVENT_TASK_CHANGED,
  TASKS_PORT,
  type TasksPort,
} from '@nsym/contract-tasks';
import inprocBusEngine from '@nsym/engine-bus-inproc';
import memoryStoreEngine from '@nsym/engine-store-memory';
import { EMPTY_CONFIG_SCHEMA, type EngineDefinition, type KitDefinition, type RuntimeHandles } from '@nsym/sdk';
import { bootKitInIsolation } from '@nsym/testkit';
import tasksKit, { HALT_BUDGET_EXCEEDED } from '../src/index.js';

function engines(): Map<string, EngineDefinition> {
  return new Map<string, EngineDefinition>([
    ['store', memoryStoreEngine],
    ['bus', inprocBusEngine],
  ]);
}

describe('@nsym/kit-tasks (standalone + tasks@1 contract suite)', () => {
  for (const tc of buildTasksContractCases(async () => {
    const h = await bootKitInIsolation(tasksKit, { engineDefinitions: engines() });
    return {
      tasks: h.kernel.requirePort<TasksPort>(TASKS_PORT),
      ctx: h.kernel.createContext({ tenantId: 't1' }),
      cleanup: () => h.stop(),
    };
  })) {
    it(`contract: ${tc.name}`, () => tc.run());
  }

  it('rejects unknown config keys at boot (Rule 11)', async () => {
    await assert.rejects(
      () =>
        bootKitInIsolation(tasksKit, {
          engineDefinitions: engines(),
          kitConfig: { checkpointOnEverySteps: false },
        }),
      /unknown config key/i
    );
  });
});

/** Publishes the events `tasks` listens to, as approvals, timers and `budget` would. */
function signalerKit(capture: (h: RuntimeHandles) => void): KitDefinition {
  return {
    manifest: {
      id: 'signaler',
      version: '0.1.0',
      needs: { minLevel: 'review' },
      provides: [],
      requires: [],
      optional: [],
      owns: [],
      collections: [],
      runs: [],
      contributes: [],
      events: { publishes: [EVENT_SIGNAL_RESOLVED, EVENT_KILL_SWITCH_CHANGED, EVENT_BUDGET_EXCEEDED], listens: [] },
      configSchema: EMPTY_CONFIG_SCHEMA,
    },
    create(handles) {
      capture(handles);
      return {};
    },
  };
}

async function bootWithSignaler() {
  let signaler!: RuntimeHandles;
  const h = await bootKitInIsolation(tasksKit, {
    engineDefinitions: engines(),
    extraKits: [signalerKit((x) => (signaler = x))],
  });
  const ctx = h.kernel.createContext({ tenantId: 't1' });
  const publish = async (type: string, payload: unknown) => {
    const res = await signaler.storeFor(ctx).commit({ events: [{ type, source: 'signaler', traceId: ctx.traceId, payload }] });
    await h.kernel.drainEvents('t1');
    return res.events[0]!;
  };
  return { h, ctx, tasks: h.kernel.requirePort<TasksPort>(TASKS_PORT), publish };
}

describe('@nsym/kit-tasks (woken by signals, halted by the kill switch and spent budgets)', () => {
  it('a resolved signal wakes its waiting task back to queued, and the run resumes where it waited', async () => {
    const { h, ctx, tasks, publish } = await bootWithSignaler();
    const runIds: string[] = [];
    tasks.registerExecutor(async (runCtx, task, run) => {
      runIds.push(run.id);
      if (task.signal === undefined) {
        return tasks.transitionTask(runCtx, task.id, 'waiting', { waitingFor: { kind: 'approval', ref: 'apr-1' } });
      }
      return (await tasks.completeTask(runCtx, task.id, { output: `approval ${task.signal.outcome}` })).task;
    });
    const task = await tasks.createTask(ctx, { prompt: 'needs approval' });
    assert.equal((await tasks.runTask(ctx, task.id)).status, 'waiting');

    // Another wait's signal, or the wrong kind, wakes nothing
    await publish(EVENT_SIGNAL_RESOLVED, { kind: 'approval', ref: 'apr-2', outcome: 'approved' });
    await publish(EVENT_SIGNAL_RESOLVED, { kind: 'timer', ref: 'apr-1' });
    assert.equal((await tasks.getTask(ctx, task.id))?.status, 'waiting');

    const signal = await publish(EVENT_SIGNAL_RESOLVED, { kind: 'approval', ref: 'apr-1', outcome: 'approved' });
    const woken = await tasks.getTask(ctx, task.id);
    assert.deepEqual([woken?.status, woken?.waitingFor, woken?.signal], ['queued', undefined, { kind: 'approval', ref: 'apr-1', outcome: 'approved' }]);
    const [queued] = await h.kernel.readEvents('t1', { causationId: signal.id });
    assert.deepEqual([queued?.type, (queued?.payload as { status?: string }).status, queued?.depth], [EVENT_TASK_CHANGED, 'queued', 1]);

    const done = await tasks.runTask(ctx, task.id);
    assert.deepEqual([done.status, done.output], ['completed', 'approval approved']);
    assert.equal(runIds.length, 2);
    assert.equal(runIds[0], runIds[1], 'the same run resumes');
    // A repeated delivery finds the task no longer waiting
    await publish(EVENT_SIGNAL_RESOLVED, { kind: 'approval', ref: 'apr-1', outcome: 'approved' });
    assert.equal((await tasks.getTask(ctx, task.id))?.status, 'completed');
    await h.stop();
  });

  it('the kill switch halts queued and waiting tasks; running and finished work is left to its own checks', async () => {
    const { h, ctx, tasks, publish } = await bootWithSignaler();
    const queued = await tasks.createTask(ctx, { prompt: 'q' });
    const waiting = await tasks.createTask(ctx, { prompt: 'w' });
    await tasks.transitionTask(ctx, waiting.id, 'running');
    await tasks.transitionTask(ctx, waiting.id, 'waiting', { waitingFor: { kind: 'approval', ref: 'x' } });
    const running = await tasks.createTask(ctx, { prompt: 'r' });
    await tasks.transitionTask(ctx, running.id, 'running');

    await publish(EVENT_KILL_SWITCH_CHANGED, { enabled: false });
    assert.equal((await tasks.getTask(ctx, queued.id))?.status, 'queued');
    await publish(EVENT_KILL_SWITCH_CHANGED, { enabled: true, reason: 'incident 42' });
    for (const t of [queued, waiting]) {
      const halted = await tasks.getTask(ctx, t.id);
      assert.deepEqual([halted?.status, halted?.haltCode, halted?.haltReason], ['halted', HALT_KILL_SWITCH_ACTIVE, 'incident 42']);
    }
    assert.equal((await tasks.getTask(ctx, running.id))?.status, 'running');
    await h.stop();
  });

  it('a spent budget halts only the pending tasks charged to that scope', async () => {
    const { h, ctx, tasks, publish } = await bootWithSignaler();
    const inGoal = await tasks.createTask(ctx, { prompt: 'a', goalId: 'goal-1' });
    const otherGoal = await tasks.createTask(ctx, { prompt: 'b', goalId: 'goal-2' });
    const ownScope = await tasks.createTask(ctx, { prompt: 'c' });

    await publish(EVENT_BUDGET_EXCEEDED, { scopeId: 'goal-1', usedTokens: 10, usedCostUsd: 0 });
    await publish(EVENT_BUDGET_EXCEEDED, { scopeId: ownScope.id, usedTokens: 10, usedCostUsd: 0 });
    assert.deepEqual(
      await Promise.all([inGoal, otherGoal, ownScope].map(async (t) => (await tasks.getTask(ctx, t.id))?.status)),
      ['halted', 'queued', 'halted']
    );
    assert.equal((await tasks.getTask(ctx, inGoal.id))?.haltCode, HALT_BUDGET_EXCEEDED);
    await h.stop();
  });
});
