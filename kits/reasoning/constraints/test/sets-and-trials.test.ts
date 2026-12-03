import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  CONSTRAINTS_CONTEXT_KIND,
  CONSTRAINTS_PORT,
  EVENT_CONSTRAINTS_CHANGED,
  type ConstraintsChangedPayload,
  type ConstraintsPort,
} from '@neusym/contract-constraints';
import { POINT_CONTEXT_BUILD } from '@neusym/contract-executor';
import { CODE_TRIAL_TARGET_NOT_FOUND, TASKS_PORT, type TaskRecord, type TasksPort } from '@neusym/contract-tasks';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import memoryStoreDriver from '@neusym/driver-store-memory';
import type { DriverDefinition } from '@neusym/sdk';
import { bootKitInIsolation, type BaseplateHarness } from '@neusym/testkit';
import constraintsKit from '../src/index.js';

const drivers = (): Map<string, DriverDefinition> =>
  new Map<string, DriverDefinition>([
    ['store', memoryStoreDriver],
    ['bus', inprocBusDriver],
  ]);

type StubTask = Pick<TaskRecord, 'id'> & Partial<Pick<TaskRecord, 'workerRole' | 'procedureInput' | 'evalTrial'>>;

/** A tasks@1 stand-in that only answers `getTask`, the one call the constraints kit makes. */
function stubTasks(tasks: readonly StubTask[]): TasksPort {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  return { getTask: async (_ctx: unknown, id: string) => byId.get(id) } as unknown as TasksPort;
}

async function boot(options: { staticSets?: unknown[]; tasks?: readonly StubTask[] } = {}): Promise<BaseplateHarness> {
  return bootKitInIsolation(constraintsKit, {
    level: 'review',
    driverDefinitions: drivers(),
    ...(options.staticSets !== undefined ? { kitConfig: { staticSets: options.staticSets } } : {}),
    ...(options.tasks !== undefined ? { stubPorts: { [TASKS_PORT]: stubTasks(options.tasks) } } : {}),
  });
}

const ids = (entries: readonly { id: string }[]): string[] => entries.map((e) => e.id);

describe('@neusym/kit-constraints static sets, shadow overrides, trial targets and task scope', () => {
  it('applies static sets without activation, and lets a tenant version of the same name replace one', async () => {
    const h = await boot({
      staticSets: [
        { name: 'baseline', domain: ' ops ', entries: [{ id: 'static-1', kind: 'never', rule: 'Never deploy on Fridays.' }] },
        { name: 'other', entries: [{ id: 'static-2', kind: 'always', rule: 'Always write a changelog.' }] },
      ],
    });
    try {
      const constraints = h.kernel.requirePort<ConstraintsPort>(CONSTRAINTS_PORT);
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'op-1' });
      const otherTenant = h.kernel.createContext({ tenantId: 'tenant-b', actorId: 'op-2' });

      // Static sets apply to every tenant without being registered or activated, and are not tenant records.
      assert.deepEqual(ids(await constraints.resolveMatchingConstraints(ctx, {})), ['static-1', 'static-2']);
      assert.deepEqual(ids(await constraints.resolveMatchingConstraints(otherTenant, {})), ['static-1', 'static-2']);
      assert.deepEqual(await constraints.listActiveConstraintSets(ctx), []);
      assert.deepEqual(await constraints.listConstraintSets(ctx), []);

      // A tenant's active version of the same name replaces the static set for that tenant only;
      // a registered but inactive version changes nothing.
      const v1 = await constraints.registerConstraintSet(ctx, {
        name: 'baseline',
        entries: [{ id: 'tenant-1', kind: 'never', rule: 'Never deploy at night.' }],
      });
      assert.deepEqual(ids(await constraints.resolveMatchingConstraints(ctx, {})), ['static-1', 'static-2']);
      await constraints.setActiveConstraintSet(ctx, { constraintSetVersionId: v1.id });
      assert.deepEqual(ids(await constraints.resolveMatchingConstraints(ctx, {})), ['tenant-1', 'static-2']);
      assert.deepEqual(ids(await constraints.resolveMatchingConstraints(otherTenant, {})), ['static-1', 'static-2']);
    } finally {
      await h.stop();
    }
  });

  it('refuses a static set with a bad name or invalid entries at boot', async () => {
    for (const staticSets of [
      [{ name: 'has spaces', entries: [{ id: 'c1', kind: 'never', rule: 'Never.' }] }],
      [{ name: 'empty', entries: [] }],
      [{ name: 'multiline', entries: [{ id: 'c1', kind: 'never', rule: 'a\nb' }] }],
      [{ name: 'unfilled-scope', entries: [{ id: 'c1', kind: 'never', rule: 'Never.', scopeMatch: { goalTags: ['x'] } }] }],
    ]) {
      await assert.rejects(() => boot({ staticSets }), (err: { code?: string }) => err.code === 'INVALID_CONSTRAINT_SET');
    }
  });

  it('uses a shadow override only for shadow calls of the same tenant and trace, until it is cleared', async () => {
    const h = await boot();
    try {
      const constraints = h.kernel.requirePort<ConstraintsPort>(CONSTRAINTS_PORT);
      const live = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'op-1', traceId: 'tr-1' });
      const shadow = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'op-1', traceId: 'tr-1', mode: 'shadow' });
      const otherTrace = h.kernel.createContext({ tenantId: 'tenant-a', traceId: 'tr-2', mode: 'shadow' });
      const otherTenant = h.kernel.createContext({ tenantId: 'tenant-b', traceId: 'tr-1', mode: 'shadow' });

      const v1 = await constraints.registerConstraintSet(live, {
        name: 'rules',
        entries: [{ id: 'v1-rule', kind: 'never', rule: 'Never merge without review.' }],
      });
      const v2 = await constraints.registerConstraintSet(live, {
        name: 'rules',
        entries: [{ id: 'v2-rule', kind: 'never', rule: 'Never merge without two reviews.' }],
      });
      await constraints.setActiveConstraintSet(live, { constraintSetVersionId: v1.id });

      assert.ok(constraints.setShadowConstraintSetOverride);
      await constraints.setShadowConstraintSetOverride(shadow, v2.id);
      assert.deepEqual(ids(await constraints.resolveMatchingConstraints(shadow, {})), ['v2-rule']);
      // Live traffic on the same trace, another trace, and another tenant keep the active version.
      assert.deepEqual(ids(await constraints.resolveMatchingConstraints(live, {})), ['v1-rule']);
      assert.deepEqual(ids(await constraints.resolveMatchingConstraints(otherTrace, {})), ['v1-rule']);
      assert.deepEqual(ids(await constraints.resolveMatchingConstraints(otherTenant, {})), []);
      // The active pointer itself never moved.
      assert.equal((await constraints.getActiveConstraintSet(live, 'rules'))?.constraintSetVersionId, v1.id);

      await constraints.setShadowConstraintSetOverride(shadow, undefined);
      assert.deepEqual(ids(await constraints.resolveMatchingConstraints(shadow, {})), ['v1-rule']);
    } finally {
      await h.stop();
    }
  });

  it('binds candidates of several sets for one trace, on every process sharing the store, and refuses a second version of one', async () => {
    const procA = await boot();
    const sharedStore = procA.store;
    const procB = await bootKitInIsolation(constraintsKit, {
      level: 'review',
      driverDefinitions: new Map<string, DriverDefinition>([
        ['store', { ...memoryStoreDriver, create: () => sharedStore }],
        ['bus', inprocBusDriver],
      ]),
    });
    try {
      const a = procA.kernel.requirePort<ConstraintsPort>(CONSTRAINTS_PORT);
      const b = procB.kernel.requirePort<ConstraintsPort>(CONSTRAINTS_PORT);
      const live = procA.kernel.createContext({ tenantId: 'tenant-a', traceId: 'tr-live' });
      const shadowA = procA.kernel.createContext({ tenantId: 'tenant-a', traceId: 'tr-eval-2', mode: 'shadow' });
      const shadowB = procB.kernel.createContext({ tenantId: 'tenant-a', traceId: 'tr-eval-2', mode: 'shadow' });
      const register = (name: string, id: string) =>
        a.registerConstraintSet(live, { name, entries: [{ id, kind: 'never', rule: `Never ${id}.` }] });
      const reviewV1 = await register('review', 'review-v1');
      const deployV1 = await register('deploy', 'deploy-v1');
      await a.setActiveConstraintSet(live, { constraintSetVersionId: reviewV1.id });
      await a.setActiveConstraintSet(live, { constraintSetVersionId: deployV1.id });
      const reviewV2 = await register('review', 'review-v2');
      const deployV2 = await register('deploy', 'deploy-v2');

      // A bundle with two sets: the second does not replace the first.
      await a.setShadowConstraintSetOverride!(shadowA, reviewV2.id);
      await a.setShadowConstraintSetOverride!(shadowA, deployV2.id);
      assert.deepEqual(ids(await a.resolveMatchingConstraints(shadowA, {})), ['deploy-v2', 'review-v2']);
      // Another process checking work of the same trace applies the same candidates; live work does not.
      assert.deepEqual(ids(await b.resolveMatchingConstraints(shadowB, {})), ['deploy-v2', 'review-v2']);
      const liveB = procB.kernel.createContext({ tenantId: 'tenant-a', traceId: 'tr-eval-2' });
      assert.deepEqual(ids(await b.resolveMatchingConstraints(liveB, {})), ['deploy-v1', 'review-v1']);

      await assert.rejects(a.setShadowConstraintSetOverride!(shadowA, reviewV1.id), { code: 'SHADOW_OVERRIDE_CONFLICT' });
      await assert.rejects(a.setShadowConstraintSetOverride!(shadowA, 'no-such-version'), { code: CODE_TRIAL_TARGET_NOT_FOUND });

      // Cleared on one process, cleared for all.
      await b.setShadowConstraintSetOverride!(shadowB, undefined);
      assert.deepEqual(ids(await a.resolveMatchingConstraints(shadowA, {})), ['deploy-v1', 'review-v1']);

      // Overrides a stopped run never cleared are swept once they are a day old.
      await a.setShadowConstraintSetOverride!(shadowA, reviewV2.id);
      procA.clock.advance(86_400_000);
      const next = procA.kernel.createContext({ tenantId: 'tenant-a', traceId: 'tr-eval-4', mode: 'shadow' });
      await a.setShadowConstraintSetOverride!(next, reviewV2.id);
      const left = await sharedStore.query('tenant-a', 'constraint_sets', { index: 'by_kind', values: ['shadow'] });
      assert.deepEqual(left.map((d) => d.id), ['__shadow__:tr-eval-4']);
    } finally {
      await procB.stop();
      await procA.stop();
    }
  });

  it('pins a live trial task to its constraint_set target and refuses a target that does not exist', async () => {
    const trial = (id: string, target: { kind: 'constraint_set' | 'skill'; id: string }): StubTask => ({
      id,
      evalTrial: { evalRunId: 'eval-1', caseId: 'case-1', attempt: 1, arm: 'candidate', target },
    });
    const h = await boot({
      tasks: [
        { id: 'plain-task' },
        trial('trial-task', { kind: 'constraint_set', id: 'rules@v2' }),
        trial('skill-trial', { kind: 'skill', id: 'rules@v2' }),
        trial('missing-trial', { kind: 'constraint_set', id: 'rules@v9' }),
      ],
    });
    try {
      const constraints = h.kernel.requirePort<ConstraintsPort>(CONSTRAINTS_PORT);
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'op-1' });
      const forTask = (taskId: string) => h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'op-1', taskId });

      const v1 = await constraints.registerConstraintSet(ctx, {
        name: 'rules',
        entries: [{ id: 'v1-rule', kind: 'never', rule: 'Never merge without review.' }],
      });
      const v2 = await constraints.registerConstraintSet(ctx, {
        name: 'rules',
        entries: [{ id: 'v2-rule', kind: 'never', rule: 'Never merge without two reviews.' }],
      });
      assert.equal(v2.id, 'rules@v2');
      await constraints.setActiveConstraintSet(ctx, { constraintSetVersionId: v1.id });

      assert.deepEqual(ids(await constraints.resolveMatchingConstraints(forTask('trial-task'), {})), ['v2-rule']);
      assert.deepEqual(ids(await constraints.resolveMatchingConstraints(forTask('plain-task'), {})), ['v1-rule']);
      // A trial pinned to another kind of target leaves constraints alone.
      assert.deepEqual(ids(await constraints.resolveMatchingConstraints(forTask('skill-trial'), {})), ['v1-rule']);
      await assert.rejects(
        () => constraints.resolveMatchingConstraints(forTask('missing-trial'), {}),
        (err: { code?: string }) => err.code === CODE_TRIAL_TARGET_NOT_FOUND
      );
      // The trial never moved the tenant's active version.
      assert.equal((await constraints.getActiveConstraintSet(ctx, 'rules'))?.constraintSetVersionId, v1.id);

      // context.build pins the trial task named in its input too.
      const collected = await h.kernel.runContextPipeline(POINT_CONTEXT_BUILD, ctx, { taskId: 'trial-task' }, []);
      const item = collected.find((i) => i.kind === CONSTRAINTS_CONTEXT_KIND);
      assert.deepEqual(
        ids((item?.content as { constraints: { id: string }[] }).constraints),
        ['v2-rule']
      );
    } finally {
      await h.stop();
    }
  });

  it('scopes collected and resolved constraints by the task\'s worker role and lease paths', async () => {
    const h = await boot({
      tasks: [
        { id: 'api-coder', workerRole: 'coder', procedureInput: { lease: { paths: ['src/api/users.ts'] } } },
        { id: 'docs-writer', workerRole: 'writer', procedureInput: { lease: { paths: ['docs/intro.md'] } } },
        { id: 'no-scope' },
      ],
    });
    try {
      const constraints = h.kernel.requirePort<ConstraintsPort>(CONSTRAINTS_PORT);
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'op-1' });
      const set = await constraints.registerConstraintSet(ctx, {
        name: 'scoped',
        entries: [
          { id: 'everyone', kind: 'always', rule: 'Always explain the change.' },
          { id: 'coders', kind: 'never', rule: 'Never skip tests.', scopeMatch: { workerRoles: ['coder'] } },
          { id: 'api', kind: 'always', rule: 'Always keep response fields.', scopeMatch: { pathPrefixes: ['src/api/'] } },
          {
            id: 'api-coders',
            kind: 'never',
            rule: 'Never rename an endpoint.',
            scopeMatch: { workerRoles: ['coder'], pathPrefixes: ['src/api/'] },
          },
        ],
      });
      await constraints.setActiveConstraintSet(ctx, { constraintSetVersionId: set.id });

      const collect = async (taskId: string | undefined): Promise<string[]> => {
        const collected = await h.kernel.runContextPipeline(POINT_CONTEXT_BUILD, ctx, taskId ? { taskId } : {}, []);
        const item = collected.find((i) => i.kind === CONSTRAINTS_CONTEXT_KIND);
        assert.equal(item?.tainted, false);
        return ids((item?.content as { constraints: { id: string }[] }).constraints);
      };
      assert.deepEqual(await collect('api-coder'), ['everyone', 'coders', 'api', 'api-coders']);
      assert.deepEqual(await collect('docs-writer'), ['everyone']);
      assert.deepEqual(await collect('no-scope'), ['everyone']);
      assert.deepEqual(await collect(undefined), ['everyone']);
      assert.deepEqual(await collect('unknown-task'), ['everyone']);

      // resolveMatchingConstraints without a scope derives it from ctx.taskId the same way.
      const forTask = (taskId: string) => h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'op-1', taskId });
      assert.deepEqual(ids(await constraints.resolveMatchingConstraints(forTask('api-coder'))), [
        'everyone',
        'coders',
        'api',
        'api-coders',
      ]);
      // An explicit scope wins over the task's.
      assert.deepEqual(ids(await constraints.resolveMatchingConstraints(forTask('api-coder'), { paths: ['docs/x.md'] })), [
        'everyone',
      ]);
    } finally {
      await h.stop();
    }
  });

  it('collects nothing when no constraint applies', async () => {
    const h = await boot();
    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'op-1' });
      const collected = await h.kernel.runContextPipeline(POINT_CONTEXT_BUILD, ctx, {}, []);
      assert.equal(collected.find((i) => i.kind === CONSTRAINTS_CONTEXT_KIND), undefined);
    } finally {
      await h.stop();
    }
  });

  it('publishes constraints.changed for each registration and activation, with no rule text', async () => {
    const h = await boot();
    try {
      const constraints = h.kernel.requirePort<ConstraintsPort>(CONSTRAINTS_PORT);
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'op-1' });
      const v1 = await constraints.registerConstraintSet(ctx, {
        name: 'rules',
        entries: [{ id: 'r1', kind: 'never', rule: 'Never ship secret-sauce text.' }],
      });
      const v2 = await constraints.registerConstraintSet(ctx, {
        name: 'rules',
        entries: [{ id: 'r2', kind: 'never', rule: 'Never ship secret-sauce text twice.' }],
      });
      await constraints.setActiveConstraintSet(ctx, { constraintSetVersionId: v2.id, releaseId: 'rel-7' });

      const events = (await h.store.readEvents({ tenantId: 'tenant-a' })).filter(
        (e) => e.type === EVENT_CONSTRAINTS_CHANGED
      );
      assert.deepEqual(
        events.map((e) => e.payload as ConstraintsChangedPayload),
        [
          { action: 'registered', name: 'rules', constraintSetVersionId: v1.id, version: 1 },
          { action: 'registered', name: 'rules', constraintSetVersionId: v2.id, version: 2 },
          { action: 'activated', name: 'rules', constraintSetVersionId: v2.id, version: 2, releaseId: 'rel-7' },
        ]
      );
      assert.ok(events.every((e) => e.source === 'constraints'));
      assert.ok(!JSON.stringify(events).includes('secret-sauce'));
      assert.deepEqual(await h.store.readEvents({ tenantId: 'tenant-b' }), []);
    } finally {
      await h.stop();
    }
  });
});
