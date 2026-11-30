import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { POINT_TRIGGER_ADMIT } from '@neusym/contract-intake';
import { POINT_OUTPUT_RELEASE } from '@neusym/contract-tasks';
import { POINT_CONTEXT_BUILD } from '@neusym/contract-executor';
import { POINT_ACTION_AUTHORIZE } from '@neusym/contract-tools';
import { buildDlpContractCases, DLP_PORT, type DlpPort } from '@neusym/contract-dlp';
import { buildScopesContractCases, SCOPES_CONTRACT, SCOPES_PORT, type ScopesPort } from '@neusym/contract-scopes';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import memoryStoreDriver, { createMemoryStore } from '@neusym/driver-store-memory';
import { EMPTY_CONFIG_SCHEMA, type DriverDefinition, type KitDefinition, type RuntimeHandles, type StoreSlot } from '@neusym/sdk';
import { bootKitInIsolation, FakeClock, SeqIdGenerator } from '@neusym/testkit';
import tenancyKit, { PLATFORM_TENANT_ID } from '../src/index.js';

/** Tenancy keeps its cross-tenant DLP registry in systemStore, which a workspace must grant. */
const TENANCY_GRANTS = { systemStore: ['tenancy'] };

function drivers(): Map<string, DriverDefinition> {
  return new Map<string, DriverDefinition>([
    ['store', memoryStoreDriver],
    ['bus', inprocBusDriver],
  ]);
}

describe('@neusym/kit-tenancy (standalone + scopes@1 and dlp@1 contract suites)', () => {
  for (const tc of buildScopesContractCases(async () => {
    const h = await bootKitInIsolation(tenancyKit, { driverDefinitions: drivers(), grants: TENANCY_GRANTS });
    return {
      scopes: h.kernel.requirePort<ScopesPort>(SCOPES_PORT),
      ctx: h.kernel.createContext({ tenantId: 't1' }),
      actorCtx: h.kernel.createContext({ tenantId: 't1', actorId: 'actor-1' }),
      cleanup: () => h.stop(),
    };
  })) {
    it(`contract: ${tc.name}`, () => tc.run());
  }

  for (const tc of buildDlpContractCases(async () => {
    const h = await bootKitInIsolation(tenancyKit, { driverDefinitions: drivers(), grants: TENANCY_GRANTS });
    return {
      dlp: h.kernel.requirePort<DlpPort>(DLP_PORT),
      ctx: h.kernel.createContext({ tenantId: 't1' }),
      otherTenantCtx: h.kernel.createContext({ tenantId: 't2' }),
      cleanup: () => h.stop(),
    };
  })) {
    it(`dlp@1 contract: ${tc.name}`, () => tc.run());
  }

  it('contract review #20: a kit reading scopes@1 cannot grant or revoke a scope; the host can', async () => {
    let reader: RuntimeHandles | undefined;
    const readerKit: KitDefinition = {
      manifest: {
        id: 'scope-reader',
        version: '0.1.0',
        needs: { minLevel: 'review' },
        provides: [],
        requires: [SCOPES_PORT],
        optional: [],
        owns: [],
        collections: [],
        runs: [],
        contributes: [],
        events: { publishes: [], listens: [] },
        configSchema: EMPTY_CONFIG_SCHEMA,
      },
      contracts: { ports: [SCOPES_CONTRACT] },
      create: (handles) => {
        reader = handles;
        return {};
      },
    };
    const h = await bootKitInIsolation(tenancyKit, {
      driverDefinitions: drivers(),
      grants: TENANCY_GRANTS,
      extraKits: [readerKit],
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1' });
      const host = h.kernel.requirePort<ScopesPort>(SCOPES_PORT);
      await host.grantScope(ctx, { id: 'sc-1', tenantId: 't1', actorId: 'alice' });

      const viaKit = reader!.requirePort<ScopesPort>(SCOPES_PORT) as Partial<ScopesPort>;
      assert.equal(viaKit.grantScope, undefined);
      assert.equal(viaKit.revokeScope, undefined);
      assert.deepEqual((await viaKit.listActorScopes!(ctx, 'alice')).map((s) => [s.id, s.revoked]), [['sc-1', false]]);
    } finally {
      await h.stop();
    }
  });

  it('keeps DLP markers out of the platform tenant and refuses contexts the kernel did not issue', async () => {
    const h = await bootKitInIsolation(tenancyKit, { driverDefinitions: drivers(), grants: TENANCY_GRANTS });
    const dlp = h.kernel.requirePort<DlpPort>(DLP_PORT);
    const platformCtx = h.kernel.createContext({ tenantId: PLATFORM_TENANT_ID });
    await assert.rejects(() => dlp.registerTenantMarkers(platformCtx, ['PLATFORM_MARKER_1']));
    const forged = { ...h.kernel.createContext({ tenantId: 't1' }), tenantId: 't2' };
    await assert.rejects(() => dlp.registerTenantMarkers(forged, ['FORGED_MARKER_1']), /CONTEXT_TENANT_MISMATCH|issued/);
    await h.stop();
  });

  it('enforces tenant-admit, tenant-scope, tenant-filter, and tenant-dlp guards alone', async () => {
    const h = await bootKitInIsolation(tenancyKit, { driverDefinitions: drivers(), grants: TENANCY_GRANTS });
    await h.kernel
      .requirePort<DlpPort>(DLP_PORT)
      .registerTenantMarkers(h.kernel.createContext({ tenantId: 'tenant-b' }), ['TENANT_B_SECRET_42']);

    const ctxA = h.kernel.createContext({ tenantId: 'tenant-a' });
    const platformCtx = h.kernel.createContext({ tenantId: PLATFORM_TENANT_ID });

    const mismatch = await h.kernel.runGuards(POINT_TRIGGER_ADMIT, ctxA, {
      source: 'cli',
      eventId: 'e1',
      declaredTenantId: 'tenant-b',
      prompt: 'hi',
    });
    assert.equal(mismatch.decision, 'deny');
    assert.equal(mismatch.code, 'TENANT_MISMATCH');

    const reserved = await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, platformCtx, {
      toolName: 'read_doc',
      effect: 'read',
      args: {},
    });
    assert.equal(reserved.decision, 'deny');
    assert.equal(reserved.code, 'RESERVED_TENANT');

    const crossAction = await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctxA, {
      toolName: 'read_doc',
      effect: 'read',
      args: { tenantId: 'tenant-b' },
    });
    assert.equal(crossAction.decision, 'deny');
    assert.equal(crossAction.code, 'CROSS_TENANT_ACTION');

    const filtered = await h.kernel.runContextPipeline(POINT_CONTEXT_BUILD, ctxA, {}, [
      { id: '1', source: 'system', tenantId: 'tenant-a', kind: 'note', content: 'safe' },
      { id: '2', source: 'system', tenantId: 'tenant-b', kind: 'note', content: 'foreign' },
      { id: '3', source: 'system', tenantId: 'tenant-a', kind: 'note', content: 'has TENANT_B_SECRET_42' },
    ]);
    assert.deepEqual(
      filtered.map((i) => i.id),
      ['1']
    );

    const dlp = await h.kernel.runGuards(POINT_OUTPUT_RELEASE, ctxA, {
      text: 'output with TENANT_B_SECRET_42',
    });
    assert.equal(dlp.decision, 'deny');
    assert.equal(dlp.code, 'CROSS_TENANT_DLP_BLOCKED');
    // The refusal is stored on the task this tenant reads: it names neither the other tenant nor the marker.
    assert.ok(!dlp.reason?.includes('tenant-b'));
    assert.ok(!dlp.reason?.includes('TENANT_B_SECRET_42'));

    // Every reserved id is refused at every entry point, not only __platform__ at authorize.
    const scopes = h.kernel.requirePort<ScopesPort>(SCOPES_PORT);
    for (const reservedId of [PLATFORM_TENANT_ID, '__registry__', '__queue__']) {
      const rctx = h.kernel.createContext({ tenantId: reservedId, actorId: 'actor-1' });
      const release = await h.kernel.runGuards(POINT_OUTPUT_RELEASE, rctx, { text: 'hello' });
      assert.equal(release.code, 'RESERVED_TENANT', `${reservedId} release`);
      const authorize = await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, rctx, { toolName: 'read_doc', effect: 'read', args: {} });
      assert.equal(authorize.code, 'RESERVED_TENANT', `${reservedId} authorize`);
      const items = await h.kernel.runContextPipeline(POINT_CONTEXT_BUILD, rctx, {}, [
        { id: '1', source: 'system', tenantId: reservedId, kind: 'note', content: 'x' },
      ]);
      assert.deepEqual(items, [], `${reservedId} context`);
      assert.equal(await scopes.isProducerAllowed(rctx, 'cli'), false);
      await assert.rejects(() => scopes.listActorScopes(rctx, 'actor-1'), /reserved tenant/);
      await assert.rejects(() => scopes.getActorScope(rctx, 'actor-1'), /reserved tenant/);
      await assert.rejects(() => scopes.revokeScope(rctx, 'sc-x'), /reserved tenant/);
    }
    await h.stop();
  });

  it('decides on every scope an actor holds, whichever was granted or revoked first', async () => {
    for (const revoked of ['sc-a', 'sc-b']) {
      const h = await bootKitInIsolation(tenancyKit, { driverDefinitions: drivers(), grants: TENANCY_GRANTS });
      const scopes = h.kernel.requirePort<ScopesPort>(SCOPES_PORT);
      const actor = h.kernel.createContext({ tenantId: 't1', actorId: 'actor-1' });
      await scopes.grantScope(actor, { id: 'sc-a', tenantId: 't1', actorId: 'actor-1', allowedProducers: ['cli'] });
      await scopes.grantScope(actor, { id: 'sc-b', tenantId: 't1', actorId: 'actor-1', allowedProducers: ['webhook'] });
      await scopes.revokeScope(actor, revoked);
      const stillActive = revoked === 'sc-a' ? 'webhook' : 'cli';
      const admit = (source: string) =>
        h.kernel.runGuards(POINT_TRIGGER_ADMIT, actor, { source, eventId: `e-${source}`, declaredTenantId: 't1', prompt: 'x' });

      // One active scope is left: the actor may still act, through the producer it allows only.
      assert.equal((await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, actor, { toolName: 'w', effect: 'read', args: {} })).decision, 'allow');
      assert.equal((await admit(stillActive)).decision, 'allow');
      const refused = await admit(revoked === 'sc-a' ? 'cli' : 'webhook');
      assert.deepEqual([refused.decision, refused.code], ['deny', 'PRODUCER_NOT_ALLOWED']);

      // With every scope revoked, nothing is allowed.
      await scopes.revokeScope(actor, revoked === 'sc-a' ? 'sc-b' : 'sc-a');
      const action = await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, actor, { toolName: 'w', effect: 'read', args: {} });
      assert.deepEqual([action.decision, action.code], ['deny', 'SCOPE_REVOKED']);
      assert.equal((await admit(stillActive)).code, 'SCOPE_REVOKED');
      await h.stop();
    }
  });

  it('review #14: a revoked scope stays revoked, and a scope id never moves to another actor', async () => {
    const h = await bootKitInIsolation(tenancyKit, { driverDefinitions: drivers(), grants: TENANCY_GRANTS });
    try {
      const scopes = h.kernel.requirePort<ScopesPort>(SCOPES_PORT);
      const actor = h.kernel.createContext({ tenantId: 't1', actorId: 'actor-1' });
      const action = () =>
        h.kernel.runGuards(POINT_ACTION_AUTHORIZE, actor, { toolName: 'w', effect: 'read', args: {} });
      await scopes.grantScope(actor, { id: 'sc-only', tenantId: 't1', actorId: 'actor-1' });
      await scopes.revokeScope(actor, 'sc-only');
      assert.equal((await action()).code, 'SCOPE_REVOKED');

      // Granting the revoked id again does not un-revoke it ...
      await assert.rejects(
        scopes.grantScope(actor, { id: 'sc-only', tenantId: 't1', actorId: 'actor-1' }),
        { code: 'SCOPE_REVOKED' }
      );
      // ... and granting it to someone else does not strip actor-1 of its only (revoked) scope,
      // which would leave actor-1 unscoped, that is unrestricted.
      await assert.rejects(
        scopes.grantScope(actor, { id: 'sc-only', tenantId: 't1', actorId: 'actor-2' }),
        { code: 'SCOPE_REVOKED' }
      );
      assert.equal((await action()).code, 'SCOPE_REVOKED');
      assert.equal((await scopes.listActorScopes(actor, 'actor-1')).length, 1);

      // An active id cannot be moved either; re-granting it to its own actor updates it.
      await scopes.grantScope(actor, { id: 'sc-ops', tenantId: 't1', actorId: 'actor-3' });
      await assert.rejects(
        scopes.grantScope(actor, { id: 'sc-ops', tenantId: 't1', actorId: 'actor-4' }),
        { code: 'SCOPE_ID_IN_USE' }
      );
      const updated = await scopes.grantScope(actor, {
        id: 'sc-ops',
        tenantId: 't1',
        actorId: 'actor-3',
        allowedProducers: ['cli'],
      });
      assert.deepEqual(updated.allowedProducers, ['cli']);
    } finally {
      await h.stop();
    }
  });

  it('reads the marker registry again only after it changed, on any kernel sharing the store', async () => {
    // One store shared by two kernels; count the registry scans (the by_kind query of every tenant's markers).
    const base = createMemoryStore({ clock: new FakeClock(), ids: new SeqIdGenerator() });
    let scans = 0;
    const store = new Proxy(base, {
      get(target, prop) {
        if (prop === 'query') {
          return async (...args: Parameters<StoreSlot['query']>) => {
            if (args[1] === 'dlp_markers') scans++;
            return target.query(...args);
          };
        }
        const value: unknown = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as StoreSlot;
    const shared = (): Map<string, DriverDefinition> =>
      new Map<string, DriverDefinition>([
        ['store', { manifest: memoryStoreDriver.manifest, contract: memoryStoreDriver.contract, create: () => store }],
        ['bus', inprocBusDriver],
      ]);
    const h1 = await bootKitInIsolation(tenancyKit, { driverDefinitions: shared(), grants: TENANCY_GRANTS });
    const h2 = await bootKitInIsolation(tenancyKit, { driverDefinitions: shared(), grants: TENANCY_GRANTS });
    try {
      const dlp1 = h1.kernel.requirePort<DlpPort>(DLP_PORT);
      const dlp2 = h2.kernel.requirePort<DlpPort>(DLP_PORT);
      await dlp1.registerTenantMarkers(h1.kernel.createContext({ tenantId: 'tenant-b' }), ['TENANT_B_SECRET_42']);
      const ctxA = h1.kernel.createContext({ tenantId: 'tenant-a' });
      const release = async (text: string) => (await h1.kernel.runGuards(POINT_OUTPUT_RELEASE, ctxA, { text })).decision;
      const visible = async (content: string) =>
        (await h1.kernel.runContextPipeline(POINT_CONTEXT_BUILD, ctxA, {}, [
          { id: '1', source: 'system', tenantId: 'tenant-a', kind: 'note', content },
        ])).length === 1;

      assert.equal(await release('leaks TENANT_B_SECRET_42'), 'deny');
      const afterFirst = scans;
      // Unchanged registry: further checks, of either kind, do not scan it again.
      for (let i = 0; i < 5; i++) {
        assert.equal(await release('leaks TENANT_B_SECRET_42'), 'deny');
        assert.equal(await release('harmless'), 'allow');
        assert.equal(await visible('has TENANT_B_SECRET_42'), false);
        assert.equal(await visible('a regex-looking (.*) note'), true);
      }
      assert.equal(scans, afterFirst);

      // A marker registered through the other kernel is enforced at once here.
      await dlp2.registerTenantMarkers(h2.kernel.createContext({ tenantId: 'tenant-c' }), ['C_LEDGER_(77)*']);
      assert.equal(await release('copied C_LEDGER_(77)* here'), 'deny');
      assert.equal(await release('C_LEDGER_777'), 'allow');
      // A removed marker stops blocking at once too.
      await dlp2.removeTenantMarkers(h2.kernel.createContext({ tenantId: 'tenant-b' }), ['TENANT_B_SECRET_42']);
      assert.equal(await release('leaks TENANT_B_SECRET_42'), 'allow');
      // A tenant's own markers never block its own output.
      const ctxC = h1.kernel.createContext({ tenantId: 'tenant-c' });
      assert.equal((await h1.kernel.runGuards(POINT_OUTPUT_RELEASE, ctxC, { text: 'C_LEDGER_(77)*' })).decision, 'allow');
    } finally {
      await h1.stop();
      await h2.stop();
    }
  });

  it('registers DLP markers one registration at a time, so racing registrations of one marker cannot both succeed', async () => {
    // Every commit waits a turn of the event loop, so both registrations finish their checks before
    // either one writes: the second must notice the first when it commits.
    const base = createMemoryStore({ clock: new FakeClock(), ids: new SeqIdGenerator() });
    const store = new Proxy(base, {
      get(target, prop) {
        if (prop === 'commit') {
          return async (...args: Parameters<StoreSlot['commit']>) => {
            await new Promise((resolve) => setImmediate(resolve));
            return target.commit(...args);
          };
        }
        const value: unknown = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as StoreSlot;
    const h = await bootKitInIsolation(tenancyKit, {
      driverDefinitions: new Map<string, DriverDefinition>([
        ['store', { manifest: memoryStoreDriver.manifest, contract: memoryStoreDriver.contract, create: () => store }],
        ['bus', inprocBusDriver],
      ]),
      grants: TENANCY_GRANTS,
    });
    const dlp = h.kernel.requirePort<DlpPort>(DLP_PORT);
    const a = h.kernel.createContext({ tenantId: 'tenant-a' });
    const b = h.kernel.createContext({ tenantId: 'tenant-b' });
    const raced = await Promise.allSettled([
      dlp.registerTenantMarkers(a, ['SHARED_ACCOUNT_1']),
      dlp.registerTenantMarkers(b, ['SHARED_ACCOUNT_1']),
    ]);
    assert.deepEqual(raced.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
    assert.equal([...(await dlp.listTenantMarkers(a)), ...(await dlp.listTenantMarkers(b))].length, 1);
    await h.stop();
  });
});
