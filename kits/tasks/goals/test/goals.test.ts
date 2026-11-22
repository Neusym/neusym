import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { POINT_CONTEXT_BUILD } from '@nsym/contract-executor';
import {
  buildGoalsContractCases,
  EVENT_GOAL_REVISED,
  GOALS_PORT,
  type GoalsPort,
} from '@nsym/contract-goals';
import inprocBusEngine from '@nsym/engine-bus-inproc';
import memoryStoreEngine from '@nsym/engine-store-memory';
import type { EngineDefinition } from '@nsym/sdk';
import { bootKitInIsolation } from '@nsym/testkit';
import goalsKit from '../src/index.js';

const engines = (): Map<string, EngineDefinition> =>
  new Map<string, EngineDefinition>([
    ['store', memoryStoreEngine],
    ['bus', inprocBusEngine],
  ]);

describe('@nsym/kit-goals (standalone isolation & goals@1 contract)', () => {
  for (const tc of buildGoalsContractCases(async () => {
    const h = await bootKitInIsolation(goalsKit, { level: 'draft', engineDefinitions: engines() });
    return {
      goals: h.kernel.requirePort<GoalsPort>(GOALS_PORT),
      ctx: h.kernel.createContext({ tenantId: 'tenant-a' }),
      otherTenantCtx: h.kernel.createContext({ tenantId: 'tenant-b' }),
      cleanup: () => h.stop(),
    };
  })) {
    it(tc.name, async () => {
      await tc.run();
    });
  }

  it('publishes goal.revised on revision and collects trusted goal-summary on context.build', async () => {
    const h = await bootKitInIsolation(goalsKit, { level: 'draft', engineDefinitions: engines() });
    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a' });
      const goals = h.kernel.requirePort<GoalsPort>(GOALS_PORT);

      const created = await goals.createGoal(ctx, {
        title: 'Produce verified summary',
        scope: { topic: 'status' },
        acceptanceCriteria: [{ id: 'ac-1', description: 'Must include evidence artifact' }],
      });
      const revised = await goals.reviseGoal(ctx, created.id, { scope: { topic: 'status-v2' } });
      assert.equal(revised.revision, 2);

      const events = await h.kernel.readEvents('tenant-a', { types: [EVENT_GOAL_REVISED] });
      assert.equal(events.length, 1);
      assert.deepEqual(events[0]?.payload, {
        goalId: created.id,
        revision: 2,
        previousRevision: 1,
      });

      const items = await h.kernel.runContextPipeline(POINT_CONTEXT_BUILD, ctx, { goalId: created.id }, []);
      assert.equal(items.length, 1);
      assert.equal(items[0]?.kind, 'goal_summary');
      assert.equal(items[0]?.source, 'system');
      assert.equal(items[0]?.tainted, false);
      assert.equal((items[0]?.content as { revision: number }).revision, 2);

      // No goalId -> collects nothing
      const empty = await h.kernel.runContextPipeline(POINT_CONTEXT_BUILD, ctx, {}, []);
      assert.equal(empty.length, 0);
    } finally {
      await h.stop();
    }
  });
});
