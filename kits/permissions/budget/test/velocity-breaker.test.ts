import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  BUDGET_PORT,
  HALT_BUDGET_VELOCITY_EXCEEDED,
  type BudgetPort,
} from '@neusym/contract-budget';
import { POINT_HARNESS_STEP, type HarnessStepInput } from '@neusym/contract-executor';
import inprocBusEngine from '@neusym/engine-bus-inproc';
import memoryStoreEngine from '@neusym/engine-store-memory';
import type { EngineDefinition } from '@neusym/sdk';
import { bootKitInIsolation } from '@neusym/testkit';
import budgetKit from '../src/index.js';

describe('WP 3.4: Budget Rolling Spend Velocity Circuit-Breaker', () => {
  it('trips BUDGET_VELOCITY_EXCEEDED when window spend hits maxSpendPerWindowUsd and recovers once window expires', async () => {
    const h = await bootKitInIsolation(budgetKit, {
      engineDefinitions: new Map<string, EngineDefinition>([
        ['store', memoryStoreEngine],
        ['bus', inprocBusEngine],
      ]),
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 't-vel', actorId: 'ops-1', runId: 'run-vel-1' });
      const budget = h.kernel.requirePort<BudgetPort>(BUDGET_PORT);

      await budget.setScopeBudget(ctx, 'scope-fast', {
        maxCostUsd: 100.0,
        maxSpendPerWindowUsd: 1.0,
        velocityWindowMs: 10_000,
      });

      // Spend $0.60 at t=0 -> still below $1.00/10s velocity cap
      await budget.recordModelUsage(ctx, 'scope-fast', { inputTokens: 1000, outputTokens: 500, costUsd: 0.6 }, 'u-1');
      const allow1 = await h.kernel.runGuards(POINT_HARNESS_STEP, ctx, {
        taskId: 't-1',
        scopeId: 'scope-fast',
        step: 0,
        estimatedInputTokens: 100,
        modelPrices: { inputUsdPerToken: 0.000001, outputUsdPerToken: 0.000002 },
      } satisfies HarnessStepInput);
      assert.equal(allow1.decision, 'allow');

      // Spend another $0.50 at t=2s -> rolling 10s spend is $1.10 >= $1.00 -> trips velocity breaker!
      h.clock.advance(2_000);
      await budget.recordModelUsage(ctx, 'scope-fast', { inputTokens: 1000, outputTokens: 500, costUsd: 0.5 }, 'u-2');

      const deniedStep = await h.kernel.runGuards(POINT_HARNESS_STEP, ctx, {
        taskId: 't-1',
        scopeId: 'scope-fast',
        step: 1,
        estimatedInputTokens: 100,
        modelPrices: { inputUsdPerToken: 0.000001, outputUsdPerToken: 0.000002 },
      } satisfies HarnessStepInput);
      assert.equal(deniedStep.decision, 'deny');
      assert.equal(deniedStep.code, HALT_BUDGET_VELOCITY_EXCEEDED);

      const deniedReserve = await budget.reserveAttempt!(ctx, {
        scopeId: 'scope-fast',
        attemptId: 'att-spike',
        maxTokens: 500,
        maxCostUsd: 0.05,
      });
      assert.equal(deniedReserve.ok, false);
      if (!deniedReserve.ok) {
        assert.equal(deniedReserve.code, HALT_BUDGET_VELOCITY_EXCEEDED);
      }

      // Advance clock past velocityWindowMs (12s > 10s) -> rolling buckets expire -> circuit recovers!
      h.clock.advance(12_000);
      const recovered = await h.kernel.runGuards(POINT_HARNESS_STEP, ctx, {
        taskId: 't-1',
        scopeId: 'scope-fast',
        step: 2,
        estimatedInputTokens: 100,
        modelPrices: { inputUsdPerToken: 0.000001, outputUsdPerToken: 0.000002 },
      } satisfies HarnessStepInput);
      assert.equal(recovered.decision, 'allow');
    } finally {
      await h.stop();
    }
  });
});
