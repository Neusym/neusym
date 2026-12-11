import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  CONSTRAINTS_CONTEXT_KIND,
  CONSTRAINTS_PORT,
  EVENT_CONSTRAINTS_CHANGED,
  buildConstraintsContractCases,
  type ConstraintsChangedPayload,
  type ConstraintsPort,
} from '@neusym/contract-constraints';
import { POINT_CONTEXT_BUILD } from '@neusym/contract-executor';
import { GOALS_PORT, type GoalsPort } from '@neusym/contract-goals';
import { CODE_PLAN_SPLIT_RULE_VIOLATION, PLANNER_PORT, type PlannerPort } from '@neusym/contract-planner';
import { POINT_TASK_COMPLETE, TASKS_PORT, type TasksPort } from '@neusym/contract-tasks';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import memoryQueueDriver from '@neusym/driver-queue-memory';
import memoryStoreDriver from '@neusym/driver-store-memory';
import budgetKit from '@neusym/kit-budget';
import completionGateKit, { TASK_CRITERIA_UNMET } from '@neusym/kit-completion-gate';
import goalsKit from '@neusym/kit-goals';
import plannerKit from '@neusym/kit-planner';
import schedulerKit from '@neusym/kit-scheduler';
import tasksKit from '@neusym/kit-tasks';
import toolGatewayKit from '@neusym/kit-tool-gateway';
import type { DriverDefinition } from '@neusym/sdk';
import { bootKitInIsolation, createBaseplateHarness } from '@neusym/testkit';
import constraintsKit from '../src/index.js';

const drivers = (): Map<string, DriverDefinition> =>
  new Map<string, DriverDefinition>([
    ['store', memoryStoreDriver],
    ['bus', inprocBusDriver],
  ]);

describe('@neusym/kit-constraints (contract suite + completion-gate & planner enforcement)', () => {
  const cases = buildConstraintsContractCases(async () => {
    const h = await bootKitInIsolation(constraintsKit, {
      level: 'review',
      driverDefinitions: drivers(),
    });
    return {
      constraints: h.kernel.requirePort<ConstraintsPort>(CONSTRAINTS_PORT),
      ctx: h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'op-1' }),
      otherTenantCtx: h.kernel.createContext({ tenantId: 'tenant-b', actorId: 'op-2' }),
      cleanup: () => h.stop(),
    };
  });

  for (const c of cases) {
    it(`contract: ${c.name}`, () => c.run());
  }

  it('refuses scope keys nothing fills at resolve time, instead of storing a rule that never applies', async () => {
    const h = await bootKitInIsolation(constraintsKit, { level: 'review', driverDefinitions: drivers() });
    try {
      const constraints = h.kernel.requirePort<ConstraintsPort>(CONSTRAINTS_PORT);
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'op-1' });
      for (const scopeMatch of [{ workKinds: ['report'] }, { toolNames: ['repo.apply_patch'] }, { goalTags: ['billing'] }]) {
        const key = Object.keys(scopeMatch)[0]!;
        await assert.rejects(
          () =>
            constraints.registerConstraintSet(ctx, {
              name: `scoped-by-${key}`,
              entries: [{ id: 'c1', kind: 'never', rule: 'Never do the thing.', scopeMatch }],
            }),
          (err: { code?: string; message?: string }) =>
            err.code === 'INVALID_CONSTRAINT_SET' && new RegExp(`scopeMatch\\.${key}`).test(String(err.message))
        );
      }
      // The scopes that are filled still register.
      const ok = await constraints.registerConstraintSet(ctx, {
        name: 'scoped-by-role',
        entries: [{ id: 'c1', kind: 'never', rule: 'Never do the thing.', scopeMatch: { workerRoles: ['coder'], pathPrefixes: ['src/'] } }],
      });
      assert.equal(ok.entries.length, 1);
    } finally {
      await h.stop();
    }
  });

  it('switches an active set off, so its entries stop applying, and tells listeners', async () => {
    const h = await bootKitInIsolation(constraintsKit, {
      level: 'review',
      driverDefinitions: drivers(),
      kitConfig: { staticSets: [{ name: 'baseline', entries: [{ id: 'static-1', kind: 'never', rule: 'Never deploy on Fridays.' }] }] },
    });
    try {
      const constraints = h.kernel.requirePort<ConstraintsPort>(CONSTRAINTS_PORT);
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'op-1' });
      assert.ok(constraints.deactivateConstraintSet, 'constraints@1 offers deactivateConstraintSet');
      const changes = async (): Promise<ConstraintsChangedPayload[]> =>
        (await h.store.readEvents({ tenantId: 'tenant-a' }))
          .filter((e) => e.type === EVENT_CONSTRAINTS_CHANGED)
          .map((e) => e.payload as ConstraintsChangedPayload);

      const v1 = await constraints.registerConstraintSet(ctx, {
        name: 'release-rules',
        entries: [{ id: 'r1', kind: 'always', rule: 'Always tag the release.' }],
      });
      await constraints.setActiveConstraintSet(ctx, { constraintSetVersionId: v1.id, releaseId: 'rel-1' });
      assert.deepEqual((await constraints.resolveMatchingConstraints(ctx, {})).map((e) => e.id), ['static-1', 'r1']);

      const removed = await constraints.deactivateConstraintSet(ctx, 'release-rules');
      assert.equal(removed?.constraintSetVersionId, v1.id);
      assert.equal(removed?.releaseId, 'rel-1');
      assert.equal(await constraints.getActiveConstraintSet(ctx, 'release-rules'), undefined);
      assert.deepEqual(await constraints.listActiveConstraintSets(ctx), []);
      assert.deepEqual((await constraints.resolveMatchingConstraints(ctx, {})).map((e) => e.id), ['static-1']);
      assert.deepEqual((await changes()).at(-1), {
        action: 'deactivated',
        name: 'release-rules',
        constraintSetVersionId: v1.id,
        version: 1,
        releaseId: 'rel-1',
      });
      // The version itself stays on record and can be activated again.
      assert.equal((await constraints.getConstraintSet(ctx, v1.id))?.id, v1.id);

      // Nothing active: no-op, no event.
      const before = (await changes()).length;
      assert.equal(await constraints.deactivateConstraintSet(ctx, 'release-rules'), undefined);
      assert.equal(await constraints.deactivateConstraintSet(ctx, 'never-registered'), undefined);
      assert.equal((await changes()).length, before);

      // A static set is kit config, not tenant state: switching off a tenant version of that name
      // leaves the static entries in force.
      const override = await constraints.registerConstraintSet(ctx, {
        name: 'baseline',
        entries: [{ id: 'tenant-1', kind: 'never', rule: 'Never deploy at night.' }],
      });
      await constraints.setActiveConstraintSet(ctx, { constraintSetVersionId: override.id });
      assert.deepEqual((await constraints.resolveMatchingConstraints(ctx, {})).map((e) => e.id), ['tenant-1']);
      await constraints.deactivateConstraintSet(ctx, 'baseline');
      assert.deepEqual((await constraints.resolveMatchingConstraints(ctx, {})).map((e) => e.id), ['static-1']);

      // Re-activation after a deactivation works.
      await constraints.setActiveConstraintSet(ctx, { constraintSetVersionId: v1.id });
      assert.equal((await constraints.getActiveConstraintSet(ctx, 'release-rules'))?.constraintSetVersionId, v1.id);
    } finally {
      await h.stop();
    }
  });

  it('injects active constraints, enforces required_check in completion-gate, and enforces split_rule in planner', async () => {
    const h = await createBaseplateHarness({
      level: 'draft',
      levelRules: [],
      kits: [
        tasksKit,
        goalsKit,
        budgetKit,
        schedulerKit,
        plannerKit,
        completionGateKit,
        toolGatewayKit,
        constraintsKit,
      ],
      kitConfigs: { 'completion-gate': { requireEvidenceArtifacts: false } },
      grants: { contextIssuer: ['scheduler'] },
      driverDefinitions: new Map<string, DriverDefinition>([
        ['store', memoryStoreDriver],
        ['bus', inprocBusDriver],
        ['queue', memoryQueueDriver],
      ]),
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'op-1' });
      const constraints = h.kernel.requirePort<ConstraintsPort>(CONSTRAINTS_PORT);
      const goals = h.kernel.requirePort<GoalsPort>(GOALS_PORT);
      const planner = h.kernel.requirePort<PlannerPort>(PLANNER_PORT);
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);

      const cs = await constraints.registerConstraintSet(ctx, {
        name: 'ops-guardrails',
        entries: [
          {
            id: 'must-lint',
            kind: 'required_check',
            rule: 'Always observe check.lint before task completion.',
            checkSpec: {
              id: 'lint-obs',
              description: 'Observe check.lint',
              requiredToolObservations: [{ toolName: 'check.lint', trustedOnly: true }],
            },
          },
          {
            id: 'split-ui-db',
            kind: 'split_rule',
            rule: 'Never combine ui/ and db/ edits in a single plan step.',
            splitSpec: {
              strategy: 'by_path_prefix',
              disjointPathPrefixes: ['ui/', 'db/'],
            },
          },
        ],
      });
      await constraints.setActiveConstraintSet(ctx, { constraintSetVersionId: cs.id });

      // 1. context.build collects active constraints cleanly (tainted: false)
      const collected = await h.kernel.runContextPipeline(POINT_CONTEXT_BUILD, ctx, {}, []);
      const item = collected.find((i) => i.kind === CONSTRAINTS_CONTEXT_KIND);
      assert.ok(item);
      assert.equal(item.tainted, false);

      // 2. completion-gate enforces active required_check
      const goal = await goals.createGoal(ctx, { title: 'Ship safely', kind: 'finite', requireEvidence: false });
      const denied = await h.kernel.runGuards(POINT_TASK_COMPLETE, ctx, {
        taskId: 'task-x',
        goalId: goal.id,
        output: 'done',
        evidenceIds: [],
        observations: [],
      });
      assert.equal(denied.decision, 'deny');
      assert.equal(denied.code, TASK_CRITERIA_UNMET);

      const allowed = await h.kernel.runGuards(POINT_TASK_COMPLETE, ctx, {
        taskId: 'task-x',
        goalId: goal.id,
        output: 'done',
        evidenceIds: ['o1'],
        observations: [{ id: 'o1', toolName: 'check.lint', effect: 'read', status: 'ok', untrusted: false, step: 0 }],
      });
      assert.equal(allowed.decision, 'allow');

      // 3. planner enforces split_rule disjointPathPrefixes on createPlan
      await assert.rejects(
        () =>
          planner.createPlan(ctx, {
            goalId: goal.id,
            steps: [
              {
                id: 'combined',
                title: 'Edit both ui and db',
                prompt: 'Do both',
                procedureInput: { lease: { paths: ['ui/button.ts', 'db/schema.sql'] } },
              },
            ],
          }),
        (err: { code?: string }) => err.code === CODE_PLAN_SPLIT_RULE_VIOLATION
      );

      // Separate steps obeying split_rule succeed and inherit required_check acceptanceCriteria!
      const okPlan = await planner.createPlan(ctx, {
        goalId: goal.id,
        steps: [
          {
            id: 'ui-step',
            title: 'Edit UI',
            prompt: 'Update UI',
            dependsOn: [],
            procedureInput: { lease: { paths: ['ui/button.ts'] } },
          },
          {
            id: 'db-step',
            title: 'Edit DB',
            prompt: 'Update DB',
            dependsOn: [],
            procedureInput: { lease: { paths: ['db/schema.sql'] } },
          },
        ],
      });
      assert.equal(okPlan.steps.length, 2);
      const firstTask = (await tasks.getTask(ctx, okPlan.activeTaskId!))!;
      assert.ok(firstTask.acceptanceCriteria?.some((c) => c.id === 'lint-obs'));
    } finally {
      await h.stop();
    }
  });

  it('holds a forEach shard to split_rule when its lease comes from its element, which createPlan never saw', async () => {
    const h = await createBaseplateHarness({
      level: 'draft',
      levelRules: [],
      kits: [tasksKit, goalsKit, budgetKit, schedulerKit, plannerKit, completionGateKit, toolGatewayKit, constraintsKit],
      kitConfigs: { 'completion-gate': { requireEvidenceArtifacts: false }, planner: { maxParallelSteps: 2 } },
      grants: { contextIssuer: ['scheduler'] },
      driverDefinitions: new Map<string, DriverDefinition>([
        ['store', memoryStoreDriver],
        ['bus', inprocBusDriver],
        ['queue', memoryQueueDriver],
      ]),
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'op-1' });
      const constraints = h.kernel.requirePort<ConstraintsPort>(CONSTRAINTS_PORT);
      const goals = h.kernel.requirePort<GoalsPort>(GOALS_PORT);
      const planner = h.kernel.requirePort<PlannerPort>(PLANNER_PORT);
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const cs = await constraints.registerConstraintSet(ctx, {
        name: 'split-only',
        entries: [
          {
            id: 'split-ui-db',
            kind: 'split_rule',
            rule: 'Never combine ui/ and db/ edits in a single plan step.',
            splitSpec: { strategy: 'by_path_prefix', disjointPathPrefixes: ['ui/', 'db/'] },
          },
        ],
      });
      await constraints.setActiveConstraintSet(ctx, { constraintSetVersionId: cs.id });
      tasks.registerExecutor(async (runCtx, task) =>
        task.prompt === 'split'
          ? (
              await tasks.completeTask(runCtx, task.id, {
                output: 'split',
                structuredOutput: {
                  parts: [
                    { resourceScope: 'repo', paths: ['ui/button.ts'] },
                    { resourceScope: 'repo', paths: ['ui/form.ts', 'db/schema.sql'] },
                  ],
                },
              })
            ).task
          : task
      );

      const goal = await goals.createGoal(ctx, { title: 'Fan out', kind: 'finite', requireEvidence: false });
      const plan = await planner.createPlan(ctx, {
        goalId: goal.id,
        steps: [
          { id: 'split', title: 'Split', prompt: 'split', dependsOn: [] },
          { id: 'edit', title: 'Edit', prompt: 'edit', dependsOn: ['split'], forEach: { $fromStep: 'split', path: 'parts', itemVar: 'lease' } },
        ],
      });
      await tasks.runTask(ctx, `${plan.id}-s-split-a1`);
      await h.kernel.drainEvents('t1');

      const after = (await planner.getPlan(ctx, plan.id))!;
      const byId = new Map(after.steps.map((s) => [s.id, s]));
      assert.equal(byId.get('edit__item_0')!.status, 'running');
      assert.equal(byId.get('edit__item_1')!.status, 'failed');
      assert.equal(byId.get('edit__item_1')!.failureCode, CODE_PLAN_SPLIT_RULE_VIOLATION);
      assert.equal(await tasks.getTask(ctx, `${plan.id}-s-edit__item_1-a1`), undefined, 'no task for the refused shard');
    } finally {
      await h.stop();
    }
  });
});
