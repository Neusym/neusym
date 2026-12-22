import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BUDGET_PORT, type BudgetLedger, type BudgetPort } from '@neusym/contract-budget';
import { EXECUTOR_PORT, type AgentDefRecord, type ExecutorPort } from '@neusym/contract-executor';
import { GRANTS_PORT, type GrantRecord, type GrantsPort, type StandingSealRecord } from '@neusym/contract-grants';
import type { ResolvedDomainSeeds } from '@neusym/loader';
import type { OperatorActedPayload, RuntimeContext, StoredEvent } from '@neusym/sdk';
import {
  applyDomainSeeds,
  applySeedEntries,
  parseSeedSelector,
  type SeedsApplyKernel,
  compareDomainSeeds,
  describeSeedDifference,
  narrowDomainSeeds,
  summarizeSeedDrift,
} from '../src/index.js';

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

const ctx = {
  tenantId: 't1',
  actorId: 'loader',
  traceId: 'tr-1',
  mode: 'live',
  nowMs: () => 1_700_000_000_000,
  nowIso: () => '2023-11-14T22:13:20.000Z',
  nextId: (prefix = 'id') => `${prefix}-1`,
} as unknown as RuntimeContext;

/** An in-memory store behind the three ports the test seeds: agent definitions, budget scopes, seals and grants. */
function fakeKernel() {
  const defs: AgentDefRecord[] = [];
  const active = new Map<string, string>();
  const ledgers = new Map<string, BudgetLedger>();
  const seals = new Map<string, StandingSealRecord>();
  const grants = new Map<string, GrantRecord>();
  const executor: Partial<ExecutorPort> = {
    async listAgentDefs(_c, name) {
      return defs.filter((d) => d.name === name);
    },
    async registerAgentDef(_c, input) {
      const name = input.name ?? 'default';
      const version = defs.filter((d) => d.name === name).length + 1;
      const { name: _n, ...rest } = input;
      const rec: AgentDefRecord = { id: `${name}@v${version}`, name, version, ...rest, specHash: 'h', createdAt: '' };
      defs.push(rec);
      return rec;
    },
    async getActiveAgentDef(_c, name) {
      const id = active.get(name ?? 'default');
      const d = defs.find((x) => x.id === id);
      return d ? { name: d.name, agentDefId: d.id, version: d.version, activatedAt: '' } : undefined;
    },
    async setActiveAgentDef(_c, input) {
      const d = defs.find((x) => x.id === input.agentDefId)!;
      active.set(d.name, d.id);
      return { name: d.name, agentDefId: d.id, version: d.version, activatedAt: '' };
    },
  };
  const budget: Partial<BudgetPort> = {
    async getScopeBudget(_c, scopeId) {
      return ledgers.get(scopeId);
    },
    async setScopeBudget(_c, scopeId, limits) {
      const prev = ledgers.get(scopeId);
      const ledger = { scopeId, limits: { ...limits }, usedSteps: prev?.usedSteps ?? 0, usedActions: 0, usedTokens: 0, usedCostUsd: 0 };
      ledgers.set(scopeId, ledger);
      return ledger;
    },
  };
  const grantsPort: Partial<GrantsPort> = {
    async getStandingSeal(_c, id) {
      return seals.get(id);
    },
    async issueStandingSeal(_c, input) {
      const rec: StandingSealRecord = {
        id: input.id!,
        tenantId: 't1',
        workKind: input.workKind,
        policyVersion: input.policyVersion ?? 'v1',
        tools: [...input.tools],
        effects: input.effects ? [...input.effects] : ['execute'],
        active: true,
        createdAt: '',
        updatedAt: '',
      };
      seals.set(rec.id, rec);
      return rec;
    },
    async getGrant(_c, id) {
      return grants.get(id);
    },
    async issueGrant(_c, input) {
      const rec: GrantRecord = {
        id: input.id!,
        tenantId: 't1',
        version: 1,
        policyVersion: 'v1',
        status: 'active',
        tools: [...input.tools],
        effects: input.effects ? [...input.effects] : ['execute'],
        usedCount: 0,
        createdAt: '',
        updatedAt: '',
      };
      grants.set(rec.id, rec);
      return rec;
    },
  };
  const ports: Record<string, unknown> = { [EXECUTOR_PORT]: executor, [BUDGET_PORT]: budget, [GRANTS_PORT]: grantsPort };
  const acts: OperatorActedPayload[] = [];
  const kernel: SeedsApplyKernel = {
    getPort: <T>(port: string) => ports[port] as T | undefined,
    async recordOperatorAct(_c, act) {
      acts.push(act);
      return { seq: acts.length, id: `ev-${acts.length}` } as StoredEvent;
    },
  };
  return { kernel, defs, active, ledgers, seals, grants, acts };
}

const SEEDS: ResolvedDomainSeeds = {
  ...NO_SEEDS,
  agentDefs: [
    { name: 'writer', instructions: 'Write the change.', effort: 'high', toolAllowlist: ['b.read', 'a.read', 'a.read'] },
    { name: 'checker', instructions: 'Check the change.' },
  ],
  budgetScopes: [{ scopeId: 'nightly', maxSteps: 50 }],
  standingSeals: [{ id: 'seal-docs', workKind: 'docs', tools: ['docs.read'] }],
  grants: [{ id: 'grant-read', tools: ['notes.read'], effects: ['read'] }],
  credentialRefs: [{ id: 'ref-1', target: 'api', vaultKey: 'API_TOKEN' }],
};

describe('@neusym/operator compareDomainSeeds', () => {
  it('finds nothing in a store just seeded from the same declarations, and reports every entry absent before', async () => {
    const { kernel } = fakeKernel();
    const before = await compareDomainSeeds(kernel, ctx, SEEDS);
    assert.equal(before.drift, 0);
    assert.deepEqual(
      before.differences.map((d) => [d.state, `${d.kind}:${d.id}`]),
      [
        ['absent', 'agent-def:checker'],
        ['absent', 'agent-def:writer'],
        ['absent', 'budget-scope:nightly'],
        ['absent', 'standing-seal:seal-docs'],
        ['absent', 'grant:grant-read'],
      ]
    );
    assert.equal(summarizeSeedDrift(before), undefined);

    // Seeded (credential refs aside: this kernel binds no secrets@1), nothing differs. Credential
    // refs are never compared, so the comparison needs no secrets@1 either.
    const { kernel: seeded } = fakeKernel();
    await applyDomainSeeds(seeded, ctx, { ...SEEDS, credentialRefs: [] });
    const after = await compareDomainSeeds(seeded, ctx, SEEDS);
    assert.deepEqual(after.differences, []);
    assert.deepEqual(after.notCompared, []);
  });

  it('reports a changed and an inactive version, a changed seal and limits, and a revoked grant, by field name only', async () => {
    const f = fakeKernel();
    await applyDomainSeeds(f.kernel, ctx, { ...SEEDS, credentialRefs: [] });
    const changed: ResolvedDomainSeeds = {
      ...SEEDS,
      agentDefs: [
        { name: 'writer', instructions: 'Write the change.', effort: 'max', toolAllowlist: ['a.read', 'b.read'] },
        { name: 'checker', instructions: 'Check the change.' },
      ],
      budgetScopes: [{ scopeId: 'nightly', maxSteps: 80, maxCostUsd: 2 }],
      standingSeals: [{ id: 'seal-docs', workKind: 'docs', tools: ['docs.read', 'docs.write'] }],
    };
    // A later version of checker went live (as a promotion would make it): the declared one is inactive.
    const v2 = await f.kernel.getPort<ExecutorPort>(EXECUTOR_PORT)!.registerAgentDef!(ctx, {
      name: 'checker',
      instructions: 'Check the change twice.',
    });
    f.active.set('checker', v2.id);
    // Spent before the limits change: never compared.
    f.ledgers.set('nightly', { ...f.ledgers.get('nightly')!, usedSteps: 12 });
    f.grants.set('grant-read', { ...f.grants.get('grant-read')!, status: 'revoked' });

    const report = await compareDomainSeeds(f.kernel, ctx, changed);
    assert.equal(report.drift, 5);
    assert.deepEqual(report.differences, [
      { kind: 'agent-def', id: 'checker', state: 'inactive', declaredVersionId: 'checker@v1', activeVersionId: 'checker@v2' },
      { kind: 'agent-def', id: 'writer', state: 'changed', fields: ['effort'], activeVersionId: 'writer@v1' },
      { kind: 'budget-scope', id: 'nightly', state: 'changed', fields: ['maxCostUsd', 'maxSteps'] },
      { kind: 'standing-seal', id: 'seal-docs', state: 'changed', fields: ['tools'] },
      { kind: 'grant', id: 'grant-read', state: 'revoked' },
    ]);
    assert.equal(
      describeSeedDifference(report.differences[1]!),
      'the store differs in effort (active: writer@v1)'
    );
    assert.equal(
      summarizeSeedDrift(report, 2),
      '5 seeds differ from the store for tenant t1: inactive agent-def:checker, changed agent-def:writer, and 3 more'
    );
    // Field names, never values: nothing declared or stored is in the report.
    const text = JSON.stringify(report);
    for (const value of ['"max"', '"high"', 'docs.write', 'Check the change', 'API_TOKEN', '80']) {
      assert.ok(!text.includes(value), `${value} is not in the report`);
    }
  });

  it('narrows the seeds to one declared entry', () => {
    const one = narrowDomainSeeds(SEEDS, 'agent-def', 'checker');
    assert.deepEqual(one.agentDefs.map((d) => d.name), ['checker']);
    assert.deepEqual([one.budgetScopes, one.grants, one.credentialRefs], [[], [], []]);
    assert.deepEqual(narrowDomainSeeds(SEEDS, 'grant', 'nope').grants, []);
  });

  it('applies the named entries only, as the operator, records it once, and changes nothing the second time', async () => {
    const f = fakeKernel();
    await applyDomainSeeds(f.kernel, ctx, { ...SEEDS, credentialRefs: [] });
    const changed: ResolvedDomainSeeds = {
      ...SEEDS,
      agentDefs: [
        { name: 'writer', instructions: 'Write the change.', effort: 'max', toolAllowlist: ['a.read', 'b.read'] },
        { name: 'checker', instructions: 'Check the change twice.' },
      ],
      budgetScopes: [{ scopeId: 'nightly', maxSteps: 80 }],
    };
    const only = ['agent-def:writer', 'budget-scope:nightly'].map(parseSeedSelector);
    const first = await applySeedEntries(f.kernel, ctx, changed, { only, reason: ' the file was fixed ' });
    assert.deepEqual(
      first.results.map((r) => [`${r.kind}:${r.id}`, r.outcome, r.before, r.ids]),
      [
        ['agent-def:writer', 'applied', 'changed', ['writer@v2']],
        ['budget-scope:nightly', 'applied', 'changed', ['nightly']],
      ]
    );
    assert.deepEqual(first.recorded, { eventId: 'ev-1', seq: 1 });
    assert.deepEqual(f.acts, [
      {
        action: 'seeds.apply',
        reason: 'the file was fixed',
        subjects: [
          { ref: 'agent-def:writer', outcome: 'applied', ids: ['writer@v2'] },
          { ref: 'budget-scope:nightly', outcome: 'applied', ids: ['nightly'] },
        ],
      },
    ]);
    // checker was not named: it still differs.
    assert.deepEqual(
      (await compareDomainSeeds(f.kernel, ctx, changed)).differences.map((d) => `${d.state} ${d.kind}:${d.id}`),
      ['changed agent-def:checker']
    );
    const second = await applySeedEntries(f.kernel, ctx, changed, { only, reason: 'again' });
    assert.deepEqual(second.results.map((r) => r.outcome), ['unchanged', 'unchanged']);
    assert.equal(second.recorded, undefined);
    assert.equal(f.acts.length, 1);

    assert.deepEqual(parseSeedSelector('policy-rule:a:b'), { kind: 'policy-rule', id: 'a:b' });
    assert.throws(() => parseSeedSelector('agent:writer'), /A seed is named <kind>:<id>/);
    await assert.rejects(applySeedEntries(f.kernel, ctx, changed, { only, reason: ' ' }), /reason/);
    await assert.rejects(
      applySeedEntries(f.kernel, ctx, changed, { only: [parseSeedSelector('grant:other')], reason: 'r' }),
      /No seed grant:other is declared/
    );
  });
});
