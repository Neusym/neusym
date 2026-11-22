import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { POINT_TRIGGER_ADMIT } from '@nsym/contract-intake';
import { POINT_OUTPUT_RELEASE } from '@nsym/contract-tasks';
import { POINT_CONTEXT_BUILD } from '@nsym/contract-executor';
import { POINT_ACTION_AUTHORIZE } from '@nsym/contract-tools';
import { buildDlpContractCases, DLP_PORT, type DlpPort } from '@nsym/contract-dlp';
import { buildScopesContractCases, SCOPES_PORT, type ScopesPort } from '@nsym/contract-scopes';
import inprocBusEngine from '@nsym/engine-bus-inproc';
import memoryStoreEngine from '@nsym/engine-store-memory';
import type { EngineDefinition } from '@nsym/sdk';
import { bootKitInIsolation } from '@nsym/testkit';
import tenancyKit, { PLATFORM_TENANT_ID } from '../src/index.js';

/** Tenancy keeps its cross-tenant DLP registry in systemStore, which a workspace must grant. */
const TENANCY_GRANTS = { systemStore: ['tenancy'] };

function engines(): Map<string, EngineDefinition> {
  return new Map<string, EngineDefinition>([
    ['store', memoryStoreEngine],
    ['bus', inprocBusEngine],
  ]);
}

describe('@nsym/kit-tenancy (standalone + scopes@1 and dlp@1 contract suites)', () => {
  for (const tc of buildScopesContractCases(async () => {
    const h = await bootKitInIsolation(tenancyKit, { engineDefinitions: engines(), grants: TENANCY_GRANTS });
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
    const h = await bootKitInIsolation(tenancyKit, { engineDefinitions: engines(), grants: TENANCY_GRANTS });
    return {
      dlp: h.kernel.requirePort<DlpPort>(DLP_PORT),
      ctx: h.kernel.createContext({ tenantId: 't1' }),
      otherTenantCtx: h.kernel.createContext({ tenantId: 't2' }),
      cleanup: () => h.stop(),
    };
  })) {
    it(`dlp@1 contract: ${tc.name}`, () => tc.run());
  }

  it('keeps DLP markers out of the platform tenant and refuses contexts the kernel did not issue', async () => {
    const h = await bootKitInIsolation(tenancyKit, { engineDefinitions: engines(), grants: TENANCY_GRANTS });
    const dlp = h.kernel.requirePort<DlpPort>(DLP_PORT);
    const platformCtx = h.kernel.createContext({ tenantId: PLATFORM_TENANT_ID });
    await assert.rejects(() => dlp.registerTenantMarkers(platformCtx, ['PLATFORM_MARKER_1']));
    const forged = { ...h.kernel.createContext({ tenantId: 't1' }), tenantId: 't2' };
    await assert.rejects(() => dlp.registerTenantMarkers(forged, ['FORGED_MARKER_1']), /CONTEXT_TENANT_MISMATCH|issued/);
    await h.stop();
  });

  it('enforces tenant-admit, tenant-scope, tenant-filter, and tenant-dlp guards alone', async () => {
    const h = await bootKitInIsolation(tenancyKit, { engineDefinitions: engines(), grants: TENANCY_GRANTS });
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
    await h.stop();
  });
});
