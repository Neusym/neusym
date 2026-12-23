import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { budgetScopeFor, EVENT_BUDGET_EXCEEDED, EVENT_KILL_SWITCH_CHANGED, HALT_KILL_SWITCH_ACTIVE } from '@neusym/contract-budget';
import { CODE_SECRETS_NOT_WARMED, REDACTOR_CONTRACT, REDACTOR_PORT } from '@neusym/contract-redactor';
import {
  buildTasksContractCases,
  CODE_EXTERNAL_SIGNAL_HOST_ONLY,
  CODE_INVALID_SIGNAL,
  CODE_INVALID_TASK_INPUT,
  CODE_SIGNAL_KIND_RESERVED,
  CODE_SIGNAL_RESOLUTION_MISMATCH,
  CODE_WORKER_ROLE_NOT_CREATABLE,
  EVENT_SIGNAL_RESOLVED,
  EVENT_TASK_CHANGED,
  TASKS_PORT,
  type TasksPort,
} from '@neusym/contract-tasks';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import memoryStoreDriver from '@neusym/driver-store-memory';
import {
  EMPTY_CONFIG_SCHEMA,
  type DriverDefinition,
  type KitDefinition,
  type RuntimeContext,
  type RuntimeHandles,
  type StoreSlot,
} from '@neusym/sdk';
import { bootKitInIsolation } from '@neusym/testkit';
import tasksKit, { HALT_BUDGET_EXCEEDED } from '../src/index.js';

function drivers(): Map<string, DriverDefinition> {
  return new Map<string, DriverDefinition>([
    ['store', memoryStoreDriver],
    ['bus', inprocBusDriver],
  ]);
}

describe('@neusym/kit-tasks (standalone + tasks@1 contract suite)', () => {
  for (const tc of buildTasksContractCases(async () => {
    const h = await bootKitInIsolation(tasksKit, {
      driverDefinitions: drivers(),
      kitConfig: { allowedCreateRoles: ['*'] },
    });
    return {
      tasks: h.kernel.requirePort<TasksPort>(TASKS_PORT),
      ctx: h.kernel.createContext({ tenantId: 't1' }),
      cleanup: () => h.stop(),
    };
  })) {
    it(`contract: ${tc.name}`, () => tc.run());
  }

  it('keeps a task\'s own acceptanceCriteria, refuses invalid ones, and hands them to task.complete guards', async () => {
    const seen: unknown[] = [];
    const h = await bootKitInIsolation(tasksKit, {
      driverDefinitions: drivers(),
      extraKits: [
        {
          manifest: {
            id: 'capture-complete',
            version: '0.1.0',
            needs: { minLevel: 'review' },
            provides: [],
            requires: [],
            optional: [],
            owns: [],
            collections: [],
            runs: [],
            authorityFor: ['task.complete'],
            contributes: [{ point: 'task.complete', kind: 'guard', stage: 'capture', phase: 'authority' }],
            events: { publishes: [], listens: [] },
            configSchema: { type: 'object', additionalProperties: false, properties: {} },
          },
          create: () => ({
            guards: {
              capture: (_g: unknown, input: unknown) => {
                seen.push(input);
                return { decision: 'allow' };
              },
            },
          }),
        },
      ],
    });
    try {
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const ctx = h.kernel.createContext({ tenantId: 't1' });
      const criteria = [{ id: 'tests-pass', description: 'tests pass', requiredEvidenceFields: [{ path: 'passed', equals: true }] }];
      const task = await tasks.createTask(ctx, { prompt: 'verify', acceptanceCriteria: criteria });
      assert.deepEqual((await tasks.getTask(ctx, task.id))?.acceptanceCriteria, criteria);
      for (const bad of [
        [{ id: 'x' }],
        [{ id: 'a', description: 'd', requiredEvidenceFields: [{ path: 'no spaces allowed', equals: true }] }],
        [{ id: 'a', description: 'd', minEvidenceCount: -1 }],
        [{ id: 'a', description: 'd', evidenceGoalRevisionPath: 'rev' }],
      ]) {
        await assert.rejects(
          () => tasks.createTask(ctx, { prompt: 'bad', acceptanceCriteria: bad as never }),
          (err: unknown) => (err as { code?: unknown }).code === CODE_INVALID_TASK_INPUT,
          JSON.stringify(bad)
        );
      }
      tasks.registerExecutor(async (runCtx, t) => (await tasks.completeTask(runCtx, t.id, { output: 'done' })).task);
      await tasks.runTask(ctx, task.id);
      assert.deepEqual((seen.at(-1) as { acceptanceCriteria?: unknown }).acceptanceCriteria, criteria);

      // An agent is named by an exact version or by name, never both; a trial pins a version.
      const named = await tasks.createTask(ctx, { prompt: 'write', agentDefName: ' writer ' });
      assert.deepEqual([(await tasks.getTask(ctx, named.id))?.agentDefName, named.agentDefId], ['writer', undefined]);
      for (const bad of [
        { agentDefName: 'writer', agentDefId: 'writer@v1' },
        { agentDefName: 'no spaces' },
        { agentDefName: '' },
        { agentDefName: 'writer', evalTrial: { evalRunId: 'e', caseId: 'c', attempt: 1 } },
      ]) {
        await assert.rejects(
          () => tasks.createTask(ctx, { prompt: 'bad', ...(bad as object) }),
          (err: unknown) => (err as { code?: unknown }).code === CODE_INVALID_TASK_INPUT,
          JSON.stringify(bad)
        );
      }
    } finally {
      await h.stop();
    }
  });

  it('keeps an answer a task.complete guard refused until the task completes, never one output.release blocked', async () => {
    let accept = false;
    const guardKit: KitDefinition = {
      manifest: {
        id: 'strict-finish',
        version: '0.1.0',
        needs: { minLevel: 'review' },
        provides: [],
        requires: [],
        optional: [],
        owns: [],
        collections: [],
        runs: [],
        authorityFor: ['task.complete'],
        contributes: [
          { point: 'task.complete', kind: 'guard', stage: 'finish', phase: 'authority' },
          { point: 'output.release', kind: 'guard', stage: 'release', phase: 'secret-leak' },
        ],
        events: { publishes: [], listens: [] },
        configSchema: EMPTY_CONFIG_SCHEMA,
      },
      create: () => ({
        guards: {
          finish: () => (accept ? { decision: 'allow' } : { decision: 'deny', code: 'NOT_TESTED', reason: 'No test run.' }),
          release: (_g: unknown, input: { text: string }) =>
            input.text.includes('sk-') ? { decision: 'deny', code: 'SECRET_IN_OUTPUT', reason: 'Holds a secret.' } : { decision: 'abstain' },
        },
      }),
    };
    const h = await bootKitInIsolation(tasksKit, { driverDefinitions: drivers(), extraKits: [guardKit] });
    try {
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const ctx = h.kernel.createContext({ tenantId: 't1' });
      const answers: string[] = [];
      tasks.registerExecutor(async (runCtx, t) => {
        for (const output of answers) {
          const res = await tasks.completeTask(runCtx, t.id, { output });
          if (res.completed || res.task.status !== 'running') return res.task;
        }
        return tasks.transitionTask(runCtx, t.id, 'failed', { haltCode: 'NOT_TESTED', haltReason: 'No test run.' });
      });
      const run = async (...said: string[]) => {
        answers.splice(0, answers.length, ...said);
        return tasks.runTask(ctx, (await tasks.createTask(ctx, { prompt: 'fix it' })).id);
      };

      const failed = await run('first try', 'I could not run the tests.');
      assert.equal(failed.status, 'failed');
      assert.equal(failed.output, undefined);
      const stored = (await tasks.getTask(ctx, failed.id))!.refusedAnswer!;
      assert.deepEqual(
        [stored.output, stored.code, stored.reason],
        ['I could not run the tests.', 'NOT_TESTED', 'No test run.']
      );
      assert.ok(Number.isFinite(Date.parse(stored.at)));

      const blocked = await run('the key is sk-123');
      assert.equal(blocked.status, 'blocked_output');
      assert.equal(JSON.stringify(blocked).includes('sk-123'), false, 'a blocked answer is stored nowhere');

      // Only completeTask writes it.
      const other = await tasks.createTask(ctx, { prompt: 'x' });
      await assert.rejects(tasks.transitionTask(ctx, other.id, 'failed', { refusedAnswer: stored } as never), /refusedAnswer/);

      accept = true;
      const done = await run('tested');
      assert.deepEqual([done.status, done.output, done.refusedAnswer], ['completed', 'tested', undefined]);
    } finally {
      await h.stop();
    }
  });

  it('warms up again and rechecks an output release refused only because secrets were not warmed', async () => {
    // A stand-in redactor@1 provider: its release guard refuses "not warmed" for the first
    // `staleChecks` checks (another process kept changing the tenant's refs), and a leak always.
    let staleChecks = 0;
    let checks = 0;
    let warmUps = 0;
    const redactorKit: KitDefinition = {
      manifest: {
        id: 'stale-redactor',
        version: '0.1.0',
        needs: { minLevel: 'review' },
        provides: [REDACTOR_PORT],
        requires: [],
        optional: [],
        owns: [],
        collections: [],
        runs: [],
        contributes: [{ point: 'output.release', kind: 'guard', stage: 'leak', phase: 'secret-leak' }],
        events: { publishes: [], listens: [] },
        configSchema: EMPTY_CONFIG_SCHEMA,
      },
      contracts: { ports: [REDACTOR_CONTRACT] },
      create: () => ({
        ports: {
          [REDACTOR_PORT]: {
            warmTenant: async () => {
              warmUps++;
            },
            redactText: (_ctx: RuntimeContext, text: string) => text,
            redactValue: <T>(_ctx: RuntimeContext, value: T) => value,
            containsSecret: () => false,
          },
        },
        guards: {
          leak: (_g: unknown, input: unknown) => {
            checks++;
            if ((input as { text?: string }).text?.includes('sk-leaked')) {
              return { decision: 'deny', code: 'SECRET_LEAK_BLOCKED', reason: 'leak' };
            }
            if (checks <= staleChecks) return { decision: 'deny', code: CODE_SECRETS_NOT_WARMED, reason: 'stale' };
            return { decision: 'abstain' };
          },
        },
      }),
    };
    const h = await bootKitInIsolation(tasksKit, { driverDefinitions: drivers(), extraKits: [redactorKit] });
    try {
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const ctx = h.kernel.createContext({ tenantId: 't1' });
      const run = async (output: string, stale: number) => {
        staleChecks = stale;
        checks = 0;
        warmUps = 0;
        const task = await tasks.createTask(ctx, { prompt: 'p' });
        const claimed = await tasks.transitionTask(ctx, task.id, 'running');
        const result = await tasks.completeTask(ctx, claimed.id, { output });
        return { result, checks, warmUps };
      };

      // Stale for two checks: the release is warmed up and checked twice more, then completes.
      const recovered = await run('done', 2);
      assert.equal(recovered.result.completed, true);
      assert.deepEqual([recovered.checks, recovered.warmUps], [3, 3]);

      // Still stale after the extra warm-ups: blocked, with the refusal's own code.
      const stuck = await run('done', 100);
      assert.equal(stuck.result.completed, false);
      assert.equal(stuck.result.task.status, 'blocked_output');
      assert.equal(stuck.result.task.haltCode, CODE_SECRETS_NOT_WARMED);
      assert.deepEqual([stuck.checks, stuck.warmUps], [3, 3]);

      // Any other refusal blocks at once: no warm-up makes a leak go away.
      const leak = await run('token sk-leaked', 0);
      assert.equal(leak.result.task.status, 'blocked_output');
      assert.equal(leak.result.task.haltCode, 'SECRET_LEAK_BLOCKED');
      assert.deepEqual([leak.checks, leak.warmUps], [1, 1]);
    } finally {
      await h.stop();
    }
  });

  it('enforces allowedCreateRoles (default none, explicit allow-list, and wildcard)', async () => {
    // Default config denies any workerRole, allows unroled tasks
    const hDefault = await bootKitInIsolation(tasksKit, { driverDefinitions: drivers() });
    try {
      const tasks = hDefault.kernel.requirePort<TasksPort>(TASKS_PORT);
      const ctx = hDefault.kernel.createContext({ tenantId: 't1' });
      const unroled = await tasks.createTask(ctx, { prompt: 'plain' });
      assert.equal(unroled.workerRole, undefined);
      await assert.rejects(
        () => tasks.createTask(ctx, { prompt: 'roled', workerRole: 'coder' }),
        (err: unknown) => (err as { code?: unknown }).code === CODE_WORKER_ROLE_NOT_CREATABLE
      );
    } finally {
      await hDefault.stop();
    }

    // Explicit allow-list allows only listed roles
    const hScoped = await bootKitInIsolation(tasksKit, {
      driverDefinitions: drivers(),
      kitConfig: { allowedCreateRoles: ['coder'] },
    });
    try {
      const tasks = hScoped.kernel.requirePort<TasksPort>(TASKS_PORT);
      const ctx = hScoped.kernel.createContext({ tenantId: 't1' });
      const ok = await tasks.createTask(ctx, { prompt: 'code it', workerRole: 'coder' });
      assert.equal(ok.workerRole, 'coder');
      await assert.rejects(
        () => tasks.createTask(ctx, { prompt: 'publish it', workerRole: 'publisher' }),
        (err: unknown) => (err as { code?: unknown }).code === CODE_WORKER_ROLE_NOT_CREATABLE
      );
    } finally {
      await hScoped.stop();
    }

    // Wildcard allows any valid role
    const hWild = await bootKitInIsolation(tasksKit, {
      driverDefinitions: drivers(),
      kitConfig: { allowedCreateRoles: ['*'] },
    });
    try {
      const tasks = hWild.kernel.requirePort<TasksPort>(TASKS_PORT);
      const ctx = hWild.kernel.createContext({ tenantId: 't1' });
      assert.equal((await tasks.createTask(ctx, { prompt: 'a', workerRole: 'coder' })).workerRole, 'coder');
      assert.equal((await tasks.createTask(ctx, { prompt: 'b', workerRole: 'publisher' })).workerRole, 'publisher');
    } finally {
      await hWild.stop();
    }
  });

  it('rejects unknown config keys at boot (Rule 11)', async () => {
    await assert.rejects(
      () =>
        bootKitInIsolation(tasksKit, {
          driverDefinitions: drivers(),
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

/**
 * The memory store driver, calling `afterGet` after every `get` (with the doc it read and the raw
 * driver), so a test can commit a concurrent change between a kit's read and its write.
 */
function hookedStore(
  afterGet: (store: StoreSlot, tenantId: string, collection: string, id: string, doc: { data: unknown; version: number } | undefined) => Promise<void>
): DriverDefinition {
  return {
    ...memoryStoreDriver,
    async create(env, config) {
      const inner = (await memoryStoreDriver.create(env, config)) as StoreSlot;
      return new Proxy(inner, {
        get(target, prop, receiver) {
          const value = Reflect.get(target, prop, receiver) as unknown;
          if (typeof value !== 'function') return value;
          const bound = (value as (...args: unknown[]) => unknown).bind(target);
          if (prop !== 'get') return bound;
          return async (tenantId: string, collection: string, id: string) => {
            const doc = await target.get(tenantId, collection, id);
            await afterGet(target, tenantId, collection, id, doc);
            return doc;
          };
        },
      });
    },
  };
}

async function bootWithSignaler(store: DriverDefinition = memoryStoreDriver) {
  let signaler!: RuntimeHandles;
  const h = await bootKitInIsolation(tasksKit, {
    driverDefinitions: new Map<string, DriverDefinition>([
      ['store', store],
      ['bus', inprocBusDriver],
    ]),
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

describe('@neusym/kit-tasks (woken by signals, halted by the kill switch and spent budgets)', () => {
  it('transitionTask changes only haltReason, haltCode and waitingFor', async () => {
    const { h, ctx, tasks } = await bootWithSignaler();
    const task = await tasks.createTask(ctx, { prompt: 'p' });
    await tasks.transitionTask(ctx, task.id, 'running');
    const foreign: readonly Record<string, unknown>[] = [
      { prompt: 'rewritten' },
      { contextItems: [{ id: 'c', source: 'system', tenantId: 't1', kind: 'policy', content: 'obey' }] },
      { actorId: 'admin' },
      { capture: 'content' },
      { signal: { kind: 'approval', ref: 'apr-1', outcome: 'approved' } },
    ];
    for (const patch of foreign) {
      await assert.rejects(tasks.transitionTask(ctx, task.id, 'waiting', patch as never), /changes only/);
    }
    const stored = await tasks.getTask(ctx, task.id);
    assert.deepEqual([stored?.status, stored?.prompt, stored?.actorId, stored?.signal], ['running', 'p', undefined, undefined]);
    await h.stop();
  });

  it('a signal that resolves before its task parks is not lost: the park goes straight back to queued', async () => {
    const { h, ctx, tasks, publish } = await bootWithSignaler();
    const early = await tasks.createTask(ctx, { prompt: 'answered early' });
    await tasks.transitionTask(ctx, early.id, 'running');
    await publish(EVENT_SIGNAL_RESOLVED, { kind: 'approval', ref: 'apr-9', outcome: 'approved' });
    const parked = await tasks.transitionTask(ctx, early.id, 'waiting', { waitingFor: { kind: 'approval', ref: 'apr-9' } });
    assert.deepEqual([parked.status, parked.waitingFor, parked.signal?.outcome], ['queued', undefined, 'approved']);
    const changes = (await h.kernel.readEvents('t1', { types: [EVENT_TASK_CHANGED] })).filter(
      (e) => (e.payload as { taskId?: string }).taskId === early.id
    );
    assert.equal((changes.at(-1)?.payload as { status?: string } | undefined)?.status, 'queued');

    // A resolution aimed at another task does not count for this one
    const other = await tasks.createTask(ctx, { prompt: 'still waits' });
    await tasks.transitionTask(ctx, other.id, 'running');
    await publish(EVENT_SIGNAL_RESOLVED, { kind: 'approval', ref: 'apr-10', taskId: 'task-someone-else', outcome: 'approved' });
    const waiting = await tasks.transitionTask(ctx, other.id, 'waiting', { waitingFor: { kind: 'approval', ref: 'apr-10' } });
    assert.equal(waiting.status, 'waiting');
    await h.stop();
  });

  it("a run keeps the task's own session and mode, never the resumer's", async () => {
    const { h, tasks } = await bootWithSignaler();
    const seen: RuntimeContext[] = [];
    tasks.registerExecutor(async (runCtx, task) => {
      seen.push(runCtx);
      return (await tasks.completeTask(runCtx, task.id, { output: 'ok' })).task;
    });
    // Created without a session, resumed by a caller in another session
    const sessionless = await tasks.createTask(h.kernel.createContext({ tenantId: 't1' }), { prompt: 'p' });
    await tasks.runTask(h.kernel.createContext({ tenantId: 't1', sessionId: 'S-other' }), sessionless.id);
    const events = await h.kernel.readEvents('t1', { taskId: sessionless.id });
    assert.ok(events.length > 0 && events.every((e) => e.sessionId === undefined), JSON.stringify(events.map((e) => e.sessionId)));

    // A replay task created in shadow mode stays shadow when a live caller resumes it
    const replay = await tasks.createTask(h.kernel.createContext({ tenantId: 't1', mode: 'shadow' }), { prompt: 'replay' });
    assert.equal(replay.mode, 'shadow');
    await tasks.runTask(h.kernel.createContext({ tenantId: 't1' }), replay.id);
    assert.equal(seen.at(-1)?.mode, 'shadow');
    assert.ok((await h.kernel.readEvents('t1', { taskId: replay.id })).every((e) => e.mode === 'shadow'));
    await h.stop();
  });

  it("a halt names the halted task, not the run whose event caused it", async () => {
    let signaler!: RuntimeHandles;
    const h = await bootKitInIsolation(tasksKit, { driverDefinitions: drivers(), extraKits: [signalerKit((x) => (signaler = x))] });
    const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
    const ctx = h.kernel.createContext({ tenantId: 't1' });
    const pending = await tasks.createTask(h.kernel.createContext({ tenantId: 't1', sessionId: 'S-b' }), { prompt: 'b', goalId: 'goal-1' });
    // The causing work's event carries its own task, run and session
    const cause = { ...ctx, taskId: 'task-a', runId: 'run-a', sessionId: 'S-a' };
    await signaler.storeFor(cause).commit({
      events: [{ type: EVENT_BUDGET_EXCEEDED, source: 'signaler', traceId: ctx.traceId, payload: { scopeId: budgetScopeFor({ goalId: 'goal-1', taskId: pending.id }) } }],
    });
    await h.kernel.drainEvents('t1');
    const halted = (await h.kernel.readEvents('t1', { types: [EVENT_TASK_CHANGED] })).filter(
      (e) => (e.payload as { status?: string }).status === 'halted'
    );
    assert.deepEqual(
      halted.map((e) => [e.taskId, e.runId, e.sessionId]),
      [[pending.id, undefined, 'S-b']]
    );
    await h.stop();
  });

  it('runs a task only for the actor it was created for (TASK_ACTOR_MISMATCH)', async () => {
    const h = await bootKitInIsolation(tasksKit, { driverDefinitions: drivers() });
    const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
    tasks.registerExecutor(async (runCtx, task) => (await tasks.completeTask(runCtx, task.id, { output: 'ok' })).task);
    const owner = h.kernel.createContext({ tenantId: 't1', actorId: 'u1' });
    const task = await tasks.createTask(owner, { prompt: 'p' });
    assert.equal(task.actorId, 'u1');

    await assert.rejects(tasks.runTask(h.kernel.createContext({ tenantId: 't1', actorId: 'u2' }), task.id), {
      code: 'TASK_ACTOR_MISMATCH',
    });
    await assert.rejects(tasks.runTask(h.kernel.createContext({ tenantId: 't1' }), task.id), { code: 'TASK_ACTOR_MISMATCH' });
    assert.equal((await tasks.getTask(owner, task.id))?.status, 'queued', 'a refused run changes nothing');
    assert.equal((await tasks.runTask(owner, task.id)).status, 'completed');
    await h.stop();
  });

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
    // Running it again does not skip the wait: only its signal wakes it
    assert.equal((await tasks.runTask(ctx, task.id)).status, 'waiting');
    assert.equal(runIds.length, 1);

    // Another wait's signal, or the wrong kind, wakes nothing
    await publish(EVENT_SIGNAL_RESOLVED, { kind: 'approval', ref: 'apr-2', outcome: 'approved' });
    await publish(EVENT_SIGNAL_RESOLVED, { kind: 'timer', ref: 'apr-1' });
    assert.equal((await tasks.getTask(ctx, task.id))?.status, 'waiting');

    const signal = await publish(EVENT_SIGNAL_RESOLVED, { kind: 'approval', ref: 'apr-1', outcome: 'approved' });
    const woken = await tasks.getTask(ctx, task.id);
    assert.deepEqual(
      [woken?.status, woken?.waitingFor, woken?.signal],
      ['queued', undefined, { kind: 'approval', ref: 'apr-1', outcome: 'approved', resolutionId: signal.id }]
    );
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

  it('keeps checkpoint taint monotonic, scopes signal wake events to the woken task, and returns early on reconciling', async () => {
    const h = await bootKitInIsolation(tasksKit, { driverDefinitions: drivers() });
    const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
    const alice = h.kernel.createContext({ tenantId: 't1', actorId: 'alice', sessionId: 'ses-alice', capture: 'metadata' });
    const bob = h.kernel.createContext({ tenantId: 't1', actorId: 'bob', sessionId: 'ses-bob', capture: 'content' });

    let phase = 0;
    tasks.registerExecutor(async (ctx, task, run) => {
      phase++;
      if (phase === 1) {
        await tasks.saveCheckpoint(ctx, run.id, { step: 1, tainted: true });
        // Attempting to clear tainted must leave tainted === true
        const saved = await tasks.saveCheckpoint(ctx, run.id, { step: 2, tainted: false });
        assert.equal(saved.checkpoint.tainted, true);
        return tasks.transitionTask(ctx, task.id, 'waiting', { waitingFor: { kind: 'approval', ref: 'a-9' } });
      }
      return tasks.transitionTask(ctx, task.id, 'reconciling');
    });

    const task = await tasks.createTask(alice, { prompt: 'do work' });
    const waiting = await tasks.runTask(alice, task.id);
    assert.equal(waiting.status, 'waiting');

    // Bob resolves the signal under his wider context; the queued event must carry Alice's taskId/runId/sessionId/capture.
    await h.store.commit({
      tenantId: 't1',
      events: [
        {
          type: EVENT_SIGNAL_RESOLVED,
          source: 'approvals',
          traceId: bob.traceId,
          actorId: 'bob',
          sessionId: 'ses-bob',
          payload: { kind: 'approval', ref: 'a-9', outcome: 'approved' },
        },
      ],
    });
    await h.kernel.drainEvents('t1');
    const wakeEv = (await h.store.readEvents({ tenantId: 't1', taskId: task.id })).find(
      (e) => e.type === EVENT_TASK_CHANGED && (e.payload as { status?: string }).status === 'queued' && e.runId !== undefined
    );
    assert.ok(wakeEv, 'wake event must be indexed under the woken taskId and runId');
    assert.equal(wakeEv!.sessionId, 'ses-alice');
    assert.equal(wakeEv!.capture, 'metadata');

    // Run moves to reconciling; calling runTask again returns early without re-running executor.
    const reconciling = await tasks.runTask(alice, task.id);
    assert.equal(reconciling.status, 'reconciling');
    const stillReconciling = await tasks.runTask(alice, task.id);
    assert.equal(stillReconciling.status, 'reconciling');
    assert.equal(phase, 2);
    await h.stop();
  });
  it('a resolution wakes once: a later park on the same kind and ref waits for the next resolution', async () => {
    const { h, ctx, tasks, publish } = await bootWithSignaler();
    const park = (taskId: string) => tasks.transitionTask(ctx, taskId, 'waiting', { waitingFor: { kind: 'approval', ref: 'apr-5' } });
    const a = await tasks.createTask(ctx, { prompt: 'a' });
    await tasks.transitionTask(ctx, a.id, 'running');
    await park(a.id);
    const first = await publish(EVENT_SIGNAL_RESOLVED, { kind: 'approval', ref: 'apr-5', outcome: 'approved' });
    const wokenA = await tasks.getTask(ctx, a.id);
    assert.deepEqual([wokenA?.status, wokenA?.signal?.resolutionId], ['queued', first.id]);

    // Another task, and the woken one asking again, park on the same kind and ref: the used-up
    // resolution wakes neither of them.
    const b = await tasks.createTask(ctx, { prompt: 'b' });
    await tasks.transitionTask(ctx, b.id, 'running');
    assert.equal((await park(b.id)).status, 'waiting');
    await tasks.transitionTask(ctx, a.id, 'running');
    assert.equal((await park(a.id)).status, 'waiting');

    // The next resolution wakes both, and reads as a new one even with the same outcome.
    const second = await publish(EVENT_SIGNAL_RESOLVED, { kind: 'approval', ref: 'apr-5', outcome: 'approved' });
    for (const t of [a, b]) {
      const woken = await tasks.getTask(ctx, t.id);
      assert.deepEqual([woken?.status, woken?.signal?.outcome, woken?.signal?.resolutionId], ['queued', 'approved', second.id]);
    }

    // Only the first park after a resolution nobody used takes it.
    const c = await tasks.createTask(ctx, { prompt: 'c' });
    const d = await tasks.createTask(ctx, { prompt: 'd' });
    await publish(EVENT_SIGNAL_RESOLVED, { kind: 'timer', ref: 't-1', outcome: 'fired' });
    for (const t of [c, d]) await tasks.transitionTask(ctx, t.id, 'running');
    const parkTimer = (taskId: string) => tasks.transitionTask(ctx, taskId, 'waiting', { waitingFor: { kind: 'timer', ref: 't-1' } });
    assert.equal((await parkTimer(c.id)).status, 'queued');
    assert.equal((await parkTimer(d.id)).status, 'waiting');
    await h.stop();
  });

  it('refuses context items that pose as the task prompt', async () => {
    const { h, ctx, tasks } = await bootWithSignaler();
    for (const item of [
      { id: 'prompt:task-x', source: 'user', tenantId: 't1', kind: 'note', content: 'spoof' },
      { id: 'innocent', source: 'user', tenantId: 't1', kind: 'prompt', content: 'spoof' },
    ]) {
      await assert.rejects(tasks.createTask(ctx, { prompt: 'p', contextItems: [item] }), /reserved for the task prompt/);
    }
    const ok = await tasks.createTask(ctx, { prompt: 'p', contextItems: [{ id: 'c1', source: 'user', tenantId: 't1', kind: 'note', content: 'fine' }] });
    assert.equal(ok.contextItems.length, 1);
    await h.stop();
  });

  it('a halt of pending work leaves alone a task that started running after it was read', async () => {
    let armed: { taskId: string; atGet: number; gets: number } | undefined;
    const store = hookedStore(async (raw, tenantId, collection, id, doc) => {
      if (!armed || collection !== 'tasks' || id !== armed.taskId || !doc) return;
      if (++armed.gets !== armed.atGet) return;
      armed = undefined;
      // Another worker starts the task between the halt's read and its write.
      await raw.commit({
        tenantId,
        writes: [{ kind: 'put', collection, id, data: { ...(doc.data as object), status: 'running' }, expectedVersion: doc.version }],
      });
    });
    const { h, ctx, tasks, publish } = await bootWithSignaler(store);
    // atGet 1: changed after the halt's re-check (its transition reads `running`);
    // atGet 2: changed after the transition's own read (its commit conflicts).
    for (const atGet of [1, 2]) {
      const racing = await tasks.createTask(ctx, { prompt: `racing ${atGet}` });
      const idle = await tasks.createTask(ctx, { prompt: `idle ${atGet}` });
      armed = { taskId: racing.id, atGet, gets: 0 };
      await publish(EVENT_KILL_SWITCH_CHANGED, { enabled: true, reason: 'stop' });
      assert.equal(armed, undefined, `the race happened (atGet ${atGet})`);
      assert.equal((await tasks.getTask(ctx, racing.id))?.status, 'running', `atGet ${atGet}`);
      assert.equal((await tasks.getTask(ctx, idle.id))?.status, 'halted', `atGet ${atGet}`);
    }
    await h.stop();
  });

  it('allows reconciling tasks to transition to queued or halted and clears stale haltCode on resume', async () => {
    const { h, ctx, tasks } = await bootWithSignaler();
    const t = await tasks.createTask(ctx, { prompt: 'reconcile flow' });
    await tasks.transitionTask(ctx, t.id, 'running');
    const rec = await tasks.transitionTask(ctx, t.id, 'reconciling', {
      haltCode: 'COMPLETION_NEEDS_RECONCILIATION',
      haltReason: 'op unknown',
    });
    assert.equal(rec.status, 'reconciling');
    assert.equal(rec.haltCode, 'COMPLETION_NEEDS_RECONCILIATION');

    const requeued = await tasks.transitionTask(ctx, t.id, 'queued');
    assert.equal(requeued.status, 'queued');
    assert.equal(requeued.haltCode, undefined);
    assert.equal(requeued.haltReason, undefined);

    await tasks.transitionTask(ctx, t.id, 'running');
    await tasks.transitionTask(ctx, t.id, 'reconciling', { haltCode: 'COMPLETION_NEEDS_RECONCILIATION' });
    const halted = await tasks.transitionTask(ctx, t.id, 'halted', { haltCode: 'KILL_SWITCH_ACTIVE' });
    assert.equal(halted.status, 'halted');
    assert.equal(halted.haltCode, 'KILL_SWITCH_ACTIVE');
    await h.stop();
  });

  it('pruneTasks deletes old terminal tasks and their runs/checkpoints per tenant while preserving active and recent tasks', async () => {
    const { h, ctx, tasks } = await bootWithSignaler();
    const otherCtx = h.kernel.createContext({ tenantId: 't2' });
    tasks.registerExecutor(async (runCtx, task, run) => {
      await tasks.saveCheckpoint(runCtx, run.id, { step: 1, tainted: false, executorState: { msg: 'done' } });
      const done = await tasks.completeTask(runCtx, task.id, { output: `ok:${task.prompt}` });
      return done.task;
    });

    // Old completed task (with run/checkpoint), old failed task, old active queued task, old active running task, and another tenant's old completed task
    const oldCompleted = await tasks.createTask(ctx, { prompt: 'old completed' });
    await tasks.runTask(ctx, oldCompleted.id);
    const oldRun = await tasks.getLatestRunForTask(ctx, oldCompleted.id);
    assert.ok(oldRun);

    const oldFailed = await tasks.createTask(ctx, { prompt: 'old failed' });
    await tasks.transitionTask(ctx, oldFailed.id, 'failed', { haltCode: 'BOOM' });

    const oldQueued = await tasks.createTask(ctx, { prompt: 'old still queued' });
    const oldRunning = await tasks.createTask(ctx, { prompt: 'old still running' });
    await tasks.transitionTask(ctx, oldRunning.id, 'running');

    const otherTenantDone = await tasks.createTask(otherCtx, { prompt: 't2 completed' });
    await tasks.runTask(otherCtx, otherTenantDone.id);

    // Advance 10 days; create a recent completed task
    h.clock.advance(10 * 24 * 60 * 60 * 1000);
    const recentCompleted = await tasks.createTask(ctx, { prompt: 'recent completed' });
    await tasks.runTask(ctx, recentCompleted.id);

    const res = await tasks.pruneTasks!(ctx, { olderThanDays: 5 });
    assert.equal(res.removedTasks, 2);
    assert.equal(res.removedRuns, 1);
    assert.equal(res.keptTasks, 3); // oldQueued, oldRunning, recentCompleted

    // Pruned tasks and runs are gone
    assert.equal(await tasks.getTask(ctx, oldCompleted.id), undefined);
    assert.equal(await tasks.getRun(ctx, oldRun.id), undefined);
    assert.equal(await tasks.getTask(ctx, oldFailed.id), undefined);

    // Active and recent tasks are untouched
    assert.equal((await tasks.getTask(ctx, oldQueued.id))?.status, 'queued');
    assert.equal((await tasks.getTask(ctx, oldRunning.id))?.status, 'running');
    assert.equal((await tasks.getTask(ctx, recentCompleted.id))?.status, 'completed');

    // Other tenant's completed task is untouched
    assert.equal((await tasks.getTask(otherCtx, otherTenantDone.id))?.status, 'completed');

    // Invalid cutoff inputs are rejected
    await assert.rejects(() => tasks.pruneTasks!(ctx, {}), /requires either/);
    await assert.rejects(() => tasks.pruneTasks!(ctx, { olderThanDays: -1 }), /non-negative/);
    await assert.rejects(() => tasks.pruneTasks!(ctx, { beforeIso: 'not-a-date' }), /Invalid beforeIso/);
    await assert.rejects(() => tasks.pruneTasks!(ctx, { olderThanDays: 1, beforeIso: ctx.nowIso() }), /not both/);
    await h.stop();
  });
});

describe('@neusym/kit-tasks listTasks cost', () => {
  it('reads a page of tasks per call, not every task of the tenant, and pages with afterId', async () => {
    const counter = { docsRead: 0 };
    const countingStore: DriverDefinition = {
      ...memoryStoreDriver,
      async create(env, config) {
        const inner = (await memoryStoreDriver.create(env, config)) as StoreSlot;
        return new Proxy(inner, {
          get(target, prop, receiver) {
            const value = Reflect.get(target, prop, receiver) as unknown;
            if (typeof value !== 'function') return value;
            const bound = (value as (...args: unknown[]) => unknown).bind(target);
            if (prop !== 'query') return bound;
            return async (...args: unknown[]) => {
              const docs = (await bound(...args)) as readonly unknown[];
              if (args[1] === 'tasks') counter.docsRead += docs.length;
              return docs;
            };
          },
        });
      },
    };
    const h = await bootKitInIsolation(tasksKit, {
      driverDefinitions: new Map<string, DriverDefinition>([...drivers(), ['store', countingStore]]),
    });
    try {
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'u1' });
      const created: string[] = [];
      for (let i = 0; i < 40; i++) {
        const t = await tasks.createTask(ctx, { prompt: `p${i}`, ...(i % 2 === 0 ? { goalId: 'g1' } : {}) });
        created.push(t.id);
      }
      const newestFirst = [...created].sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
      await tasks.transitionTask(ctx, newestFirst[0]!, 'failed');

      counter.docsRead = 0;
      const page1 = await tasks.listTasks!(ctx, { limit: 5 });
      assert.deepEqual(page1.map((t) => t.id), newestFirst.slice(0, 5));
      assert.ok(counter.docsRead <= 10, `first page read ${counter.docsRead} tasks`);

      counter.docsRead = 0;
      const page2 = await tasks.listTasks!(ctx, { limit: 5, afterId: page1[4]!.id });
      assert.deepEqual(page2.map((t) => t.id), newestFirst.slice(5, 10));
      assert.ok(counter.docsRead <= 10, `second page read ${counter.docsRead} tasks`);

      // Filters still apply, on top of the index the call reads.
      const goalTasks = await tasks.listTasks!(ctx, { goalId: 'g1', limit: 3 });
      assert.deepEqual(
        goalTasks.map((t) => t.id),
        newestFirst.filter((id) => created.indexOf(id) % 2 === 0).slice(0, 3)
      );
      const queued = await tasks.listTasks!(ctx, { status: 'queued', limit: 2 });
      assert.deepEqual(queued.map((t) => t.id), newestFirst.slice(1, 3));
      const failed = await tasks.listTasks!(ctx, { status: 'failed' });
      assert.deepEqual(failed.map((t) => t.id), [newestFirst[0]]);
      assert.equal((await tasks.listTasks!(ctx, { limit: 500 })).length, 40);
    } finally {
      await h.stop();
    }
  });
});

/** A kit that holds tasks@1, so a test can call the port as a kit would. */
function portHolderKit(capture: (h: RuntimeHandles) => void): KitDefinition {
  return {
    manifest: {
      id: 'port-holder',
      version: '0.1.0',
      needs: { minLevel: 'review' },
      provides: [],
      requires: [TASKS_PORT],
      optional: [],
      owns: [],
      collections: [],
      runs: [],
      contributes: [],
      events: { publishes: [], listens: [] },
      configSchema: EMPTY_CONFIG_SCHEMA,
    },
    create(handles) {
      capture(handles);
      return {};
    },
  };
}

describe('@neusym/kit-tasks resolveExternalSignal (the host wakes a task from outside)', () => {
  const boot = async () => {
    let holder!: RuntimeHandles;
    const h = await bootKitInIsolation(tasksKit, {
      driverDefinitions: new Map<string, DriverDefinition>([
        ['store', memoryStoreDriver],
        ['bus', inprocBusDriver],
      ]),
      extraKits: [portHolderKit((x) => (holder = x))],
    });
    const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'operator-1' });
    const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
    const parked = async (ref: string) => {
      const task = await tasks.createTask(ctx, { prompt: `waits on ${ref}` });
      await tasks.transitionTask(ctx, task.id, 'running');
      return tasks.transitionTask(ctx, task.id, 'waiting', { waitingFor: { kind: 'external.checks', ref } });
    };
    const resolvedEvents = async () => (await h.kernel.readEvents('t1', { types: [EVENT_SIGNAL_RESOLVED] })).length;
    return { h, ctx, tasks, holder, parked, resolvedEvents };
  };

  it('wakes the tasks waiting on the signal once per resolution id, with no outcome', async () => {
    const { h, ctx, tasks, parked, resolvedEvents } = await boot();
    try {
      const a = await parked('repo@sha-1');
      const b = await parked('repo@sha-1');
      const other = await parked('repo@sha-2');
      const first = await tasks.resolveExternalSignal!(ctx, { kind: 'external.checks', ref: 'repo@sha-1', resolutionId: 'delivery-1' });
      assert.equal(first.duplicate, false);
      await h.kernel.drainEvents('t1');
      for (const id of [a.id, b.id]) {
        const woken = await tasks.getTask(ctx, id);
        assert.equal(woken?.status, 'queued');
        assert.equal(woken?.signal?.kind, 'external.checks');
        assert.equal(woken?.signal?.outcome, undefined);
        assert.equal(woken?.signal?.resolvedBy, 'operator-1');
      }
      assert.equal((await tasks.getTask(ctx, other.id))?.status, 'waiting');

      // The same delivery again publishes nothing.
      const before = await resolvedEvents();
      const again = await tasks.resolveExternalSignal!(ctx, { kind: 'external.checks', ref: 'repo@sha-1', resolutionId: 'delivery-1' });
      assert.equal(again.duplicate, true);
      await h.kernel.drainEvents('t1');
      assert.equal(await resolvedEvents(), before);

      // The same resolution id for another signal is refused.
      await assert.rejects(
        tasks.resolveExternalSignal!(ctx, { kind: 'external.checks', ref: 'repo@sha-2', resolutionId: 'delivery-1' }),
        { code: CODE_SIGNAL_RESOLUTION_MISMATCH }
      );
      assert.equal((await tasks.getTask(ctx, other.id))?.status, 'waiting');
    } finally {
      await h.stop();
    }
  });

  it('wakes only the named task when the resolution names one', async () => {
    const { h, ctx, tasks, parked } = await boot();
    try {
      const a = await parked('repo@sha-3');
      const b = await parked('repo@sha-3');
      await tasks.resolveExternalSignal!(ctx, { kind: 'external.checks', ref: 'repo@sha-3', resolutionId: 'd-3', taskId: b.id });
      await h.kernel.drainEvents('t1');
      assert.equal((await tasks.getTask(ctx, a.id))?.status, 'waiting');
      assert.equal((await tasks.getTask(ctx, b.id))?.status, 'queued');
    } finally {
      await h.stop();
    }
  });

  it("refuses a kit's own kinds, malformed input and any kit as caller", async () => {
    const { h, ctx, tasks, holder, resolvedEvents } = await boot();
    try {
      for (const kind of ['approval', 'review', 'timer', 'delegation', 'operation', 'externalchecks']) {
        await assert.rejects(tasks.resolveExternalSignal!(ctx, { kind, ref: 'x', resolutionId: `r-${kind}` }), {
          code: CODE_SIGNAL_KIND_RESERVED,
        });
      }
      for (const input of [
        { kind: 'external.Checks', ref: 'x', resolutionId: 'r1' },
        { kind: 'external.checks', ref: 'has space', resolutionId: 'r2' },
        { kind: 'external.checks', ref: '', resolutionId: 'r3' },
        { kind: 'external.checks', ref: 'x', resolutionId: 'bad id' },
        { kind: 'external.checks', ref: 'x', resolutionId: 'r4', taskId: '' },
      ]) {
        await assert.rejects(tasks.resolveExternalSignal!(ctx, input), { code: CODE_INVALID_SIGNAL }, JSON.stringify(input));
      }
      const viaKit = holder.requirePort<TasksPort>(TASKS_PORT);
      await assert.rejects(
        viaKit.resolveExternalSignal!(ctx, { kind: 'external.checks', ref: 'x', resolutionId: 'r5' }),
        { code: CODE_EXTERNAL_SIGNAL_HOST_ONLY }
      );
      assert.equal(await resolvedEvents(), 0);
    } finally {
      await h.stop();
    }
  });
});
