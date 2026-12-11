import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { POINT_ACTION_AUTHORIZE } from '@neusym/contract-tools';
import { EVENT_MODEL_CALLED, POINT_HARNESS_STEP } from '@neusym/contract-executor';
import { BUDGET_PORT, buildBudgetContractCases, modelCallAllowance, type BudgetPort } from '@neusym/contract-budget';
import { POINT_DELEGATION_SPAWN } from '@neusym/contract-delegation';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import memoryStoreDriver from '@neusym/driver-store-memory';
import { EVENT_TASK_CHANGED, TASKS_PORT, type RunRecord, type TasksPort } from '@neusym/contract-tasks';
import { EMPTY_CONFIG_SCHEMA, type DriverDefinition, type KitDefinition, type StoreSlot } from '@neusym/sdk';
import { bootKitInIsolation, FakeClock } from '@neusym/testkit';
import budgetKit from '../src/index.js';

/** A kit that asks for `port` and keeps the facade the kernel hands it. */
function probeKit(port: string, keep: (facade: unknown) => void): KitDefinition {
  return {
    manifest: {
      id: 'probe-consumer',
      version: '0.1.0',
      needs: { minLevel: 'review' },
      provides: [],
      requires: [port],
      optional: [],
      owns: [],
      collections: [],
      runs: [],
      contributes: [],
      events: { publishes: [], listens: [] },
      configSchema: EMPTY_CONFIG_SCHEMA,
    },
    create(handles) {
      keep(handles.requirePort(port));
      return {};
    },
  };
}

function drivers(): Map<string, DriverDefinition> {
  return new Map<string, DriverDefinition>([
    ['store', memoryStoreDriver],
    ['bus', inprocBusDriver],
  ]);
}

/** The memory store driver, calling `afterGet` after every `get` (to commit a concurrent write in between). */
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

describe('@neusym/kit-budget (standalone + budget@1 contract suite)', () => {
  for (const tc of buildBudgetContractCases(async () => {
    const h = await bootKitInIsolation(budgetKit, { driverDefinitions: drivers() });
    return {
      budget: h.kernel.requirePort<BudgetPort>(BUDGET_PORT),
      ctx: h.kernel.createContext({ tenantId: 't1' }),
      otherTenantCtx: h.kernel.createContext({ tenantId: 't2' }),
      cleanup: () => h.stop(),
    };
  })) {
    it(`contract: ${tc.name}`, () => tc.run());
  }

  it('hands kits setScopeBudget but never setKillSwitch, which only the host throws (hostMembers)', async () => {
    let facade: BudgetPort | undefined;
    const h = await bootKitInIsolation(budgetKit, {
      driverDefinitions: drivers(),
      extraKits: [probeKit(BUDGET_PORT, (p) => (facade = p as BudgetPort))],
    });
    try {
      assert.equal(facade?.setKillSwitch, undefined);
      // evals sets the budget of the scope its trial runs in.
      assert.equal(typeof facade?.setScopeBudget, 'function');
      assert.equal(typeof h.kernel.requirePort<BudgetPort>(BUDGET_PORT).setKillSwitch, 'function');
    } finally {
      await h.stop();
    }
  });

  it('enforces step/action/delegation budgets, kill switch, and idempotent model.called accounting', async () => {
    const h = await bootKitInIsolation(budgetKit, { driverDefinitions: drivers() });
    const budget = h.kernel.requirePort<BudgetPort>(BUDGET_PORT);
    const ctx = h.kernel.createContext({ tenantId: 't1', taskId: 'task-1' });
    await budget.setScopeBudget(ctx, 'task-1', { maxSteps: 1, maxActions: 1, maxTokens: 100 });

    // First step allowed and commits reservation atomically
    const step1 = await h.kernel.runGuards(POINT_HARNESS_STEP, ctx, { taskId: 'task-1', step: 0 });
    assert.equal(step1.decision, 'allow');
    assert.equal(step1.committed, true);

    // Second step denied
    const step2 = await h.kernel.runGuards(POINT_HARNESS_STEP, ctx, { taskId: 'task-1', step: 1 });
    assert.equal(step2.decision, 'deny');
    assert.equal(step2.code, 'BUDGET_STEPS_EXCEEDED');

    // Delegation blocked once step budget is exhausted
    const deleg = await h.kernel.runGuards(POINT_DELEGATION_SPAWN, ctx, { taskId: 'task-1' });
    assert.equal(deleg.decision, 'deny');
    assert.equal(deleg.code, 'BUDGET_EXCEEDED');

    // Action budget enforces maxActions
    const act1 = await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, { toolName: 'r', effect: 'read', args: {} });
    assert.equal(act1.decision, 'allow');
    const act2 = await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, { toolName: 'r', effect: 'read', args: {} });
    assert.equal(act2.decision, 'deny');
    assert.equal(act2.code, 'BUDGET_ACTIONS_EXCEEDED');

    // model.called event updates tokens and emits budget.exceeded
    await h.store.commit({
      tenantId: 't1',
      events: [
        {
          id: 'ev-m1',
          type: EVENT_MODEL_CALLED,
          source: 'test',
          traceId: ctx.traceId,
          payload: { taskId: 'task-1', modelId: 'm', inputTokens: 80, outputTokens: 30, costUsd: 0.01 },
        },
      ],
    });
    await h.kernel.drainEvents('t1');
    const updated = await budget.getScopeBudget(ctx, 'task-1');
    assert.equal(updated?.usedTokens, 110);

    await h.stop();
  });

  it('reserves each step\'s tokens, so concurrent runs on one scope never spend past its limit together', async () => {
    const h = await bootKitInIsolation(budgetKit, { driverDefinitions: drivers() });
    const budget = h.kernel.requirePort<BudgetPort>(BUDGET_PORT);
    const base = h.kernel.createContext({ tenantId: 't1' });
    const runA = { ...base, taskId: 'task-a', runId: 'run-a' };
    const runB = { ...base, taskId: 'task-b', runId: 'run-b' };
    await budget.setScopeBudget(base, 'goal-1', { maxTokens: 1_000 });
    const step = (ctx: typeof base, n: number) => h.kernel.runGuards(POINT_HARNESS_STEP, ctx, { goalId: 'goal-1', step: n });
    const allowance = async (runId: string, n: number) => modelCallAllowance((await budget.getScopeBudget(base, 'goal-1'))!, runId, n);

    // Both runs pass their step checks before either model call returns: the first reserves what is
    // left, and the second is refused instead of being handed the same 1000 tokens.
    assert.equal((await step(runA, 0)).decision, 'allow');
    assert.equal(await allowance('run-a', 0), 1_000);
    const refused = await step(runB, 0);
    assert.equal(refused.decision, 'deny');
    assert.equal(refused.code, 'TOKENS_RESERVED');

    // Run A's call spends 300 of them: the charge settles its reservation, and run B gets the rest.
    const afterA = await budget.recordModelUsage(runA, 'goal-1', { inputTokens: 0, outputTokens: 300, costUsd: 0 }, 'a-1');
    assert.deepEqual([afterA?.usedTokens, afterA?.reservations], [300, undefined]);
    assert.equal((await step(runB, 0)).decision, 'allow');
    assert.equal(await allowance('run-b', 0), 700);
    // Run A's next step may only use what run B has not reserved.
    assert.equal((await step(runA, 1)).code, 'TOKENS_RESERVED');

    // The model.called event can arrive before the synchronous charge: the call is counted once, and
    // the charge still frees run B's reservation.
    await h.store.commit({
      tenantId: 't1',
      events: [
        {
          id: 'ev-b1',
          type: EVENT_MODEL_CALLED,
          source: 'test',
          traceId: base.traceId,
          payload: { goalId: 'goal-1', runId: 'run-b', step: 0, usageKey: 'b-1', modelId: 'm', inputTokens: 0, outputTokens: 200, costUsd: 0 },
        },
      ],
    });
    await h.kernel.drainEvents('t1');
    assert.equal(Object.keys((await budget.getScopeBudget(base, 'goal-1'))!.reservations ?? {}).length, 1);
    const afterB = await budget.recordModelUsage(runB, 'goal-1', { inputTokens: 0, outputTokens: 200, costUsd: 0 }, 'b-1');
    assert.deepEqual([afterB?.usedTokens, afterB?.reservations], [500, undefined]);

    // A call that fails frees what its step reserved.
    assert.equal((await step(runA, 1)).decision, 'allow');
    assert.equal(await allowance('run-a', 1), 500);
    await budget.releaseTokenReservation(runA, 'goal-1');
    assert.equal((await budget.getScopeBudget(base, 'goal-1'))!.reservations, undefined);

    // A reservation that is never freed (its process died mid-call) lapses after the configured time.
    assert.equal((await step(runA, 2)).decision, 'allow');
    assert.equal((await step(runB, 1)).code, 'TOKENS_RESERVED');
    h.clock.advance(900_000);
    assert.equal((await step(runB, 1)).decision, 'allow');
    assert.equal(await allowance('run-b', 1), 500);
    await h.stop();
  });

  it('§7 #13: reserves a call\'s estimated input with its output cap, so both together fit maxTokens', async () => {
    const h = await bootKitInIsolation(budgetKit, { driverDefinitions: drivers() });
    try {
      const budget = h.kernel.requirePort<BudgetPort>(BUDGET_PORT);
      const base = h.kernel.createContext({ tenantId: 't1' });
      const runA = { ...base, taskId: 'task-a', runId: 'run-a' };
      await budget.setScopeBudget(base, 'g-in', { maxTokens: 1_000 });
      const step = (n: number, estimatedInputTokens: number) =>
        h.kernel.runGuards(POINT_HARNESS_STEP, runA, { goalId: 'g-in', step: n, estimatedInputTokens });

      // 300 input tokens are expected: the call may write the other 700, and together they fill the scope exactly.
      assert.equal((await step(0, 300)).decision, 'allow');
      const ledger = (await budget.getScopeBudget(base, 'g-in'))!;
      assert.deepEqual(ledger.reservations?.['run-a'], { tokens: 1_000, inputTokens: 300, step: 0, reservedAtMs: base.nowMs() });
      assert.equal(modelCallAllowance(ledger, 'run-a', 0), 700);

      // The call read 250 and wrote all 700 it was allowed: the scope is not overshot.
      const after = await budget.recordModelUsage(runA, 'g-in', { inputTokens: 250, outputTokens: 700, costUsd: 0 }, 'a-0');
      assert.deepEqual([after?.usedTokens, after?.reservations], [950, undefined]);

      // 50 left: an input of 49 leaves one output token, an input of 50 leaves none.
      assert.equal((await step(1, 49)).decision, 'allow');
      assert.equal(modelCallAllowance((await budget.getScopeBudget(base, 'g-in'))!, 'run-a', 1), 1);
      const none = await step(2, 50);
      assert.deepEqual([none.decision, none.code], ['deny', 'BUDGET_TOKENS_EXCEEDED']);
    } finally {
      await h.stop();
    }
  });

  it('§7 #13: a call whose estimated input alone exceeds what is left is refused for good, not requeued', async () => {
    const h = await bootKitInIsolation(budgetKit, { driverDefinitions: drivers() });
    try {
      const budget = h.kernel.requirePort<BudgetPort>(BUDGET_PORT);
      const base = h.kernel.createContext({ tenantId: 't1' });
      const runA = { ...base, taskId: 'task-a', runId: 'run-a' };
      const runB = { ...base, taskId: 'task-b', runId: 'run-b' };
      await budget.setScopeBudget(base, 'g-big', { maxTokens: 1_000 });
      await budget.recordModelUsage(base, 'g-big', { inputTokens: 600, outputTokens: 200, costUsd: 0 }, 'earlier');

      // 200 are left, so a call expected to read 250 cannot fit whatever else happens: halting now
      // spends nothing, where requeueing would wait for tokens that never come.
      const alone = await h.kernel.runGuards(POINT_HARNESS_STEP, runA, { goalId: 'g-big', step: 0, estimatedInputTokens: 250 });
      assert.deepEqual([alone.decision, alone.code], ['deny', 'BUDGET_TOKENS_EXCEEDED']);
      assert.equal((await budget.getScopeBudget(base, 'g-big'))!.reservations, undefined);

      // Also while another run holds the rest: that run's reservation is not what is missing.
      assert.equal((await h.kernel.runGuards(POINT_HARNESS_STEP, runB, { goalId: 'g-big', step: 0, estimatedInputTokens: 20 })).decision, 'allow');
      const behind = await h.kernel.runGuards(POINT_HARNESS_STEP, runA, { goalId: 'g-big', step: 0, estimatedInputTokens: 250 });
      assert.deepEqual([behind.decision, behind.code], ['deny', 'BUDGET_TOKENS_EXCEEDED']);
      // A call that would fit once run B's settles is only held back.
      const held = await h.kernel.runGuards(POINT_HARNESS_STEP, runA, { goalId: 'g-big', step: 0, estimatedInputTokens: 100 });
      assert.deepEqual([held.decision, held.code], ['deny', 'TOKENS_RESERVED']);
    } finally {
      await h.stop();
    }
  });

  it('§7 #13: a second run is held back by the input the first run reserved, not only by its output', async () => {
    const h = await bootKitInIsolation(budgetKit, { driverDefinitions: drivers(), kitConfig: { maxTokensPerCall: 600 } });
    try {
      const budget = h.kernel.requirePort<BudgetPort>(BUDGET_PORT);
      const base = h.kernel.createContext({ tenantId: 't1' });
      const runA = { ...base, taskId: 'task-a', runId: 'run-a' };
      const runB = { ...base, taskId: 'task-b', runId: 'run-b' };
      await budget.setScopeBudget(base, 'g-two', { maxTokens: 1_000 });
      const step = (ctx: typeof runA, estimatedInputTokens: number) =>
        h.kernel.runGuards(POINT_HARNESS_STEP, ctx, { goalId: 'g-two', step: 0, estimatedInputTokens });

      // Run A reserves its 300 input and a 600 output slice: 900 of the 1000.
      assert.equal((await step(runA, 300)).decision, 'allow');
      const ledger = (await budget.getScopeBudget(base, 'g-two'))!;
      assert.deepEqual([ledger.reservations?.['run-a']?.tokens, modelCallAllowance(ledger, 'run-a', 0)], [900, 600]);

      // Run B's 100 input tokens do not fit beside them, though they would on an idle scope.
      const refused = await step(runB, 100);
      assert.deepEqual([refused.decision, refused.code], ['deny', 'TOKENS_RESERVED']);
      // A smaller call fits in what is left, its output capped at it.
      assert.equal((await step(runB, 60)).decision, 'allow');
      assert.equal(modelCallAllowance((await budget.getScopeBudget(base, 'g-two'))!, 'run-b', 0), 40);
    } finally {
      await h.stop();
    }
  });

  it('§7 #13: with known prices a call reserves its cost, which caps its output and holds back a concurrent run', async () => {
    const h = await bootKitInIsolation(budgetKit, { driverDefinitions: drivers() });
    try {
      const budget = h.kernel.requirePort<BudgetPort>(BUDGET_PORT);
      const base = h.kernel.createContext({ tenantId: 't1' });
      const runA = { ...base, taskId: 'task-a', runId: 'run-a' };
      const runB = { ...base, taskId: 'task-b', runId: 'run-b' };
      // $10 per million input tokens and $20 per million output tokens.
      const modelPrices = { inputUsdPerToken: 0.00001, outputUsdPerToken: 0.00002 };
      await budget.setScopeBudget(base, 'g-cost', { maxCostUsd: 0.01 });
      const step = (ctx: typeof runA, n: number, estimatedInputTokens: number, prices = modelPrices) =>
        h.kernel.runGuards(POINT_HARNESS_STEP, ctx, { goalId: 'g-cost', step: n, estimatedInputTokens, modelPrices: prices });

      // 200 input tokens cost $0.002; the $0.008 left buys 400 output tokens.
      assert.equal((await step(runA, 0, 200)).decision, 'allow');
      const ledger = (await budget.getScopeBudget(base, 'g-cost'))!;
      const own = ledger.reservations?.['run-a'];
      assert.deepEqual([own?.tokens, own?.inputTokens, modelCallAllowance(ledger, 'run-a', 0)], [600, 200, 400]);
      assert.ok(Math.abs(own!.costUsd! - 0.01) < 1e-12);

      // Run B could pay for its call on an idle scope, but run A holds all the money.
      const held = await step(runB, 0, 10);
      assert.deepEqual([held.decision, held.code], ['deny', 'TOKENS_RESERVED']);

      // Run A spent $0.006: run B may now spend the $0.004 left, 10 input tokens and 195 output tokens.
      await budget.recordModelUsage(runA, 'g-cost', { inputTokens: 200, outputTokens: 200, costUsd: 0.006 }, 'a-0');
      assert.equal((await step(runB, 0, 10)).decision, 'allow');
      assert.equal(modelCallAllowance((await budget.getScopeBudget(base, 'g-cost'))!, 'run-b', 0), 195);
      await budget.releaseTokenReservation(runB, 'g-cost');

      // A call whose input alone costs more than what is left halts: no other run's money is missing.
      const priced = await step(runA, 1, 500);
      assert.deepEqual([priced.decision, priced.code], ['deny', 'BUDGET_COST_EXCEEDED']);

      // With maxTokens as well, the output cap is the smaller of the two.
      await budget.setScopeBudget(base, 'g-cost', { maxCostUsd: 0.01, maxTokens: 500 });
      assert.equal((await step(runA, 1, 10)).decision, 'allow');
      assert.equal(modelCallAllowance((await budget.getScopeBudget(base, 'g-cost'))!, 'run-a', 1), 90);
    } finally {
      await h.stop();
    }
  });

  it('§7 #13: without the model\'s prices no cost is reserved, as before', async () => {
    const h = await bootKitInIsolation(budgetKit, { driverDefinitions: drivers() });
    try {
      const budget = h.kernel.requirePort<BudgetPort>(BUDGET_PORT);
      const base = h.kernel.createContext({ tenantId: 't1' });
      const runA = { ...base, taskId: 'task-a', runId: 'run-a' };
      const runB = { ...base, taskId: 'task-b', runId: 'run-b' };
      await budget.setScopeBudget(base, 'g-unpriced', { maxCostUsd: 0.01 });
      const step = (ctx: typeof runA) =>
        h.kernel.runGuards(POINT_HARNESS_STEP, ctx, { goalId: 'g-unpriced', step: 0, estimatedInputTokens: 200 });
      assert.equal((await step(runA)).decision, 'allow');
      assert.equal((await step(runB)).decision, 'allow');
      const ledger = (await budget.getScopeBudget(base, 'g-unpriced'))!;
      assert.equal(ledger.reservations, undefined);
      assert.equal(modelCallAllowance(ledger, 'run-a', 0), undefined);

      // A token limit still reserves tokens, with no cost on the reservation.
      await budget.setScopeBudget(base, 'g-unpriced', { maxCostUsd: 0.01, maxTokens: 1_000 });
      assert.equal((await h.kernel.runGuards(POINT_HARNESS_STEP, runA, { goalId: 'g-unpriced', step: 1, estimatedInputTokens: 200 })).decision, 'allow');
      const reserved = (await budget.getScopeBudget(base, 'g-unpriced'))!.reservations?.['run-a'];
      assert.deepEqual([reserved?.tokens, reserved?.inputTokens, reserved?.costUsd], [1_000, 200, undefined]);
    } finally {
      await h.stop();
    }
  });

  it('refuses a step on a model with no known price when the scope caps cost, and only then', async () => {
    const h = await bootKitInIsolation(budgetKit, { driverDefinitions: drivers() });
    try {
      const budget = h.kernel.requirePort<BudgetPort>(BUDGET_PORT);
      const base = h.kernel.createContext({ tenantId: 't1' });
      const run = { ...base, taskId: 'task-a', runId: 'run-a' };
      const step = (goalId: string, ctx = run) =>
        h.kernel.runGuards(POINT_HARNESS_STEP, ctx, { goalId, step: 0, estimatedInputTokens: 100, modelUnpriced: true });

      // Its calls would be recorded at $0, so the cap could never stop them.
      await budget.setScopeBudget(base, 'g-capped', { maxCostUsd: 1 });
      const refused = await step('g-capped');
      assert.deepEqual([refused.decision, refused.code], ['deny', 'BUDGET_COST_UNPRICED']);
      // No cost cap: nothing to hold the call to, and it runs as before.
      await budget.setScopeBudget(base, 'g-tokens', { maxTokens: 1_000 });
      assert.equal((await step('g-tokens')).decision, 'allow');
      // Replays and simulations spend no live money.
      const shadow = h.kernel.createContext({ tenantId: 't1', mode: 'shadow' });
      assert.equal((await step('g-capped', { ...shadow, taskId: 'task-s', runId: 'run-s' })).decision, 'allow');
    } finally {
      await h.stop();
    }
  });

  it('refuses to spawn sub-tasks under the kill switch or once any limit of the scope is spent', async () => {
    const h = await bootKitInIsolation(budgetKit, { driverDefinitions: drivers() });
    const budget = h.kernel.requirePort<BudgetPort>(BUDGET_PORT);
    const ctx = h.kernel.createContext({ tenantId: 't1', taskId: 'parent' });
    const spawn = (scopeId: string) => h.kernel.runGuards(POINT_DELEGATION_SPAWN, ctx, { scopeId });

    assert.equal((await spawn('no-budget')).decision, 'allow');
    await budget.setKillSwitch(ctx, true, 'stop');
    const killed = await spawn('no-budget');
    assert.deepEqual([killed.decision, killed.code], ['deny', 'KILL_SWITCH_ACTIVE']);
    await budget.setKillSwitch(ctx, false);

    await budget.setScopeBudget(ctx, 'tokens', { maxTokens: 100 });
    assert.equal((await spawn('tokens')).decision, 'allow');
    await budget.recordModelUsage(ctx, 'tokens', { inputTokens: 60, outputTokens: 40, costUsd: 0 }, 'k1');
    assert.deepEqual([(await spawn('tokens')).decision, (await spawn('tokens')).code], ['deny', 'BUDGET_EXCEEDED']);

    await budget.setScopeBudget(ctx, 'actions', { maxActions: 1 });
    assert.equal((await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, { ...ctx, taskId: 'actions' }, { toolName: 'r', effect: 'read', args: {} })).decision, 'allow');
    assert.equal((await spawn('actions')).code, 'BUDGET_EXCEEDED');
    await h.stop();
  });

  it('review #13: defaultLimits cap a scope nobody set a budget for, such as timer-resumed work', async () => {
    const h = await bootKitInIsolation(budgetKit, {
      driverDefinitions: drivers(),
      kitConfig: { defaultLimits: { maxSteps: 2, maxActions: 1 } },
    });
    try {
      const budget = h.kernel.requirePort<BudgetPort>(BUDGET_PORT);
      // A task a timer resumed: no actor, and no setScopeBudget call for its scope.
      const timerRun = { ...h.kernel.createContext({ tenantId: 't1' }), taskId: 't-timer', runId: 'r-timer' };
      const step = (n: number) => h.kernel.runGuards(POINT_HARNESS_STEP, timerRun, { taskId: 't-timer', step: n });
      const act = () => h.kernel.runGuards(POINT_ACTION_AUTHORIZE, timerRun, { toolName: 'w', effect: 'read', args: {} });

      assert.equal(await budget.getScopeBudget(timerRun, 't-timer'), undefined);
      assert.equal((await step(0)).decision, 'allow');
      assert.deepEqual((await budget.getScopeBudget(timerRun, 't-timer'))?.limits, { maxSteps: 2, maxActions: 1 });
      assert.equal((await step(1)).decision, 'allow');
      assert.equal((await step(2)).code, 'BUDGET_STEPS_EXCEEDED');
      assert.equal((await act()).decision, 'allow');
      assert.equal((await act()).code, 'BUDGET_ACTIONS_EXCEEDED');
    } finally {
      await h.stop();
    }

    // Without defaultLimits a scope with no ledger is still not limited.
    const open = await bootKitInIsolation(budgetKit, { driverDefinitions: drivers() });
    try {
      const run = { ...open.kernel.createContext({ tenantId: 't1' }), taskId: 't-open', runId: 'r-open' };
      for (let n = 0; n < 5; n++) {
        assert.equal((await open.kernel.runGuards(POINT_HARNESS_STEP, run, { taskId: 't-open', step: n })).decision, 'allow');
      }
    } finally {
      await open.stop();
    }
  });

  it('contract review #1: an empty goalId or scopeId does not switch the budget off', async () => {
    const h = await bootKitInIsolation(budgetKit, {
      driverDefinitions: drivers(),
      kitConfig: { defaultLimits: { maxSteps: 1 } },
    });
    try {
      const budget = h.kernel.requirePort<BudgetPort>(BUDGET_PORT);
      const run = { ...h.kernel.createContext({ tenantId: 't1' }), taskId: 't-blank', runId: 'r-blank' };
      const step = (n: number, over: Record<string, unknown>) =>
        h.kernel.runGuards(POINT_HARNESS_STEP, run, { taskId: 't-blank', step: n, ...over });

      // A blank goal id falls through to the task's own scope, which defaultLimits caps.
      assert.equal((await step(0, { goalId: '' })).decision, 'allow');
      assert.equal((await step(1, { goalId: '' })).code, 'BUDGET_STEPS_EXCEEDED');
      assert.equal((await budget.getScopeBudget(run, 't-blank'))?.usedSteps, 1);

      // A blank goal id in front of a budgeted explicit scope charges that scope.
      await budget.setScopeBudget(run, 'S', { maxSteps: 1 });
      assert.equal((await step(0, { goalId: '', scopeId: 'S' })).decision, 'allow');
      assert.equal((await step(1, { goalId: '', scopeId: 'S' })).code, 'BUDGET_STEPS_EXCEEDED');
      assert.equal((await budget.getScopeBudget(run, 'S'))?.usedSteps, 1);
    } finally {
      await h.stop();
    }
  });

  it('review #63: maxTokensPerCall caps each call on a budgeted scope that has no maxTokens', async () => {
    const h = await bootKitInIsolation(budgetKit, {
      driverDefinitions: drivers(),
      kitConfig: { maxTokensPerCall: 300 },
    });
    try {
      const budget = h.kernel.requirePort<BudgetPort>(BUDGET_PORT);
      const base = h.kernel.createContext({ tenantId: 't1' });
      const run = { ...base, taskId: 't-steps', runId: 'r-steps' };
      await budget.setScopeBudget(base, 't-steps', { maxSteps: 5 });
      assert.equal((await h.kernel.runGuards(POINT_HARNESS_STEP, run, { taskId: 't-steps', step: 0 })).decision, 'allow');
      const ledger = (await budget.getScopeBudget(base, 't-steps'))!;
      assert.equal(modelCallAllowance(ledger, 'r-steps', 0), 300);
      // Recording the call frees the reservation, as with a maxTokens scope.
      await budget.recordModelUsage(run, 't-steps', { inputTokens: 10, outputTokens: 120, costUsd: 0 }, 'k-1');
      assert.equal((await budget.getScopeBudget(base, 't-steps'))?.reservations, undefined);
    } finally {
      await h.stop();
    }
  });

  it('supports maxTokensPerCall slices for concurrent runs, validates limits, emits budget.exceeded on steps/actions, and skips 0-usage errors', async () => {
    const h = await bootKitInIsolation(budgetKit, {
      driverDefinitions: drivers(),
      kitConfig: { maxTokensPerCall: 400 },
    });
    const budget = h.kernel.requirePort<BudgetPort>(BUDGET_PORT);
    const base = h.kernel.createContext({ tenantId: 't1' });
    const runA = { ...base, taskId: 'ta', runId: 'ra' };
    const runB = { ...base, taskId: 'tb', runId: 'rb' };
    const runC = { ...base, taskId: 'tc', runId: 'rc' };

    await assert.rejects(() => budget.setScopeBudget(base, 'bad', { maxCostUsd: Number.NaN }), /finite non-negative/);
    await assert.rejects(() => budget.setScopeBudget(base, 'bad', { maxSteps: -1 }), /finite non-negative/);

    await budget.setScopeBudget(base, 'g-conc', { maxTokens: 1_000, maxSteps: 2 });
    // Two concurrent runs each reserve a 400-token slice; both proceed without halting each other.
    assert.equal((await h.kernel.runGuards(POINT_HARNESS_STEP, runA, { goalId: 'g-conc', step: 0 })).decision, 'allow');
    assert.equal((await h.kernel.runGuards(POINT_HARNESS_STEP, runB, { goalId: 'g-conc', step: 0 })).decision, 'allow');
    const ledger = (await budget.getScopeBudget(base, 'g-conc'))!;
    assert.equal(modelCallAllowance(ledger, 'ra', 0), 400);
    assert.equal(modelCallAllowance(ledger, 'rb', 0), 400);
    // Hitting maxSteps emitted budget.exceeded once.
    const exceededEvents = (await h.store.readEvents({ tenantId: 't1' })).filter((e) => e.type === 'budget.exceeded');
    assert.equal(exceededEvents.length, 1);
    assert.equal((await h.kernel.runGuards(POINT_HARNESS_STEP, runC, { goalId: 'g-conc', step: 0 })).code, 'BUDGET_STEPS_EXCEEDED');

    // A 0-token status:'error' model.called event does not mutate the ledger.
    const beforeDoc = await h.store.get('t1', 'budget_ledgers', 'g-conc');
    await h.store.commit({
      tenantId: 't1',
      events: [
        {
          id: 'ev-err-0',
          type: EVENT_MODEL_CALLED,
          source: 'test',
          traceId: base.traceId,
          payload: { goalId: 'g-conc', modelId: 'm', status: 'error', inputTokens: 0, outputTokens: 0, costUsd: 0 },
        },
      ],
    });
    await h.kernel.drainEvents('t1');
    const afterDoc = await h.store.get('t1', 'budget_ledgers', 'g-conc');
    assert.equal(afterDoc?.version, beforeDoc?.version);
    await h.stop();
  });
  it('setKillSwitch retries when another writer changes the switch between its read and its write', async () => {
    let raceOnce = true;
    const store = hookedStore(async (raw, tenantId, collection, id, doc) => {
      if (!raceOnce || collection !== 'budget_ledgers' || id !== '__kill_switch__') return;
      raceOnce = false;
      await raw.commit({
        tenantId,
        writes: [
          {
            kind: 'put',
            collection,
            id,
            data: { scopeId: id, enabled: false, reason: 'another operator' },
            expectedVersion: doc?.version ?? 0,
          },
        ],
      });
    });
    const h = await bootKitInIsolation(budgetKit, {
      driverDefinitions: new Map<string, DriverDefinition>([
        ['store', store],
        ['bus', inprocBusDriver],
      ]),
    });
    const budget = h.kernel.requirePort<BudgetPort>(BUDGET_PORT);
    const ctx = h.kernel.createContext({ tenantId: 't1' });
    await budget.setKillSwitch(ctx, true, 'incident');
    assert.equal(raceOnce, false, 'the concurrent write happened');
    assert.equal(await budget.isKillSwitchEnabled(ctx), true);
    const changes = (await h.store.readEvents({ tenantId: 't1' })).filter((e) => e.type === 'kill_switch.changed');
    assert.deepEqual(changes.map((e) => e.payload), [{ enabled: true, reason: 'incident' }]);
    await h.stop();
  });

  it("frees a run's reserved tokens when its task reaches a terminal state, not when it is requeued", async () => {
    const h = await bootKitInIsolation(budgetKit, { driverDefinitions: drivers() });
    const budget = h.kernel.requirePort<BudgetPort>(BUDGET_PORT);
    const base = h.kernel.createContext({ tenantId: 't1' });
    await budget.setScopeBudget(base, 'goal-r', { maxTokens: 1_000 });
    const runA = { ...base, taskId: 'task-a', runId: 'run-a' };
    assert.equal((await h.kernel.runGuards(POINT_HARNESS_STEP, runA, { goalId: 'goal-r', step: 0 })).decision, 'allow');
    const reserved = async () => Object.keys((await budget.getScopeBudget(base, 'goal-r'))!.reservations ?? {});
    assert.deepEqual(await reserved(), ['run-a']);

    const taskChanged = async (status: string) => {
      await h.store.commit({
        tenantId: 't1',
        events: [
          {
            type: EVENT_TASK_CHANGED,
            source: 'tasks',
            traceId: base.traceId,
            payload: { taskId: 'task-a', runId: 'run-a', goalId: 'goal-r', status },
          },
        ],
      });
      await h.kernel.drainEvents('t1');
    };
    await taskChanged('queued');
    assert.deepEqual(await reserved(), ['run-a']);
    await taskChanged('failed');
    assert.deepEqual(await reserved(), []);
    await h.stop();
  });

  it('charges action-budget and releases task reservations under shared task scopeId', async () => {
    const h = await bootKitInIsolation(budgetKit, { driverDefinitions: drivers() });
    const budget = h.kernel.requirePort<BudgetPort>(BUDGET_PORT);
    const base = h.kernel.createContext({ tenantId: 't1' });
    await budget.setScopeBudget(base, 'shared-scope', { maxActions: 1, maxTokens: 500 });

    const runCtx = { ...base, taskId: 'child-1', runId: 'run-child' };
    assert.equal(
      (await h.kernel.runGuards(POINT_HARNESS_STEP, runCtx, { taskId: 'child-1', scopeId: 'shared-scope', step: 0 })).decision,
      'allow'
    );
    assert.deepEqual(Object.keys((await budget.getScopeBudget(base, 'shared-scope'))!.reservations ?? {}), ['run-child']);

    const act1 = await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, runCtx, {
      toolName: 'read_item',
      effect: 'read',
      args: {},
      scopeId: 'shared-scope',
    });
    assert.equal(act1.decision, 'allow');
    const act2 = await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, runCtx, {
      toolName: 'read_item',
      effect: 'read',
      args: {},
      scopeId: 'shared-scope',
    });
    assert.equal(act2.decision, 'deny');
    assert.equal(act2.code, 'BUDGET_ACTIONS_EXCEEDED');

    await h.store.commit({
      tenantId: 't1',
      events: [
        {
          type: EVENT_TASK_CHANGED,
          source: 'tasks',
          traceId: base.traceId,
          payload: { taskId: 'child-1', runId: 'run-child', scopeId: 'shared-scope', status: 'completed' },
        },
      ],
    });
    await h.kernel.drainEvents('t1');
    assert.deepEqual(Object.keys((await budget.getScopeBudget(base, 'shared-scope'))!.reservations ?? {}), []);
    await h.stop();
  });

  it('enforces kill switch and existing limits in shadow/simulation modes without mutating live ledgers', async () => {
    const h = await bootKitInIsolation(budgetKit, { driverDefinitions: drivers() });
    const budget = h.kernel.requirePort<BudgetPort>(BUDGET_PORT);
    const live = h.kernel.createContext({ tenantId: 't1', mode: 'live' });
    await budget.setScopeBudget(live, 'scope-s', { maxSteps: 2, maxActions: 2, maxTokens: 100, maxCostUsd: 1 });

    const shadowRun = { ...live, mode: 'shadow' as const, taskId: 'task-s', runId: 'run-s' };
    const simRun = { ...live, mode: 'simulation' as const, taskId: 'task-sim', runId: 'run-sim' };

    assert.equal((await h.kernel.runGuards(POINT_HARNESS_STEP, shadowRun, { taskId: 'task-s', scopeId: 'scope-s', step: 0 })).decision, 'allow');
    assert.equal((await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, simRun, { toolName: 'read_item', effect: 'read', args: {}, scopeId: 'scope-s' })).decision, 'allow');
    assert.equal(await budget.recordModelUsage(shadowRun, 'scope-s', { inputTokens: 40, outputTokens: 20, costUsd: 0.25 }, 'k-shadow'), undefined);

    await h.store.commit({
      tenantId: 't1',
      events: [
        {
          type: EVENT_MODEL_CALLED,
          source: 'harness',
          mode: 'shadow',
          traceId: live.traceId,
          payload: { scopeId: 'scope-s', modelId: 'm', inputTokens: 50, outputTokens: 50, costUsd: 0.5, usageKey: 'k-shadow-ev' },
        },
      ],
    });
    await h.kernel.drainEvents('t1');

    const unchanged = (await budget.getScopeBudget(live, 'scope-s'))!;
    assert.equal(unchanged.usedSteps, 0);
    assert.equal(unchanged.usedActions, 0);
    assert.equal(unchanged.usedTokens, 0);
    assert.equal(unchanged.usedCostUsd, 0);
    assert.equal(unchanged.reservations, undefined);

    // Exhausted limits and kill switch still block shadow/simulation runs.
    await budget.setKillSwitch(live, true, 'halt');
    const killed = await h.kernel.runGuards(POINT_HARNESS_STEP, shadowRun, { taskId: 'task-s', scopeId: 'scope-s', step: 0 });
    assert.equal(killed.decision, 'deny');
    assert.equal(killed.code, 'KILL_SWITCH_ACTIVE');
    await budget.setKillSwitch(live, false);

    await budget.recordModelUsage(live, 'scope-s', { inputTokens: 80, outputTokens: 20, costUsd: 0.5 }, 'k-live');
    const exhausted = await h.kernel.runGuards(POINT_HARNESS_STEP, shadowRun, { taskId: 'task-s', scopeId: 'scope-s', step: 0 });
    assert.equal(exhausted.decision, 'deny');
    assert.equal(exhausted.code, 'BUDGET_TOKENS_EXCEEDED');

    await h.stop();
  });

  it('handles attempt reservations, expiry to uncertain, settlement overrun/dedupe, skipReservation, billingDelegated, and kill-switch hiding', async () => {
    const clock = new FakeClock(1_767_225_600_000);
    const runs = new Map<string, RunRecord>();
    const tasksStub = {
      async getRun(_ctx: unknown, runId: string) {
        return runs.get(runId);
      },
    } as unknown as TasksPort;

    const h = await bootKitInIsolation(budgetKit, {
      driverDefinitions: drivers(),
      stubPorts: { [TASKS_PORT]: tasksStub },
      kitConfig: { attemptReservationTtlSeconds: 60 },
      clock,
    });
    const budget = h.kernel.requirePort<BudgetPort>(BUDGET_PORT);
    const ctx = h.kernel.createContext({ tenantId: 't1', taskId: 'task-1', runId: 'run-1' });

    // Reserved kill-switch id is never exposed as a ledger by getScopeBudget.
    await budget.setKillSwitch(ctx, true, 'pause');
    assert.equal(await budget.getScopeBudget(ctx, '__kill_switch__'), undefined);
    await budget.setKillSwitch(ctx, false);

    // Budget with $1.00 and 1000 tokens
    await budget.setScopeBudget(ctx, 'scope-a', { maxTokens: 1000, maxCostUsd: 1.0, maxSteps: 10 });

    // Run fence check against optional tasks@1
    runs.set('run-1', {
      id: 'run-1',
      taskId: 'task-1',
      tenantId: 't1',
      status: 'running',
      claimEpoch: 2,
      checkpoint: { step: 0, tainted: false },
      createdAt: ctx.nowIso(),
      updatedAt: ctx.nowIso(),
    });
    const staleEpoch = await budget.reserveAttempt!(ctx, {
      scopeId: 'scope-a',
      attemptId: 'att-stale',
      runId: 'run-1',
      claimEpoch: 1,
      maxTokens: 100,
      maxCostUsd: 0.2,
    });
    assert.equal(staleEpoch.ok, false);
    assert.equal(staleEpoch.code, 'FENCE_STALE');

    runs.set('run-done', {
      id: 'run-done',
      taskId: 'task-done',
      tenantId: 't1',
      status: 'completed',
      claimEpoch: 1,
      checkpoint: { step: 1, tainted: false },
      createdAt: ctx.nowIso(),
      updatedAt: ctx.nowIso(),
    });
    const completedRun = await budget.reserveAttempt!(ctx, {
      scopeId: 'scope-a',
      attemptId: 'att-done',
      runId: 'run-done',
      claimEpoch: 1,
      maxTokens: 100,
      maxCostUsd: 0.2,
    });
    assert.equal(completedRun.ok, false);
    assert.equal(completedRun.code, 'FENCE_STALE');

    // Reserve $0.80 / 800 tokens for an active attempt
    const r1 = await budget.reserveAttempt!(ctx, {
      scopeId: 'scope-a',
      attemptId: 'att-1',
      runId: 'run-1',
      claimEpoch: 2,
      maxTokens: 800,
      maxCostUsd: 0.8,
      ttlMs: 30_000,
    });
    assert.equal(r1.ok, true);

    // A native step needing 400 tokens / $0.40 is blocked by active attempt hold with TOKENS_RESERVED
    const nativeCtx = h.kernel.createContext({ tenantId: 't1', taskId: 'task-2', runId: 'run-2' });
    const nativeStep = await h.kernel.runGuards(POINT_HARNESS_STEP, nativeCtx, {
      taskId: 'task-2',
      scopeId: 'scope-a',
      step: 0,
      estimatedInputTokens: 300,
      modelPrices: { inputUsdPerToken: 0.001, outputUsdPerToken: 0.001 },
    });
    assert.equal(nativeStep.decision, 'deny');
    assert.equal(nativeStep.code, 'TOKENS_RESERVED');

    // Advance past attempt expiry -> attempt becomes uncertain, still holds, and a new reserve answers BUDGET_COST_EXCEEDED
    clock.advance(35_000);
    const afterExpiry = await budget.reserveAttempt!(ctx, {
      scopeId: 'scope-a',
      attemptId: 'att-2',
      maxTokens: 100,
      maxCostUsd: 0.5,
    });
    assert.equal(afterExpiry.ok, false);
    assert.equal(afterExpiry.code, 'BUDGET_COST_EXCEEDED');
    const swept = await budget.getScopeBudget(ctx, 'scope-a');
    assert.equal(swept?.attemptReservations?.['att-1']?.state, 'uncertain');
    assert.equal(swept?.attemptReservations?.['att-1']?.uncertainReason, 'RESERVATION_EXPIRED');

    // Native step also sees BUDGET_COST_EXCEEDED (not TOKENS_RESERVED) once the hold is uncertain
    const nativeAfterExpiry = await h.kernel.runGuards(POINT_HARNESS_STEP, nativeCtx, {
      taskId: 'task-2',
      scopeId: 'scope-a',
      step: 0,
      estimatedInputTokens: 100,
      modelPrices: { inputUsdPerToken: 0.005, outputUsdPerToken: 0.005 },
    });
    assert.equal(nativeAfterExpiry.decision, 'deny');
    assert.equal(nativeAfterExpiry.code, 'BUDGET_COST_EXCEEDED');

    // Settle attempt with MORE usage than reserved -> full usage charged, attempt removed; second settle is idempotent
    const settled1 = await budget.settleAttempt!(ctx, 'scope-a', 'att-1', {
      inputTokens: 600,
      outputTokens: 350,
      costUsd: 0.95,
    });
    assert.equal(settled1?.usedTokens, 950);
    assert.ok(Math.abs((settled1?.usedCostUsd ?? 0) - 0.95) < 1e-9);
    assert.equal(settled1?.attemptReservations, undefined);

    const settled2 = await budget.settleAttempt!(ctx, 'scope-a', 'att-1', {
      inputTokens: 600,
      outputTokens: 350,
      costUsd: 0.95,
    });
    assert.equal(settled2?.usedTokens, 950);
    assert.ok(Math.abs((settled2?.usedCostUsd ?? 0) - 0.95) < 1e-9);
    assert.equal(settled2?.attemptReservations, undefined);

    // skipReservation increments usedSteps without reserving tokens (and drops any prior run reservation)
    await budget.setScopeBudget(ctx, 'scope-skip', { maxSteps: 5, maxTokens: 500, maxCostUsd: 1.0 });
    const skipStep = await h.kernel.runGuards(POINT_HARNESS_STEP, ctx, {
      taskId: 'task-1',
      scopeId: 'scope-skip',
      step: 0,
      estimatedInputTokens: 200,
      skipReservation: true,
    });
    assert.equal(skipStep.decision, 'allow');
    const skipLedger = await budget.getScopeBudget(ctx, 'scope-skip');
    assert.equal(skipLedger?.usedSteps, 1);
    assert.equal(skipLedger?.reservations, undefined);

    // model.called with billingDelegated leaves ledger untouched
    await h.store.commit({
      tenantId: 't1',
      events: [
        {
          type: EVENT_MODEL_CALLED,
          source: 'harness',
          traceId: ctx.traceId,
          payload: {
            taskId: 'task-1',
            runId: 'run-1',
            scopeId: 'scope-skip',
            modelId: 'm1',
            inputTokens: 120,
            outputTokens: 80,
            costUsd: 0.4,
            usageKey: 'delegated-1',
            billingDelegated: true,
          },
        },
      ],
    });
    await h.kernel.drainEvents('t1');
    const afterDelegated = await budget.getScopeBudget(ctx, 'scope-skip');
    assert.equal(afterDelegated?.usedTokens, 0);
    assert.equal(afterDelegated?.usedCostUsd, 0);

    await h.stop();
  });

  it('refuses a fenced attempt reservation when no tasks@1 can check the run claim, instead of skipping the fence', async () => {
    // No tasks@1 bound: the kit lists it as optional.
    const h = await bootKitInIsolation(budgetKit, { driverDefinitions: drivers() });
    try {
      const budget = h.kernel.requirePort<BudgetPort>(BUDGET_PORT);
      const ctx = h.kernel.createContext({ tenantId: 't1' });
      await budget.setScopeBudget(ctx, 'scope-f', { maxTokens: 1_000 });

      const fenced = await budget.reserveAttempt!(ctx, {
        scopeId: 'scope-f',
        attemptId: 'att-fenced',
        runId: 'run-1',
        claimEpoch: 1,
        maxTokens: 100,
      });
      assert.equal(fenced.ok, false);
      assert.equal(fenced.ok === false ? fenced.code : undefined, 'FENCE_UNVERIFIABLE');
      assert.equal((await budget.getScopeBudget(ctx, 'scope-f'))?.attemptReservations, undefined);

      // A claim without its run is a caller error, never a reservation without a fence.
      await assert.rejects(
        budget.reserveAttempt!(ctx, { scopeId: 'scope-f', attemptId: 'att-norun', claimEpoch: 1, maxTokens: 100 }),
        /claimEpoch requires the runId/
      );

      // No claim given, nothing to check: the run id only names whom the reservation is for.
      const unfenced = await budget.reserveAttempt!(ctx, { scopeId: 'scope-f', attemptId: 'att-open', runId: 'run-1', maxTokens: 100 });
      assert.equal(unfenced.ok, true);
      assert.equal((await budget.getScopeBudget(ctx, 'scope-f'))?.attemptReservations?.['att-open']?.runId, 'run-1');
    } finally {
      await h.stop();
    }
  });

  it('reserveAttempt fails closed with BUDGET_SCOPE_NOT_FOUND without a ledger, and materializes defaultLimits when configured', async () => {
    const noDefault = await bootKitInIsolation(budgetKit, { driverDefinitions: drivers() });
    try {
      const budget = noDefault.kernel.requirePort<BudgetPort>(BUDGET_PORT);
      const ctx = noDefault.kernel.createContext({ tenantId: 't1' });
      const res = await budget.reserveAttempt!(ctx, {
        scopeId: 'unconfigured-scope',
        attemptId: 'att-no-ledger',
        maxTokens: 100,
        maxCostUsd: 0.1,
      });
      assert.equal(res.ok, false);
      if (!res.ok) assert.equal(res.code, 'BUDGET_SCOPE_NOT_FOUND');
      assert.equal(await budget.getScopeBudget(ctx, 'unconfigured-scope'), undefined);
    } finally {
      await noDefault.stop();
    }

    const withDefault = await bootKitInIsolation(budgetKit, {
      driverDefinitions: drivers(),
      kitConfig: { defaultLimits: { maxTokens: 1_000, maxCostUsd: 1.0 } },
    });
    try {
      const budget = withDefault.kernel.requirePort<BudgetPort>(BUDGET_PORT);
      const ctx = withDefault.kernel.createContext({ tenantId: 't1' });
      const res = await budget.reserveAttempt!(ctx, {
        scopeId: 'auto-scope',
        attemptId: 'att-default-1',
        maxTokens: 400,
        maxCostUsd: 0.4,
      });
      assert.equal(res.ok, true);
      const settled = await budget.settleAttempt!(ctx, 'auto-scope', 'att-default-1', {
        inputTokens: 150,
        outputTokens: 50,
        costUsd: 0.12,
      });
      assert.equal(settled?.usedTokens, 200);
      assert.ok(Math.abs((settled?.usedCostUsd ?? 0) - 0.12) < 1e-9);
    } finally {
      await withDefault.stop();
    }
  });

  it('tracks unbudgeted scope tokens and cost across 10 concurrent usage writes by default without imposing caps', async () => {
    const h = await bootKitInIsolation(budgetKit, {
      driverDefinitions: drivers(),
      kitConfig: { maxTokensPerCall: 500 },
    });
    try {
      const budget = h.kernel.requirePort<BudgetPort>(BUDGET_PORT);
      const base = h.kernel.createContext({ tenantId: 't1', actorId: 'worker' });

      // 10 parallel usage writes on a goal with no explicit budget must all succeed and sum cleanly.
      const results = await Promise.all(
        Array.from({ length: 10 }, (_, i) => {
          const runCtx = { ...base, runId: `run-${i}`, taskId: `task-${i}` };
          return budget.recordModelUsage(
            runCtx,
            'goal-unbudgeted',
            { inputTokens: 100 + i, outputTokens: 50, costUsd: 0.01 },
            `usage-par-${i}`
          );
        })
      );
      assert.equal(results.every((r) => r !== undefined), true);
      const ledger = await budget.getScopeBudget(base, 'goal-unbudgeted');
      assert.ok(ledger, 'metering ledger should be created automatically');
      assert.deepEqual(ledger.limits, {});
      // Sum of (100+i + 50) for i=0..9 = 150*10 + 45 = 1545
      assert.equal(ledger.usedTokens, 1545);
      assert.ok(Math.abs(ledger.usedCostUsd - 0.1) < 1e-9);

      // Step guard must remain uncapped even with maxTokensPerCall configured on an unbudgeted metering scope.
      const stepRes = await h.kernel.runGuards(
        POINT_HARNESS_STEP,
        { ...base, runId: 'run-after', taskId: 'task-after' },
        { taskId: 'task-after', goalId: 'goal-unbudgeted', step: 0 }
      );
      assert.equal(stepRes.decision, 'allow');
    } finally {
      await h.stop();
    }

    // Opting out with trackUnbudgetedScopes: false preserves the legacy silent drop behavior.
    const disabled = await bootKitInIsolation(budgetKit, {
      driverDefinitions: drivers(),
      kitConfig: { trackUnbudgetedScopes: false },
    });
    try {
      const budget = disabled.kernel.requirePort<BudgetPort>(BUDGET_PORT);
      const ctx = disabled.kernel.createContext({ tenantId: 't1', runId: 'r-off' });
      const res = await budget.recordModelUsage(ctx, 'goal-untracked', { inputTokens: 100, outputTokens: 20, costUsd: 0.02 }, 'u-off');
      assert.equal(res, undefined);
      assert.equal(await budget.getScopeBudget(ctx, 'goal-untracked'), undefined);
    } finally {
      await disabled.stop();
    }
  });

  it('handles 50 concurrent workers reserving and settling on the same budget scope without CAS_CONFLICT', async () => {
    const h = await bootKitInIsolation(budgetKit, { driverDefinitions: drivers() });
    try {
      const budget = h.kernel.requirePort<BudgetPort>(BUDGET_PORT);
      const base = h.kernel.createContext({ tenantId: 't1' });
      await budget.setScopeBudget(base, 'hot-scope', { maxTokens: 1_000_000, maxCostUsd: 100 });
      const results = await Promise.all(
        Array.from({ length: 50 }, async (_, i) => {
          const wctx = h.kernel.createContext({ tenantId: 't1', runId: `run-w${i}`, taskId: `task-w${i}` });
          const attemptId = `att-${i}`;
          const res = await budget.reserveAttempt!(wctx, {
            scopeId: 'hot-scope',
            attemptId,
            maxTokens: 100,
            maxCostUsd: 0.1,
          });
          assert.equal(res.ok, true);
          await budget.settleAttempt!(wctx, 'hot-scope', attemptId, {
            inputTokens: 10,
            outputTokens: 5,
            costUsd: 0.01,
          });
          return res.ok;
        })
      );
      assert.equal(results.length, 50);
      const ledger = (await budget.getScopeBudget(base, 'hot-scope'))!;
      assert.equal(ledger.usedTokens, 50 * 15);
      assert.ok(Math.abs(ledger.usedCostUsd - 0.5) < 1e-6);
    } finally {
      await h.stop();
    }
  });
});
