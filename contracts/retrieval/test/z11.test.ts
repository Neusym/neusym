import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { CompositionPlan, KitManifest } from '@neusym/sdk';
import { Z11_RETRIEVAL_REQUIRES_SCOPE_AND_INDEX } from '../src/index.js';

function planWith(listens: readonly string[], boundPorts: readonly string[]): CompositionPlan {
  const retrieval = {
    id: 'retrieval',
    provides: ['retrieval@1'],
    events: { publishes: [], listens: [...listens] },
  } as unknown as KitManifest;
  return {
    kits: [retrieval],
    portProviders: new Map<string, string>([
      ['retrieval@1', 'kit:retrieval'],
      ['scopes@1', 'kit:tenancy'],
      ['search-index@1', 'driver:index'],
      ...boundPorts.map((p) => [p, `kit:${p}`] as [string, string]),
    ]),
    portCapabilities: new Map([['search-index@1', new Set(['scope-filter'])]]),
  } as unknown as CompositionPlan;
}

const missing = (plan: CompositionPlan) =>
  Z11_RETRIEVAL_REQUIRES_SCOPE_AND_INDEX.check(plan)
    .map((d) => /"([a-z.]+)" so/.exec(d.message)?.[1])
    .filter((e) => e !== undefined);

describe('@neusym/contract-retrieval Z11 (review #19)', () => {
  it('requires a listener for every event that can make a cached hit stale', () => {
    assert.deepEqual(missing(planWith(['scope.revoked'], [])), []);
    assert.deepEqual(missing(planWith(['scope.revoked'], ['ingestion@1', 'lineage@1'])), [
      'source.changed',
      'derived.invalidated',
    ]);
    assert.deepEqual(
      missing(planWith(['scope.revoked', 'source.changed', 'derived.invalidated'], ['ingestion@1', 'lineage@1'])),
      []
    );
    assert.deepEqual(missing(planWith([], [])), ['scope.revoked']);
  });

  it('contract review #16: requires memory.changed when memory@1 is bound, and accepts a wildcard listener', () => {
    assert.deepEqual(missing(planWith(['scope.revoked'], ['memory@1'])), ['memory.changed']);
    assert.deepEqual(missing(planWith(['scope.revoked', 'memory.changed'], ['memory@1'])), []);
    assert.deepEqual(missing(planWith(['*'], ['ingestion@1', 'lineage@1', 'memory@1'])), []);
  });
});
