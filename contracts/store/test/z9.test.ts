import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { EMPTY_CONFIG_SCHEMA, type CompositionPlan } from '@neusym/sdk';
import { Z9_STORE_RULE } from '../src/index.js';

function basePlan(): CompositionPlan {
  return {
    profile: { id: 'test', version: '0.1.0', description: 'test', bindings: {} },
    level: 'review',
    kits: [
      {
        id: 'kit-a',
        version: '0.1.0',
        needs: { minLevel: 'review', capabilities: { 'store@1': ['durable', 'fencing'] } },
        provides: [],
        requires: [],
        optional: [],
        owns: [],
        collections: [],
        runs: [],
        contributes: [],
        events: { publishes: [], listens: [] },
        configSchema: EMPTY_CONFIG_SCHEMA,
      },
    ],
    drivers: new Map([
      [
        'store',
        {
          port: 'store@1',
          manifest: {
            id: 'store-memory',
            version: '0.1.0',
            port: 'store@1',
            profile: 'test',
            network: false,
            capabilities: ['fencing'],
            requires: [],
            configSchema: EMPTY_CONFIG_SCHEMA,
            description: 'mem',
          },
        },
      ],
    ]),
    portProviders: new Map(),
    portCapabilities: new Map([['store@1', new Set(['fencing'])]]),
    portContracts: new Map(),
    points: new Map(),
    events: new Map(),
    runPoints: new Set(),
    contributedPhases: new Set(),
    authorities: new Map(),
    systemStoreGrants: new Set(),
    collections: new Map(),
    resolvedKitConfigs: new Map(),
  };
}

describe('@neusym/contract-store Z9 rule', () => {
  it('fails when a kit requires a store capability missing from the bound store driver', () => {
    const diags = Z9_STORE_RULE.check(basePlan());
    assert.equal(diags.length, 1);
    assert.equal(diags[0]!.rule, 'Z9');
    assert.match(diags[0]!.message, /durable/);
  });

  it('passes when the bound store satisfies all required capabilities and valid indexes', () => {
    const plan = basePlan();
    plan.drivers.get('store')!.manifest = {
      ...plan.drivers.get('store')!.manifest,
      capabilities: ['durable', 'fencing'],
    };
    assert.deepEqual(Z9_STORE_RULE.check(plan), []);
  });
});
