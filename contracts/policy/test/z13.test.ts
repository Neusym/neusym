import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { CompositionPlan, KitManifest } from '@neusym/sdk';
import { Z13_POLICY_FORBIDS_CANDIDATE_CLAIMS } from '../src/index.js';

function kit(id: string, provides: string[], requires: string[]): KitManifest {
  return { id, provides, requires, optional: [], contributes: [], events: { publishes: [], listens: [] } } as unknown as KitManifest;
}

function plan(kits: KitManifest[]): CompositionPlan {
  const portProviders = new Map<string, string>();
  for (const k of kits) for (const p of k.provides) portProviders.set(p, `kit:${k.id}`);
  return { kits, portProviders, resolvedKitConfigs: new Map() } as unknown as CompositionPlan;
}

const flagged = (p: CompositionPlan) =>
  Z13_POLICY_FORBIDS_CANDIDATE_CLAIMS.check(p).map((d) => /depend on "([^"]+)"/.exec(d.message)?.[1]);

describe('@neusym/contract-policy Z13 (contract review #16)', () => {
  it('refuses a policy provider that reaches memory@1 or retrieval@1 through another kit', () => {
    const memory = kit('memory', ['memory@1'], []);
    const kb = kit('kb', ['kb@1'], ['memory@1']);
    assert.deepEqual(flagged(plan([memory, kb, kit('policy', ['policy@1'], ['kb@1'])])), ['memory@1']);

    const retrieval = kit('retrieval', ['retrieval@1'], []);
    assert.deepEqual(flagged(plan([retrieval, kit('policy', ['policy@1'], ['retrieval@1'])])), ['retrieval@1']);

    const scopes = kit('tenancy', ['scopes@1'], []);
    assert.deepEqual(flagged(plan([memory, scopes, kit('policy', ['policy@1'], ['scopes@1'])])), []);
  });
});
