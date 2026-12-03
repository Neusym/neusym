import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { phaseSocketKey, type CompositionPlan } from '@neusym/sdk';
import { PLATFORM_LEVEL_POLICY, PLATFORM_LEVEL_RULES } from '../src/index.js';

function makePlan(overrides: Partial<CompositionPlan>): CompositionPlan {
  return {
    profile: { id: 'test', version: '0.1.0', description: 'test', bindings: {} },
    level: 'empty',
    kits: [],
    drivers: new Map(),
    portProviders: new Map(),
    portCapabilities: new Map(),
    portContracts: new Map(),
    points: new Map(),
    events: new Map(),
    runPoints: new Set(),
    contributedPhases: new Set(),
    authorities: new Map(),
    systemStoreGrants: new Set(),
    collections: new Map(),
    resolvedKitConfigs: new Map(),
    ...overrides,
  };
}

const check = (plan: Partial<CompositionPlan>) => PLATFORM_LEVEL_RULES.flatMap((r) => r.check(makePlan(plan)));

describe('@neusym/contract-levels (the platform level policy)', () => {
  it('review needs the read-only safety ports and guard phases', () => {
    const missing = check({ level: 'review' });
    assert.ok(missing.some((d) => d.rule === 'Z5' && d.subject === 'secrets@1'));
    // The kits that only scrub or check text ask for redactor@1, optionally: a review workspace has one.
    assert.ok(missing.some((d) => d.rule === 'Z5' && d.subject === 'redactor@1'));
    assert.ok(missing.some((d) => d.rule === 'Z5' && d.subject === phaseSocketKey('action.authorize', 'guard', 'taint')));
  });

  it('draft needs goals, artifacts, a task.complete authority and validators', () => {
    const missing = check({ level: 'draft' });
    assert.ok(missing.some((d) => d.rule === 'Z6' && d.subject === 'task.complete'));
    assert.ok(missing.some((d) => d.rule === 'Z6' && d.subject === 'goals@1'));
  });

  it('execute needs an action.authorize authority, grants, operations, audit and journaling', () => {
    const missing = check({ level: 'execute', authorities: new Map([['task.complete', 'gate-a']]) });
    assert.ok(missing.some((d) => d.rule === 'Z7' && d.subject === 'action.authorize'));
    assert.ok(missing.some((d) => d.rule === 'Z7' && d.subject === phaseSocketKey('action.execute', 'intercept', 'journal')));
  });

  it('commit needs approvals and a notifier', () => {
    const missing = check({
      level: 'commit',
      authorities: new Map([
        ['task.complete', 'gate-a'],
        ['action.authorize', 'gate-b'],
      ]),
    });
    assert.ok(missing.some((d) => d.rule === 'Z8' && d.subject === 'notifier@1'));
    assert.ok(missing.some((d) => d.rule === 'Z8' && d.subject === 'approvals@1'));
  });

  it('requires no output.release taint guard: no defined behaviour backs one yet', () => {
    assert.ok(
      !PLATFORM_LEVEL_POLICY.review.phases.some((p) => p.point === 'output.release' && p.phase === 'taint')
    );
  });
});
