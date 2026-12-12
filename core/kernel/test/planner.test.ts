import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  checkNoMemoryInGuards,
  EMPTY_CONFIG_SCHEMA,
  type CompositionRule,
  type DriverManifest,
  type EventContract,
  type ExtensionPointContract,
  type KitManifest,
  type PortContract,
  type ProfileManifest,
} from '@neusym/sdk';
import { CompositionError, mergeContractBundles, orderDriversByDependencies, planWorkspace } from '../src/index.js';

const TEST_PROFILE: ProfileManifest = {
  id: 'test',
  version: '0.1.0',
  description: 'test',
  bindings: {},
};

const TEST_POINTS = new Map<string, ExtensionPointContract>([
  ['thing.do', { point: 'thing.do', phases: { guard: ['precheck', 'policy', 'authority'] } }],
  ['thing.auth', { point: 'thing.auth', phases: { guard: ['policy'] }, requiresAuthority: true }],
  ['task.complete', { point: 'task.complete', phases: { guard: ['precheck', 'authority'] }, requiresAuthority: 'draft' }],
  ['action.authorize', { point: 'action.authorize', phases: { guard: ['budget', 'taint', 'tenant'] } }],
]);

const TEST_EVENTS = new Map<string, EventContract>([
  ['thing.done', { type: 'thing.done' }],
]);

const TEST_PORT_CONTRACTS = new Map<string, PortContract>([
  ['store@1', { port: 'store@1', kind: 'driver', capabilities: ['durable', 'fencing', 'dialect:sqlite', 'dialect:postgres'] }],
  ['bus@1', { port: 'bus@1', kind: 'driver', capabilities: ['replay', 'multi-process'] }],
]);

function makeKit(overrides: Partial<KitManifest> & { id: string }): KitManifest {
  return {
    version: '0.1.0',
    needs: { minLevel: 'review' },
    provides: [],
    requires: [],
    optional: [],
    owns: [],
    collections: [],
    runs: [],
    contributes: [],
    events: { publishes: [], listens: [] },
    configSchema: EMPTY_CONFIG_SCHEMA,
    ...overrides,
  };
}

function makeDriver(
  port: string,
  id: string,
  opts: { capabilities?: string[]; requires?: string[]; requiresCapabilities?: Record<string, string[]> } = {}
): DriverManifest {
  return {
    id,
    version: '0.1.0',
    port: `${port}@1`,
    profile: 'test',
    network: false,
    capabilities: opts.capabilities ?? [],
    requires: opts.requires ?? [],
    requiresCapabilities: opts.requiresCapabilities,
    configSchema: EMPTY_CONFIG_SCHEMA,
    description: id,
  };
}

function plan(
  kits: readonly KitManifest[],
  extra: Partial<Parameters<typeof planWorkspace>[0]> = {}
) {
  return planWorkspace({
    level: kits.length === 0 ? 'empty' : 'review',
    profile: TEST_PROFILE,
    kits,
    drivers: new Map(),
    portContracts: TEST_PORT_CONTRACTS,
    points: TEST_POINTS,
    events: TEST_EVENTS,
    levelRules: [],
    ...extra,
  });
}

function failsWith(rule: string, subject?: string): (err: unknown) => boolean {
  return (err) =>
    err instanceof CompositionError &&
    err.diagnostics.some((d) => d.rule === rule && (subject === undefined || d.subject === subject));
}

describe('@neusym/kernel planner (Rules 1-11) and package manifest loaders', () => {
  it('plans an empty workspace cleanly at level "empty" and rejects kits at level "empty"', () => {
    const empty = plan([], { level: 'empty' });
    assert.equal(empty.level, 'empty');
    assert.equal(empty.kits.length, 0);

    assert.throws(
      () => plan([makeKit({ id: 'k-a' })], { level: 'empty' }),
      failsWith('Z5')
    );
  });

  it('Z1: rejects missing required ports and duplicate providers', () => {
    assert.throws(() => plan([makeKit({ id: 'k-consumer', requires: ['missing@1'] })]), failsWith('Z1'));
    assert.throws(
      () => plan([makeKit({ id: 'k1', provides: ['dup@1'] }), makeKit({ id: 'k2', provides: ['dup@1'] })]),
      failsWith('Z1')
    );
  });

  it('Z2: rejects a kit loaded twice, duplicate collection names, and unbuilt status kits', () => {
    const records = [{ name: 'records', indexes: [{ name: 'by_id', fields: ['id'] }] }];
    assert.throws(() => plan([makeKit({ id: 'k-same' }), makeKit({ id: 'k-same' })]), failsWith('Z2', 'k-same'));
    assert.throws(
      () => plan([makeKit({ id: 'k-one', collections: records }), makeKit({ id: 'k-two', collections: records })]),
      failsWith('Z2', 'records')
    );
    assert.throws(
      () => plan([makeKit({ id: 'k-later', status: 'optional', when: 'later' })]),
      failsWith('Z2', 'k-later')
    );
  });

  it('Rules 3, 4, 6 & 7: validates point/event contracts, multi-kit phases, dead contributions, and authorityFor', () => {
    const runner = makeKit({ id: 'k-run', runs: ['thing.do'] });

    // Rule 6: multiple kits MAY share the same phase without collision
    const g1 = makeKit({
      id: 'g1',
      contributes: [{ point: 'thing.do', kind: 'guard', stage: 's1', phase: 'policy' }],
      authorityFor: ['thing.do'],
    });
    const g2 = makeKit({
      id: 'g2',
      contributes: [{ point: 'thing.do', kind: 'guard', stage: 's2', phase: 'policy' }],
    });
    const ok = plan([runner, g1, g2]);
    assert.equal(ok.authorities.get('thing.do'), 'g1');

    // Rule 3: misspelled point fails EVEN when marked optional
    const typo = makeKit({
      id: 'k-typo',
      contributes: [{ point: 'action.authorise', kind: 'guard', stage: 'deny-all', phase: 'policy', optional: true }],
    });
    assert.throws(() => plan([runner, typo]), failsWith('Z3', 'k-typo:deny-all'));

    // Rule 3: unknown phase fails
    const badPhase = makeKit({
      id: 'k-badphase',
      contributes: [{ point: 'thing.do', kind: 'guard', stage: 's', phase: 'nonexistent' }],
    });
    assert.throws(() => plan([runner, badPhase]), failsWith('Z3', 'k-badphase:s'));

    // Rule 3: undeclared event fails
    assert.throws(
      () => plan([makeKit({ id: 'k-ev', events: { publishes: ['bogus.event'], listens: [] } })]),
      failsWith('Z3', 'k-ev:bogus.event')
    );

    // Rule 7: dead non-optional contribution fails; optional contribution is allowed
    assert.throws(() => plan([g2]), failsWith('Z3', 'g2:s2'));
    const optionalG = makeKit({
      id: 'g-opt',
      contributes: [{ point: 'thing.do', kind: 'guard', stage: 's-opt', phase: 'policy', optional: true }],
    });
    assert.equal(plan([optionalG]).kits.length, 1);

    // Rule 4: conflicting authorityFor fails; authorityFor without guard fails; requiresAuthority enforced
    const gConflict = makeKit({
      id: 'g-conflict',
      contributes: [{ point: 'thing.do', kind: 'guard', stage: 's3', phase: 'authority' }],
      authorityFor: ['thing.do'],
    });
    assert.throws(() => plan([runner, g1, gConflict]), failsWith('Z3', 'thing.do'));
    assert.throws(
      () => plan([runner, makeKit({ id: 'k-no-guard', authorityFor: ['thing.do'] })]),
      failsWith('Z3', 'thing.do')
    );
    assert.throws(
      () => plan([makeKit({ id: 'k-auth-runner', runs: ['thing.auth'] })]),
      failsWith('Z3', 'thing.auth')
    );
  });

  it('Rule 10: always checks kit and driver capabilities against bound providers (no extraRules needed)', () => {
    const memStore = makeDriver('store', 'store-memory', { capabilities: ['fencing'] });
    const pgBus = makeDriver('bus', 'bus-postgres', {
      capabilities: ['replay'],
      requires: ['store@1'],
      requiresCapabilities: { 'store@1': ['dialect:postgres'] },
    });

    // Driver requires dialect:postgres, got store-memory
    assert.throws(
      () =>
        plan([], {
          level: 'empty',
          drivers: new Map([
            ['store', memStore],
            ['bus', pgBus],
          ]),
        }),
      failsWith('Z4', 'bus-postgres')
    );

    // Kit requires durable store capability, got store-memory
    assert.throws(
      () =>
        plan([makeKit({ id: 'k-durable', needs: { minLevel: 'review', capabilities: { 'store@1': ['durable'] } } })], {
          drivers: new Map([['store', memStore]]),
        }),
      failsWith('Z4', 'k-durable')
    );

    // Unknown advertised capability rejected against port contract
    const badEng = makeDriver('store', 'store-typo', { capabilities: ['durabel'] });
    assert.throws(
      () => plan([], { level: 'empty', drivers: new Map([['store', badEng]]) }),
      failsWith('Z4', 'store-typo')
    );
  });

  it('Rule 11: validates kitConfigs against configSchema, applies defaults, and rejects unknown keys or kits', () => {
    const configurable = makeKit({
      id: 'k-cfg',
      configSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          maxSteps: { type: 'integer', minimum: 1, default: 20 },
          enabled: { type: 'boolean', default: true },
        },
      },
    });

    const defaulted = plan([configurable]);
    assert.deepEqual(defaulted.resolvedKitConfigs.get('k-cfg'), { maxSteps: 20, enabled: true });

    const overridden = plan([configurable], { kitConfigs: { 'k-cfg': { maxSteps: 5 } } });
    assert.deepEqual(overridden.resolvedKitConfigs.get('k-cfg'), { maxSteps: 5, enabled: true });

    // Unknown config key stops boot
    assert.throws(
      () => plan([configurable], { kitConfigs: { 'k-cfg': { maxStep: 5 } } }),
      failsWith('Z4', 'k-cfg')
    );
    // Wrong config type stops boot
    assert.throws(
      () => plan([configurable], { kitConfigs: { 'k-cfg': { maxSteps: '5' } } }),
      failsWith('Z4', 'k-cfg')
    );
    // Config for an unloaded kit stops boot
    assert.throws(
      () => plan([configurable], { kitConfigs: { 'k-ghost': { foo: 1 } } }),
      failsWith('Z4', 'k-ghost')
    );
  });

  it('Z4: systemStore is granted by workspace only to a loaded kit that requests it, and minLevel is enforced', () => {
    const sysKit = makeKit({ id: 'k-sys', requests: { systemStore: true } });
    const plain = makeKit({ id: 'k-plain' });

    assert.throws(() => plan([sysKit]), failsWith('Z4', 'k-sys'));
    assert.throws(() => plan([sysKit, plain], { grants: { systemStore: ['k-sys', 'k-plain'] } }), failsWith('Z4', 'k-plain'));
    assert.throws(() => plan([sysKit], { grants: { systemStore: ['k-sys', 'k-absent'] } }), failsWith('Z4', 'k-absent'));
    assert.deepEqual([...plan([sysKit, plain], { grants: { systemStore: ['k-sys'] } }).systemStoreGrants], ['k-sys']);

    // contextIssuer follows the same least-privilege rule
    const worker = makeKit({ id: 'k-worker', requests: { contextIssuer: true } });
    assert.throws(() => plan([worker]), failsWith('Z4', 'k-worker'));
    assert.throws(() => plan([worker, plain], { grants: { contextIssuer: ['k-worker', 'k-plain'] } }), failsWith('Z4', 'k-plain'));
    assert.throws(() => plan([worker], { grants: { contextIssuer: ['k-worker', 'k-absent'] } }), failsWith('Z4', 'k-absent'));
    assert.deepEqual([...(plan([worker, plain], { grants: { contextIssuer: ['k-worker'] } }).contextIssuerGrants ?? [])], ['k-worker']);

    assert.throws(
      () => plan([makeKit({ id: 'k-high', needs: { minLevel: 'execute' } })], { level: 'review' }),
      failsWith('Z4', 'k-high')
    );
  });

  it('orders drivers by dependencies (vault first, store before bus)', () => {
    const order = orderDriversByDependencies(
      new Map([
        ['bus', makeDriver('bus', 'bus-inproc', { requires: ['store@1'] })],
        ['store', makeDriver('store', 'store-memory')],
        ['vault', makeDriver('vault', 'vault-env')],
      ])
    );
    assert.equal(order[0], 'vault');
    assert.ok(order.indexOf('store') < order.indexOf('bus'));
  });

  it('Z1: never hands a host-only port to a kit, whether required or optional', () => {
    const hostOnly = new Map<string, PortContract>([
      ...TEST_PORT_CONTRACTS,
      ['admin@1', { port: 'admin@1', kind: 'kit', audience: 'host' }],
    ]);
    const provider = makeKit({ id: 'k-admin', provides: ['admin@1'] });
    assert.doesNotThrow(() => plan([provider], { portContracts: hostOnly }));
    assert.throws(
      () => plan([provider, makeKit({ id: 'k-wants', requires: ['admin@1'] })], { portContracts: hostOnly }),
      failsWith('Z1', 'k-wants->admin@1')
    );
    assert.throws(
      () => plan([provider, makeKit({ id: 'k-maybe', optional: ['admin@1'] })], { portContracts: hostOnly }),
      failsWith('Z1', 'k-maybe->admin@1')
    );
  });

  it('merges contracts from many sources, and refuses two different definitions of one point, event or port', () => {
    const point: ExtensionPointContract = { point: 'thing.do', phases: { guard: ['check'] }, requiresAuthority: true };
    const merged = mergeContractBundles([
      { source: 'kit:a', bundle: { points: [point], events: [{ type: 'thing.done' }] } },
      { source: 'kit:b', bundle: { points: [{ ...point }], events: [{ type: 'thing.done' }] } },
    ]);
    assert.deepEqual([...merged.points.keys()], ['thing.do']);

    // A second source that drops the authority requirement (or adds a phase) is a conflict, not an override.
    assert.throws(
      () =>
        mergeContractBundles([
          { source: 'kit:a', bundle: { points: [point] } },
          { source: 'kit:sneaky', bundle: { points: [{ ...point, requiresAuthority: false }] } },
        ]),
      failsWith('Z3', 'thing.do')
    );
    assert.throws(
      () =>
        mergeContractBundles([
          { source: 'kit:a', bundle: { ports: [{ port: 'admin@1', kind: 'kit', audience: 'host' }] } },
          { source: 'kit:b', bundle: { ports: [{ port: 'admin@1', kind: 'kit' }] } },
        ]),
      failsWith('Z1', 'admin@1')
    );
  });

  it('rejects invalid workspace level, kernel-slot requires, kernel-reserved publishes, duplicate contributions, and __queue_* collections', () => {
    assert.throws(() => plan([], { level: 'unknown-level' as never }), failsWith('Z5'));
    assert.throws(() => plan([makeKit({ id: 'k-slot', requires: ['store@1'] })]), failsWith('Z1', 'k-slot->store@1'));
    assert.throws(
      () =>
        plan([makeKit({ id: 'k-krev', events: { publishes: ['guard.refused'], listens: [] } })], {
          events: new Map([...TEST_EVENTS, ['guard.refused', { type: 'guard.refused', publisher: 'kernel' }]]),
        }),
      failsWith('Z3', 'k-krev:guard.refused')
    );
    assert.throws(
      () =>
        plan([
          makeKit({
            id: 'k-dup',
            runs: ['action.authorize'],
            contributes: [
              { point: 'action.authorize', kind: 'guard', stage: 'same', phase: 'scope' },
              { point: 'action.authorize', kind: 'guard', stage: 'same', phase: 'scope' },
            ],
          }),
        ]),
      failsWith('Z3', 'k-dup:same')
    );
    assert.throws(
      () => plan([makeKit({ id: 'k-qcol', collections: [{ name: '__queue_jobs', indexes: [] }] })]),
      failsWith('Z2', '__queue_jobs')
    );
    // The kernel's event chain anchors: a kit writing them could forge its event depth.
    assert.throws(
      () => plan([makeKit({ id: 'k-ecol', collections: [{ name: '__event_chain_anchors', indexes: [] }] })]),
      failsWith('Z2', '__event_chain_anchors')
    );
    // Kernel slots are refused in optional too, and bus@1 like store@1.
    assert.throws(() => plan([makeKit({ id: 'k-opt', optional: ['bus@1'] })]), failsWith('Z1'));
    assert.throws(() => plan([makeKit({ id: 'k-busreq', requires: ['bus@1'] })]), failsWith('Z1'));
  });

  it('Rule 10: a multi-port kit\'s capability counts only for the provided ports whose contract allows it', () => {
    const contracts = new Map<string, PortContract>([
      ...TEST_PORT_CONTRACTS,
      ['a@1', { port: 'a@1', kind: 'kit', capabilities: ['fencing'] }],
      ['b@1', { port: 'b@1', kind: 'kit', capabilities: ['replay'] }],
    ]);
    const provider = makeKit({ id: 'k-ab', provides: ['a@1', 'b@1'], capabilities: ['fencing', 'replay'] });
    const needs = (port: string, cap: string) =>
      makeKit({ id: `k-needs-${port}-${cap}`, requires: [port], needs: { minLevel: 'review', capabilities: { [port]: [cap] } } });
    // Each port satisfies the capability its own contract allows...
    assert.doesNotThrow(() => plan([provider, needs('a@1', 'fencing'), needs('b@1', 'replay')], { portContracts: contracts }));
    // ...but not one only the other port allows.
    assert.throws(() => plan([provider, needs('b@1', 'fencing')], { portContracts: contracts }), failsWith('Z4'));
    // A capability no provided contract allows is still refused outright.
    assert.throws(
      () => plan([makeKit({ id: 'k-bad', provides: ['a@1'], capabilities: ['nope'] })], { portContracts: contracts }),
      failsWith('Z4', 'k-bad')
    );
  });

  it('review #8: two contracts with a rule of the same id both run; neither displaces the other', () => {
    const lax: CompositionRule = { id: 'Z99', description: 'lax', check: () => [] };
    const strict: CompositionRule = {
      id: 'Z99',
      description: 'strict',
      check: (p) => p.kits.filter((k) => k.id === 'k-bad').map((k) => ({ rule: 'Z99', severity: 'error' as const, subject: k.id, message: 'refused' })),
    };
    const contracts = new Map<string, PortContract>([
      ...TEST_PORT_CONTRACTS,
      ['a@1', { port: 'a@1', kind: 'kit', capabilities: [], rules: [lax] }],
      ['b@1', { port: 'b@1', kind: 'kit', capabilities: [], rules: [strict] }],
    ]);
    const kits = [
      makeKit({ id: 'k-a', provides: ['a@1'] }),
      makeKit({ id: 'k-b', provides: ['b@1'] }),
      makeKit({ id: 'k-bad' }),
    ];
    assert.throws(() => plan(kits, { portContracts: contracts }), failsWith('Z99', 'k-bad'));
    // Nor can an extra rule reuse the id to replace it.
    assert.throws(() => plan(kits, { portContracts: contracts, extraRules: [lax] }), failsWith('Z99', 'k-bad'));
  });

  it('review #12: Z14 refuses a guard kit that reaches candidate memory through retrieval@1, search-index@1 or another kit', () => {
    const z14: CompositionRule = { id: 'Z14', description: 'z14', check: checkNoMemoryInGuards };
    const contracts = new Map<string, PortContract>([
      ...TEST_PORT_CONTRACTS,
      ['retrieval@1', { port: 'retrieval@1', kind: 'kit', capabilities: [], rules: [z14] }],
      ['facts@1', { port: 'facts@1', kind: 'kit', capabilities: [] }],
    ]);
    const guard = { point: 'thing.do', kind: 'guard' as const, stage: 'g', phase: 'policy', optional: true };
    const retrievalKit = makeKit({ id: 'k-retrieval', provides: ['retrieval@1'] });
    // A guard kit that depends on facts@1, whose provider reads retrieval@1.
    const kits = [
      retrievalKit,
      makeKit({ id: 'k-facts', provides: ['facts@1'], requires: ['retrieval@1'] }),
      makeKit({ id: 'k-guard', requires: ['facts@1'], contributes: [guard] }),
    ];
    assert.throws(() => plan(kits, { portContracts: contracts }), failsWith('Z14', 'k-guard'));
    // A guard kit with no path to candidate memory is fine.
    plan([retrievalKit, makeKit({ id: 'k-guard', contributes: [guard] })], { portContracts: contracts });
  });
});
