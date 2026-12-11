import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  CODE_UNDO_TIER_NO_UNDO,
  REVERSIBILITY_PORT,
  buildReversibilityContractCases,
  type ReversibilityPort,
} from '@neusym/contract-reversibility';
import { TASKS_PORT } from '@neusym/contract-tasks';
import { POINT_ACTION_AUTHORIZE, TOOLS_PORT } from '@neusym/contract-tools';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import memoryStoreDriver from '@neusym/driver-store-memory';
import type { DriverDefinition } from '@neusym/sdk';
import { bootKitInIsolation } from '@neusym/testkit';
import reversibilityGateKit from '../src/index.js';

const drivers = (): Map<string, DriverDefinition> =>
  new Map<string, DriverDefinition>([
    ['store', memoryStoreDriver],
    ['bus', inprocBusDriver],
  ]);

/** A tools@1 with nothing registered: the gate registers its read tool on it when it starts. */
const toolsStub = () => ({ getTool: () => undefined, registerTool: () => undefined });

describe('@neusym/kit-reversibility-gate (contract suite + guard)', () => {
  const cases = buildReversibilityContractCases(async () => {
    const h = await bootKitInIsolation(reversibilityGateKit, {
      level: 'execute',
      driverDefinitions: drivers(),
      stubPorts: { [TOOLS_PORT]: toolsStub(), [TASKS_PORT]: {} },
    });
    return {
      reversibility: h.kernel.requirePort<ReversibilityPort>(REVERSIBILITY_PORT),
      ctx: h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'op-1' }),
      otherTenantCtx: h.kernel.createContext({ tenantId: 'tenant-b', actorId: 'op-2' }),
      cleanup: () => h.stop(),
    };
  });

  for (const c of cases) {
    it(`contract: ${c.name}`, () => c.run());
  }

  it('requires human approval on no_undo execute actions and blocks downgrade via model changeLabels', async () => {
    const h = await bootKitInIsolation(reversibilityGateKit, {
      level: 'execute',
      driverDefinitions: drivers(),
      kitConfig: {
        staticPolicies: [
          {
            name: 'static-ladder',
            rules: [{ id: 'schema-mig', tier: 'no_undo', mutatedPathPrefixes: ['migrations/'] }],
            labelTierMap: { trivial: 'one_click' },
          },
        ],
      },
      stubPorts: { [TOOLS_PORT]: toolsStub(), [TASKS_PORT]: {} },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'agent-1' });
      const res = await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, {
        toolName: 'deploy.apply',
        effect: 'execute',
        args: { paths: ['migrations/001.sql'], changeLabels: ['trivial'] },
      });
      assert.equal(res.decision, 'require_approval');
      assert.equal(res.code, CODE_UNDO_TIER_NO_UNDO);
    } finally {
      await h.stop();
    }
  });
});
