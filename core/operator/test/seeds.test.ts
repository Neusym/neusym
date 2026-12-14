import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { EXECUTOR_PORT, type AgentDefRecord, type ExecutorPort } from '@neusym/contract-executor';
import { CODE_EVAL_GATE_REQUIRED, RELEASES_PORT, type ReleaseRecord, type ReleasesPort } from '@neusym/contract-releases';
import type { ResolvedDomainSeeds } from '@neusym/loader';
import type { RuntimeContext } from '@neusym/sdk';
import { applyDomainSeeds, assertSeedPortsAvailable, hasDomainSeeds, type SeedsKernel } from '../src/index.js';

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

function fakeCtx(): RuntimeContext {
  return {
    tenantId: 't1',
    actorId: 'loader',
    traceId: 'tr-1',
    mode: 'live',
    nowMs: () => 1_700_000_000_000,
    nowIso: () => '2023-11-14T22:13:20.000Z',
    nextId: (prefix = 'id') => `${prefix}-1`,
  } as unknown as RuntimeContext;
}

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

  it('bootstraps a baseline release record for seeded agent definitions when releases@1 is bound', async () => {
    const defs: AgentDefRecord[] = [];
    const activeByName = new Map<string, string>();
    let defaultId: string | undefined;
    const releases: ReleaseRecord[] = [];

    const executor: Partial<ExecutorPort> = {
      async listAgentDefs(_ctx, name) {
        return name ? defs.filter((d) => d.name === name) : [...defs];
      },
      async registerAgentDef(_ctx, input) {
        const name = input.name ?? 'default';
        const rec: AgentDefRecord = {
          id: `${name}@v${defs.filter((d) => d.name === name).length + 1}`,
          name,
          version: defs.filter((d) => d.name === name).length + 1,
          instructions: input.instructions,
          specHash: 'sha256:test',
          createdAt: '2023-11-14T22:13:20.000Z',
        };
        defs.push(rec);
        return rec;
      },
      async getActiveAgentDef(_ctx, name) {
        const id = name ? activeByName.get(name) : defaultId;
        if (!id) return undefined;
        const found = defs.find((d) => d.id === id);
        return found ? { agentDefId: found.id, name: found.name, version: found.version, activatedAt: found.createdAt } : undefined;
      },
      async setActiveAgentDef(_ctx, input) {
        const found = defs.find((d) => d.id === input.agentDefId)!;
        activeByName.set(found.name, found.id);
        if (input.setAsDefault) defaultId = found.id;
        return { agentDefId: found.id, name: found.name, version: found.version, activatedAt: found.createdAt };
      },
    };

    const releasesPort: Partial<ReleasesPort> = {
      async listReleases(_ctx, opts) {
        return opts?.name ? releases.filter((r) => r.name === opts.name) : [...releases];
      },
      async createCandidate(_ctx, input) {
        const name = input.name ?? 'default';
        const version = releases.filter((r) => r.name === name).length + 1;
        const rec: ReleaseRecord = {
          id: `rel:${name}:v${version}`,
          name,
          version,
          agentDefId: input.agentDefId!,
          state: 'candidate',
          minCompatibleVersion: 1,
          createdAt: '2023-11-14T22:13:20.000Z',
          updatedAt: '2023-11-14T22:13:20.000Z',
        };
        releases.push(rec);
        return rec;
      },
      async promote(_ctx, input) {
        assert.equal(input.bootstrap, true);
        const idx = releases.findIndex((r) => r.id === input.releaseId);
        const rec = releases[idx]!;
        const active: ReleaseRecord = { ...rec, state: 'active', promotedAt: '2023-11-14T22:13:20.000Z' };
        releases[idx] = active;
        activeByName.set(rec.name, rec.agentDefId);
        if (defaultId === undefined) defaultId = rec.agentDefId;
        return active;
      },
    };

    const kernel: SeedsKernel = {
      getPort<T>(port: string): T | undefined {
        if (port === EXECUTOR_PORT) return executor as T;
        if (port === RELEASES_PORT) return releasesPort as T;
        return undefined;
      },
    };

    const seeds: ResolvedDomainSeeds = {
      ...NO_SEEDS,
      agentDefs: [{ name: 'default', instructions: 'Be helpful.' }],
    };

    const first = await applyDomainSeeds(kernel, fakeCtx(), seeds);
    assert.equal(first.agentDefsRegistered, 1);
    assert.equal(first.agentDefsActivated, 1);
    assert.equal(releases.length, 1);
    assert.equal(releases[0]?.state, 'active');
    assert.equal(releases[0]?.agentDefId, 'default@v1');
    assert.equal(defaultId, 'default@v1');

    // Re-applying is idempotent and creates no extra release.
    const second = await applyDomainSeeds(kernel, fakeCtx(), seeds);
    assert.equal(second.agentDefsRegistered, 0);
    assert.equal(second.agentDefsActivated, 0);
    assert.equal(releases.length, 1);

    // When allowBootstrapWithoutEval is false (CODE_EVAL_GATE_REQUIRED), seeding still activates the agent def.
    const strictKernel: SeedsKernel = {
      getPort<T>(port: string): T | undefined {
        if (port === EXECUTOR_PORT) return executor as T;
        if (port === RELEASES_PORT) {
          return {
            ...releasesPort,
            async promote() {
              throw Object.assign(new Error('eval gate required'), { code: CODE_EVAL_GATE_REQUIRED });
            },
          } as T;
        }
        return undefined;
      },
    };
    const fallbackSeeds: ResolvedDomainSeeds = {
      ...NO_SEEDS,
      agentDefs: [{ name: 'secondary', instructions: 'Secondary agent.' }],
    };
    const third = await applyDomainSeeds(strictKernel, fakeCtx(), fallbackSeeds);
    assert.equal(third.agentDefsActivated, 1);
    assert.equal(activeByName.get('secondary'), 'secondary@v1');
  });
});
