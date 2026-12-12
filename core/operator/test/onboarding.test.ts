import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BUDGET_CONTRACT, BUDGET_PORT } from '@neusym/contract-budget';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import memoryStoreDriver, { createMemoryStore } from '@neusym/driver-store-memory';
import { Kernel, KIT_SCHEMA_VERSIONS_COLLECTION, type BoundDriverEntry } from '@neusym/kernel';
import type { ResolvedDomainSeeds } from '@neusym/loader';
import { EMPTY_CONFIG_SCHEMA, type KitDefinition, type RuntimeContext } from '@neusym/sdk';
import { FakeClock, SeqIdGenerator } from '@neusym/testkit';
import { onboardTenant } from '../src/index.js';

const NO_SEEDS: ResolvedDomainSeeds = {
  agentDefs: [],
  defectDefinitions: [],
  policyRules: [],
  versionedSkills: [],
  versionedRuleTables: [],
  versionedModelRoutes: [],
  versionedConstraintSets: [],
  reversibilityPolicies: [],
  budgetScopes: [],
  standingSeals: [],
  grants: [],
  actorScopes: [],
  credentialRefs: [],
  trialSuites: [],
};
const SEEDS: ResolvedDomainSeeds = { ...NO_SEEDS, budgetScopes: [{ scopeId: 'ops', maxSteps: 7 }] };

interface Budget {
  /** `tenant:scope` of every scope set, in order. */
  readonly sets: string[];
  /** Makes the next `setScopeBudget` throw. */
  failNext: boolean;
}

/**
 * A kernel (not booted) running a versioned kit whose migration counts its runs per tenant, and a
 * `budget@1` whose `getScopeBudget` reads before `setScopeBudget` writes, with a turn between them:
 * two seedings of one tenant at once would both write.
 */
async function setup() {
  const clock = new FakeClock();
  const ids = new SeqIdGenerator();
  const store = createMemoryStore({ clock, ids });
  const bus = await inprocBusDriver.create(
    { clock, ids, secrets: {}, requireDriver: () => store as never, getDriver: () => store as never },
    {}
  );
  const migrated: string[] = [];
  const budget: Budget = { sets: [], failNext: false };
  const scopes = new Map<string, unknown>();
  const catalog: KitDefinition = {
    manifest: {
      id: 'catalog',
      version: '0.2.0',
      dataSchemaVersion: 2,
      needs: { minLevel: 'review' },
      provides: [],
      requires: [],
      optional: [],
      owns: [],
      collections: [{ name: 'catalog_items', indexes: [] }],
      runs: [],
      contributes: [],
      events: { publishes: [], listens: [] },
      configSchema: EMPTY_CONFIG_SCHEMA,
    },
    migrations: [
      {
        fromVersion: 1,
        toVersion: 2,
        migrate: (_store, ctx) => {
          migrated.push(ctx.tenantId);
        },
      },
    ],
    create: () => ({}),
  };
  const budgetKit: KitDefinition = {
    manifest: {
      id: 'budget-stub',
      version: '0.1.0',
      needs: { minLevel: 'review' },
      provides: [BUDGET_PORT],
      requires: [],
      optional: [],
      owns: [],
      collections: [],
      runs: [],
      contributes: [],
      events: { publishes: [], listens: [] },
      configSchema: EMPTY_CONFIG_SCHEMA,
    },
    contracts: { ports: [BUDGET_CONTRACT] },
    create: () => ({
      ports: {
        [BUDGET_PORT]: {
          getScopeBudget: async (ctx: RuntimeContext, scopeId: string) => {
            const found = scopes.get(`${ctx.tenantId}:${scopeId}`);
            await new Promise((resolve) => setImmediate(resolve));
            return found;
          },
          setScopeBudget: async (ctx: RuntimeContext, scopeId: string, limits: unknown) => {
            if (budget.failNext) {
              budget.failNext = false;
              throw new Error('budget store unavailable');
            }
            budget.sets.push(`${ctx.tenantId}:${scopeId}`);
            scopes.set(`${ctx.tenantId}:${scopeId}`, { scopeId, limits });
            return { scopeId, limits };
          },
        },
      },
    }),
  };
  const kernel = new Kernel({
    level: 'review',
    profile: { id: 'test', version: '0.1.0', description: 'onboarding', bindings: {} },
    kits: [catalog, budgetKit],
    drivers: new Map<string, BoundDriverEntry>([
      ['store', { manifest: memoryStoreDriver.manifest, instance: store }],
      ['bus', { manifest: inprocBusDriver.manifest, instance: bus }],
    ]),
    clock,
    ids,
    levelRules: [],
    migrationTenants: [],
  });
  return { kernel, store, migrated, budget };
}

describe('@neusym/operator onboardTenant', () => {
  it('migrates a new tenant and applies the seeds once, for calls at the same time and after', async () => {
    const { kernel, store, migrated, budget } = await setup();
    await kernel.boot();
    try {
      const [first, second] = await Promise.all([
        onboardTenant(kernel, 'oidc-1', { seeds: SEEDS }),
        onboardTenant(kernel, 'oidc-1', { seeds: SEEDS }),
      ]);
      assert.equal(second, first);
      assert.deepEqual(migrated, ['oidc-1']);
      assert.deepEqual(budget.sets, ['oidc-1:ops']);
      assert.equal(first.tenantId, 'oidc-1');
      assert.deepEqual(
        first.migrations.map((m) => [m.kitId, m.fromVersion, m.targetVersion, m.applied]),
        [['catalog', 1, 2, true]]
      );
      assert.equal(first.seeds?.budgetScopesCreated, 1);
      const stamped = await store.get<{ version: number }>('oidc-1', KIT_SCHEMA_VERSIONS_COLLECTION, 'catalog');
      assert.equal(stamped?.data.version, 2);

      assert.equal(await onboardTenant(kernel, 'oidc-1', { seeds: SEEDS }), first, 'a later call reuses the run');
      assert.deepEqual([migrated, budget.sets], [['oidc-1'], ['oidc-1:ops']]);

      // Other seeds run again, after the first run: the scope already exists, so nothing is written.
      const reseeded = await onboardTenant(kernel, 'oidc-1', { seeds: { ...SEEDS } });
      assert.equal(reseeded.seeds?.budgetScopesCreated, 0);
      assert.equal(reseeded.migrations[0]?.applied, false);

      // Without seeds: migrations only.
      const bare = await onboardTenant(kernel, 'oidc-2');
      assert.equal(bare.seeds, undefined);
      assert.deepEqual(migrated, ['oidc-1', 'oidc-2']);

      // Runs with other seeds never overlap: the second reads what the first wrote.
      const [a, b] = await Promise.all([
        onboardTenant(kernel, 'oidc-3', { seeds: SEEDS }),
        onboardTenant(kernel, 'oidc-3', { seeds: { ...SEEDS } }),
      ]);
      assert.deepEqual([a.seeds?.budgetScopesCreated, b.seeds?.budgetScopesCreated], [1, 0]);
      assert.deepEqual(
        budget.sets.filter((s) => s.startsWith('oidc-3:')),
        ['oidc-3:ops']
      );
    } finally {
      await kernel.stop();
    }
  });

  it('does not keep a failed run, refuses an unbooted or stopped kernel, and starts over on a new kernel', async () => {
    const { kernel, migrated, budget } = await setup();
    await assert.rejects(onboardTenant(kernel, 'oidc-1', { seeds: SEEDS }), { code: 'KERNEL_NOT_BOOTED' });
    await kernel.boot();
    try {
      budget.failNext = true;
      await assert.rejects(onboardTenant(kernel, 'oidc-1', { seeds: SEEDS }), /budget store unavailable/);
      const retried = await onboardTenant(kernel, 'oidc-1', { seeds: SEEDS });
      assert.equal(retried.seeds?.budgetScopesCreated, 1);
      assert.deepEqual(migrated, ['oidc-1'], 'the failed run had migrated; the retry found nothing to migrate');
      await assert.rejects(onboardTenant(kernel, ' '), { code: 'TENANT_REQUIRED' });
    } finally {
      await kernel.stop();
    }
    await assert.rejects(onboardTenant(kernel, 'oidc-3'), { code: 'KERNEL_STOPPED' });

    // A reload's kernel onboards the tenant again (its kits may be newer).
    const next = await setup();
    await next.kernel.boot();
    try {
      const again = await onboardTenant(next.kernel, 'oidc-1', { seeds: SEEDS });
      assert.equal(again.seeds?.budgetScopesCreated, 1);
      assert.deepEqual(next.migrated, ['oidc-1']);
    } finally {
      await next.kernel.stop();
    }
  });
});
