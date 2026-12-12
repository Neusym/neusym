import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ResolvedDomainSeeds } from '@neusym/loader';
import { assertSeedPortsAvailable, hasDomainSeeds } from '../src/index.js';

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

describe('@neusym/operator domain seeds', () => {
  it('counts trial suites as seeds and requires an evals provider for them at plan time', () => {
    const withSuite: ResolvedDomainSeeds = {
      ...NO_SEEDS,
      trialSuites: [
        {
          suite: 'basics',
          cases: [{ name: 'one', input: { prompt: 'Say done.' }, check: { expect: { status: 'completed' } } }],
        },
      ],
    };

    assert.equal(hasDomainSeeds(NO_SEEDS), false);
    assert.equal(hasDomainSeeds(withSuite), true);

    assert.doesNotThrow(() => assertSeedPortsAvailable(new Set<string>(), NO_SEEDS));
    assert.throws(
      () => assertSeedPortsAvailable(new Set(['tasks@1']), withSuite),
      /domain\.seeds\.trialSuites requires port "evals@1"/
    );
    assert.doesNotThrow(() => assertSeedPortsAvailable(new Set(['evals@1']), withSuite));
    assert.doesNotThrow(() => assertSeedPortsAvailable(new Map([['evals@1', 'evals']]), withSuite));
  });
});
