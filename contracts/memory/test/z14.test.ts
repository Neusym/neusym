import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { CompositionPlan, KitManifest } from '@neusym/sdk';
import { Z14_NO_MEMORY_IN_GUARDS } from '../src/index.js';

type Stage = { point: string; kind: 'guard' | 'intercept' | 'filter' | 'collect'; stage: string; phase: string };

function kit(id: string, over: { provides?: string[]; requires?: string[]; optional?: string[]; contributes?: Stage[] }): KitManifest {
  return {
    id,
    provides: over.provides ?? [],
    requires: over.requires ?? [],
    optional: over.optional ?? [],
    contributes: over.contributes ?? [],
    events: { publishes: [], listens: [] },
  } as unknown as KitManifest;
}

function plan(kits: KitManifest[]): CompositionPlan {
  const portProviders = new Map<string, string>();
  for (const k of kits) for (const p of k.provides) portProviders.set(p, `kit:${k.id}`);
  return { kits, portProviders, resolvedKitConfigs: new Map() } as unknown as CompositionPlan;
}

const subjects = (p: CompositionPlan) => [...new Set(Z14_NO_MEMORY_IN_GUARDS.check(p).map((d) => d.subject))].sort();

const guard: Stage = { point: 'action.authorize', kind: 'guard', stage: 'g', phase: 'policy' };
const memoryKit = kit('memory', { provides: ['memory@1'] });

describe('@neusym/contract-memory Z14 (contract review #16)', () => {
  it('flags a guard that reaches memory through a provider that also provides memory@1', () => {
    const facts = kit('facts-and-memory', { provides: ['facts@1', 'memory@1'] });
    const guardKit = kit('fact-guard', { requires: ['facts@1'], contributes: [guard] });
    assert.deepEqual(subjects(plan([facts, guardKit])), ['fact-guard']);
  });

  it('flags filter and intercept stages that read memory, not collectors', () => {
    const taint = kit('memory-taint', {
      requires: ['memory@1'],
      contributes: [{ point: 'context.build', kind: 'filter', stage: 't', phase: 'taint' }],
    });
    const gate = kit('memory-gate', {
      optional: ['retrieval@1'],
      contributes: [{ point: 'action.execute', kind: 'intercept', stage: 'g', phase: 'mode-gate' }],
    });
    const collector = kit('memory-collector', {
      requires: ['memory@1'],
      contributes: [{ point: 'context.build', kind: 'collect', stage: 'c', phase: 'knowledge' }],
    });
    const retrieval = kit('retrieval', { provides: ['retrieval@1'], requires: ['memory@1'] });
    assert.deepEqual(subjects(plan([memoryKit, retrieval, taint, gate, collector])), ['memory-gate', 'memory-taint']);
  });

  it('still allows a guard whose dependencies never reach memory', () => {
    const scopes = kit('tenancy', { provides: ['scopes@1'] });
    const guardKit = kit('policy', { requires: ['scopes@1'], contributes: [guard] });
    assert.deepEqual(subjects(plan([memoryKit, scopes, guardKit])), []);
  });
});
