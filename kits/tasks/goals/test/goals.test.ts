import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { POINT_CONTEXT_BUILD } from '@neusym/contract-executor';
import {
  buildGoalsContractCases,
  EVENT_GOAL_REVISED,
  EVENT_GOAL_STATUS_CHANGED,
  GOALS_PORT,
  type GoalStatusChangedPayload,
  type GoalsPort,
} from '@neusym/contract-goals';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import memoryStoreDriver from '@neusym/driver-store-memory';
import type { DriverDefinition } from '@neusym/sdk';
import { bootKitInIsolation } from '@neusym/testkit';
import goalsKit from '../src/index.js';

const drivers = (): Map<string, DriverDefinition> =>
  new Map<string, DriverDefinition>([
    ['store', memoryStoreDriver],
    ['bus', inprocBusDriver],
  ]);

describe('@neusym/kit-goals (standalone isolation & goals@1 contract)', () => {
  for (const tc of buildGoalsContractCases(async () => {
    const h = await bootKitInIsolation(goalsKit, { level: 'draft', driverDefinitions: drivers() });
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
    const h = await bootKitInIsolation(goalsKit, { level: 'draft', driverDefinitions: drivers() });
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

  it('publishes goal.status_changed with each status change, and nothing for a status the goal already has', async () => {
    const h = await bootKitInIsolation(goalsKit, { level: 'draft', driverDefinitions: drivers() });
    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a' });
      const goals = h.kernel.requirePort<GoalsPort>(GOALS_PORT);
      const goal = await goals.createGoal(ctx, { title: 'Watch the queue', kind: 'continuous' });
      await goals.reviseGoal(ctx, goal.id, { title: 'Watch the main queue' });

      await goals.setGoalStatus(ctx, goal.id, 'paused');
      await goals.setGoalStatus(ctx, goal.id, 'paused');
      await goals.setGoalStatus(ctx, goal.id, 'active');
      await goals.setGoalStatus(ctx, goal.id, 'cancelled');

      const events = await h.kernel.readEvents('tenant-a', { types: [EVENT_GOAL_STATUS_CHANGED] });
      assert.deepEqual(
        events.map((e) => e.payload as GoalStatusChangedPayload),
        [
          { goalId: goal.id, status: 'paused', previousStatus: 'active', revision: 2 },
          { goalId: goal.id, status: 'active', previousStatus: 'paused', revision: 2 },
          { goalId: goal.id, status: 'cancelled', previousStatus: 'active', revision: 2 },
        ]
      );
    } finally {
      await h.stop();
    }
  });

  it('stores a criterion without the structured evidence fields exactly as given, on create and revise', async () => {
    const h = await bootKitInIsolation(goalsKit, { level: 'draft', driverDefinitions: drivers() });
    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a' });
      const goals = h.kernel.requirePort<GoalsPort>(GOALS_PORT);
      const oldStyle = [
        { id: 'c1', description: 'Evidence and a draft', requiredEvidenceKinds: ['evidence', 'draft'], minEvidenceCount: 2 },
        { id: 'c2', description: 'Described only' },
      ];
      const created = await goals.createGoal(ctx, { title: 'Old-style criteria', acceptanceCriteria: oldStyle });
      assert.deepEqual(created.acceptanceCriteria, oldStyle);
      assert.deepEqual((await goals.getGoal(ctx, created.id))?.acceptanceCriteria, oldStyle);

      const revised = await goals.reviseGoal(ctx, created.id, { acceptanceCriteria: [oldStyle[1]!] });
      assert.deepEqual(revised.acceptanceCriteria, [oldStyle[1]]);
    } finally {
      await h.stop();
    }
  });

  it('validates and preserves requiredEvidenceFields and evidenceGoalRevisionPath on criteria', async () => {
    const h = await bootKitInIsolation(goalsKit, { level: 'draft', driverDefinitions: drivers() });
    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a' });
      const goals = h.kernel.requirePort<GoalsPort>(GOALS_PORT);

      const valid = await goals.createGoal(ctx, {
        title: 'Structured verification goal',
        acceptanceCriteria: [
          {
            id: 'c-struct',
            description: 'Must match trusted verdict and current goal revision',
            requiredEvidenceFields: [
              { path: 'claim.verdict', equals: 'pass' },
              { path: 'metrics.score', equals: 100 },
              { path: 'verified', equals: true },
            ],
            evidenceGoalRevisionPath: 'claim.goalRevision',
          },
        ],
      });
      assert.deepEqual(valid.acceptanceCriteria[0]?.requiredEvidenceFields, [
        { path: 'claim.verdict', equals: 'pass' },
        { path: 'metrics.score', equals: 100 },
        { path: 'verified', equals: true },
      ]);
      assert.equal(valid.acceptanceCriteria[0]?.evidenceGoalRevisionPath, 'claim.goalRevision');

      // Bad paths are rejected
      for (const badPath of ['', '.leading', 'trailing.', 'a..b', 'a-b', 'a.b.c.d.e.f.g.h.i', 'claim[0]']) {
        await assert.rejects(
          goals.createGoal(ctx, {
            title: 'Bad path',
            acceptanceCriteria: [
              { id: 'c1', description: 'bad', requiredEvidenceFields: [{ path: badPath, equals: 'x' }] },
            ],
          }),
          /invalid evidence field path/i
        );
      }

      // Bad evidenceGoalRevisionPath rejected
      await assert.rejects(
        goals.createGoal(ctx, {
          title: 'Bad rev path',
          acceptanceCriteria: [
            { id: 'c1', description: 'bad rev', evidenceGoalRevisionPath: 'claim.rev!' },
          ],
        }),
        /invalid evidenceGoalRevisionPath/i
      );

      // More than 16 checks rejected
      await assert.rejects(
        goals.createGoal(ctx, {
          title: 'Too many checks',
          acceptanceCriteria: [
            {
              id: 'c1',
              description: 'too many',
              requiredEvidenceFields: Array.from({ length: 17 }, (_, i) => ({ path: `f${i}`, equals: i })),
            },
          ],
        }),
        /cannot exceed 16/i
      );

      // Non-primitive equals rejected
      await assert.rejects(
        goals.createGoal(ctx, {
          title: 'Non-primitive equals',
          acceptanceCriteria: [
            {
              id: 'c1',
              description: 'bad equals',
              requiredEvidenceFields: [{ path: 'a', equals: { nested: 1 } as unknown as string }],
            },
          ],
        }),
        /string, boolean, or finite number/i
      );
    } finally {
      await h.stop();
    }
  });
});
