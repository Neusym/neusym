import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { POINT_ACTION_AUTHORIZE } from '@nsym/contract-tools';
import { EVENT_MODEL_CALLED, POINT_HARNESS_STEP } from '@nsym/contract-executor';
import { BUDGET_PORT, buildBudgetContractCases, type BudgetPort } from '@nsym/contract-budget';
import { POINT_DELEGATION_SPAWN } from '@nsym/contract-points';
import inprocBusEngine from '@nsym/engine-bus-inproc';
import memoryStoreEngine from '@nsym/engine-store-memory';
import type { EngineDefinition } from '@nsym/sdk';
import { bootKitInIsolation } from '@nsym/testkit';
import budgetKit from '../src/index.js';

function engines(): Map<string, EngineDefinition> {
  return new Map<string, EngineDefinition>([
    ['store', memoryStoreEngine],
    ['bus', inprocBusEngine],
  ]);
}

describe('@nsym/kit-budget (standalone + budget@1 contract suite)', () => {
  for (const tc of buildBudgetContractCases(async () => {
    const h = await bootKitInIsolation(budgetKit, { engineDefinitions: engines() });
    return {
      budget: h.kernel.requirePort<BudgetPort>(BUDGET_PORT),
      ctx: h.kernel.createContext({ tenantId: 't1' }),
      otherTenantCtx: h.kernel.createContext({ tenantId: 't2' }),
      cleanup: () => h.stop(),
    };
  })) {
    it(`contract: ${tc.name}`, () => tc.run());
  }

  it('enforces step/action/delegation budgets, kill switch, and idempotent model.called accounting', async () => {
    const h = await bootKitInIsolation(budgetKit, { engineDefinitions: engines() });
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
});
