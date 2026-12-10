import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  collectStrings,
  compareWorkspaceLevel,
  findUnsupportedJsonSchema,
  isEffectAllowedAtLevel,
  levelContractRules,
  phaseSocketKey,
  compareText,
  hmacSha256Hex,
  REDACTED,
  redactSecrets,
  sha256Hex,
  stableFraction,
  stableHash,
  StoreError,
  validateConfig,
  validateConfigSchemaDefaults,
  validateJsonValue,
  type CompositionPlan,
  type ConfigSchema,
} from '../src/index.js';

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

describe('@neusym/sdk level contracts, config schema & authority ceiling', () => {
  it('orders workspace levels strictly: empty < review < draft < execute < commit', () => {
    assert.ok(compareWorkspaceLevel('empty', 'review') < 0);
    assert.ok(compareWorkspaceLevel('review', 'draft') < 0);
    assert.ok(compareWorkspaceLevel('draft', 'execute') < 0);
    assert.ok(compareWorkspaceLevel('execute', 'commit') < 0);
    assert.equal(compareWorkspaceLevel('draft', 'draft'), 0);
  });

  it('collects every string a value carries, keys and scalars included, unescaped', () => {
    const tricky = 'He said "hi" \\ there';
    assert.deepEqual(collectStrings({ a: [tricky, 7, true, null], 'k"ey': { b: 'x' } }), [
      'a',
      tricky,
      '7',
      'true',
      'k"ey',
      'b',
      'x',
    ]);
  });

  it('enforces vertical effect ceiling per level', () => {
    assert.equal(isEffectAllowedAtLevel('empty', 'read'), false);
    assert.equal(isEffectAllowedAtLevel('empty', 'execute'), false);

    assert.equal(isEffectAllowedAtLevel('review', 'read'), true);
    assert.equal(isEffectAllowedAtLevel('review', 'draft'), false);
    assert.equal(isEffectAllowedAtLevel('review', 'execute'), false);

    assert.equal(isEffectAllowedAtLevel('draft', 'read'), true);
    assert.equal(isEffectAllowedAtLevel('draft', 'draft'), true);
    assert.equal(isEffectAllowedAtLevel('draft', 'execute'), false);

    assert.equal(isEffectAllowedAtLevel('execute', 'execute'), true);
    assert.equal(isEffectAllowedAtLevel('execute', 'commit'), false);

    assert.equal(isEffectAllowedAtLevel('commit', 'commit'), true);
  });

  it('turns a level policy into cumulative socket rules Z5-Z8 (no kit ids)', () => {
    const rules = levelContractRules({
      review: { ports: ['store@1'], authorities: [], phases: [{ point: 'p.run', kind: 'guard', phase: 'g', whenRun: true }] },
      draft: { ports: ['drafts@1'], authorities: ['p.run'], phases: [] },
      execute: { ports: [], authorities: [], phases: [{ point: 'p.exec', kind: 'intercept', phase: 'j' }] },
      commit: { ports: ['approve@1'], authorities: [], phases: [] },
    });
    assert.deepEqual(rules.map((r) => r.id), ['Z5', 'Z6', 'Z7', 'Z8']);
    const check = (plan: Partial<CompositionPlan>) => rules.flatMap((r) => r.check(makePlan(plan)));

    assert.deepEqual(check({ level: 'empty' }), []);
    assert.deepEqual(check({ level: 'review' }).map((d) => [d.rule, d.subject]), [['Z5', 'store@1']]);
    // A `whenRun` socket applies only when a kit runs its point.
    assert.ok(
      check({ level: 'review', runPoints: new Set(['p.run']) }).some(
        (d) => d.rule === 'Z5' && d.subject === phaseSocketKey('p.run', 'guard', 'g')
      )
    );
    // Cumulative: draft enforces review too.
    assert.deepEqual(
      check({ level: 'draft' }).map((d) => [d.rule, d.subject]),
      [
        ['Z5', 'store@1'],
        ['Z6', 'drafts@1'],
        ['Z6', 'p.run'],
      ]
    );
    const commit = check({ level: 'commit' });
    assert.ok(commit.some((d) => d.rule === 'Z7' && d.subject === phaseSocketKey('p.exec', 'intercept', 'j')));
    assert.ok(commit.some((d) => d.rule === 'Z8' && d.subject === 'approve@1'));
  });

  it('validates configSchema with defaults, rejects unknown keys and wrong types (Rule 11)', () => {
    const schema: ConfigSchema = {
      type: 'object',
      additionalProperties: false,
      required: ['endpoint'],
      properties: {
        endpoint: { type: 'string', minLength: 1 },
        retries: { type: 'integer', minimum: 0, default: 3 },
        mode: { type: 'string', enum: ['off', 'enforce'], default: 'off' },
        tags: { type: 'array', items: { type: 'string', minLength: 1 }, default: [] },
      },
    };
    assert.deepEqual(validateConfigSchemaDefaults(schema), []);

    const ok = validateConfig(schema, { endpoint: 'https://example.invalid' });
    assert.equal(ok.ok, true);
    if (ok.ok) {
      assert.deepEqual(ok.value, {
        endpoint: 'https://example.invalid',
        retries: 3,
        mode: 'off',
        tags: [],
      });
    }

    const unknownKey = validateConfig(schema, { endpoint: 'x', retryCount: 2 });
    assert.equal(unknownKey.ok, false);

    const wrongType = validateConfig(schema, { endpoint: 'x', retries: '3' });
    assert.equal(wrongType.ok, false);

    const missingReq = validateConfig(schema, {});
    assert.equal(missingReq.ok, false);

    const badDefaults = validateConfigSchemaDefaults({
      type: 'object',
      additionalProperties: false,
      properties: { n: { type: 'integer', default: 'not-a-number' } },
    });
    assert.equal(badDefaults.length, 1);
  });

  it('fills nested defaults in object and array defaults, and refuses bad patterns, NaN and bad additionalProperties defaults', () => {
    const schema: ConfigSchema = {
      type: 'object',
      additionalProperties: false,
      properties: {
        retry: {
          type: 'object',
          additionalProperties: false,
          properties: { attempts: { type: 'integer', default: 2 }, delayMs: { type: 'integer', default: 100 } },
          default: { attempts: 5 },
        },
        routes: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: { path: { type: 'string' }, weight: { type: 'integer', default: 1 } },
          },
          default: [{ path: '/a' }],
        },
      },
    };
    assert.deepEqual(validateConfigSchemaDefaults(schema), []);
    const res = validateConfig(schema, {});
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.deepEqual(res.value, { retry: { attempts: 5, delayMs: 100 }, routes: [{ path: '/a', weight: 1 }] });
    }

    // An invalid regex pattern is reported, never thrown.
    assert.ok(validateJsonValue({ type: 'string', pattern: '([' } as never, 'x').length > 0, 'refused, not thrown');
    assert.ok(validateConfigSchemaDefaults({ type: 'object', properties: { p: { type: 'string', pattern: '([' } } } as never).length > 0);
    // NaN is not a JSON value, even where the schema names no type.
    assert.ok(validateJsonValue({} as never, Number.NaN).length > 0);
    // A default that breaks the additionalProperties schema is caught at plan time.
    assert.ok(
      validateConfigSchemaDefaults({
        type: 'object',
        properties: { m: { type: 'object', additionalProperties: { type: 'integer' }, default: { a: 'x' } } },
      } as never).length > 0
    );
  });

  it('preserves structured StoreError codes', () => {
    const err = new StoreError('CAS_CONFLICT', 'version mismatch', { expected: 1, actual: 2 });
    assert.equal(err.code, 'CAS_CONFLICT');
    assert.deepEqual(err.details, { expected: 1, actual: 2 });
  });

  it('rejects unsatisfiable empty type lists in JsonSchema', () => {
    const issues = findUnsupportedJsonSchema({ type: [] });
    assert.ok(issues.some((m) => m.includes('must not be empty')));
  });

  it('computes standard FIPS 180-4 SHA-256 hex digests deterministically', async () => {
    const { createHash } = await import('node:crypto');
    const { sha256Hex } = await import('../src/index.js');
    assert.equal(sha256Hex(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    assert.equal(sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    assert.equal(
      sha256Hex('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq'),
      '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1'
    );
    // Cross-verify padding boundary lengths (55, 56, 63, 64, 65, 128) and multi-byte UTF-8 against OpenSSL
    for (const sample of ['a'.repeat(55), 'a'.repeat(56), 'b'.repeat(63), 'b'.repeat(64), 'c'.repeat(65), 'd'.repeat(128), 'ğüşiöç-🔒-neusym']) {
      const expected = createHash('sha256').update(sample, 'utf8').digest('hex');
      assert.equal(sha256Hex(sample), expected, `mismatch for sample of length ${sample.length}`);
    }
  });

  it('review #65: redacts overlapping and nested secrets without leaving a fragment', () => {
    // Two leased secrets overlap in the text: neither "GHI" nor "ABC" may survive.
    assert.equal(redactSecrets('key=ABCDEFGHI;', ['ABCDEF', 'DEFGHI']), `key=${REDACTED};`);
    // A secret inside a longer one, and overlapping repeats of one secret.
    assert.equal(redactSecrets('x-tok-123-x', ['tok', 'x-tok-123']), `${REDACTED}-x`);
    assert.equal(redactSecrets('aaaa', ['aaa']), REDACTED);
    // Separate occurrences are each replaced; unrelated text and empty secrets are untouched.
    assert.equal(redactSecrets('s1 and s1s1', ['s1', '']), `${REDACTED} and ${REDACTED}${REDACTED}`);
    assert.equal(redactSecrets('nothing here', ['secret']), 'nothing here');
  });

  it('review #95: hmacSha256Hex matches node:crypto, for short, long and non-ASCII keys and messages', async () => {
    const { createHmac } = await import('node:crypto');
    const cases: [string, string][] = [
      ['key', 'The quick brown fox jumps over the lazy dog'],
      ['', ''],
      ['k'.repeat(64), 'exactly one block of key'],
      ['k'.repeat(200), 'a key longer than a block is hashed first'],
      ['anahtar-ğüş', 'mesaj 🚀 '.repeat(50)],
    ];
    for (const [key, message] of cases) {
      assert.equal(hmacSha256Hex(key, message), createHmac('sha256', key).update(message, 'utf8').digest('hex'));
    }
  });

  it('stableFraction spreads over all of [0, 1) and is fixed by its value, unlike a sliced stableHash', () => {
    const fractions = Array.from({ length: 2000 }, (_, i) => stableFraction(['task', i]));
    for (const f of fractions) assert.ok(f >= 0 && f < 1, `${f} is outside [0, 1)`);
    assert.ok(Math.max(...fractions) > 0.99);
    assert.ok(Math.min(...fractions) < 0.01);
    const mean = fractions.reduce((a, b) => a + b, 0) / fractions.length;
    assert.ok(Math.abs(mean - 0.5) < 0.03, `mean ${mean}`);
    assert.equal(stableFraction(['task', 7]), stableFraction(['task', 7]));
    // The trap it replaces: stableHash holds 53 bits, so its first hex digit is only ever 0 or 1.
    assert.ok(Array.from({ length: 2000 }, (_, i) => stableHash(['task', i])).every((h) => h.length === 14 && /^[01]/.test(h)));
  });

  it('review #7: compareText orders strings the same on every host, whatever its locale', () => {
    // localeCompare would put "a" before "B" (and Estonian puts "z" after "s"); code-unit order does not depend on it.
    assert.deepEqual(['b', 'a', 'B', 'ä', 'z', 's'].sort(compareText), ['B', 'a', 'b', 's', 'z', 'ä']);
    assert.equal(compareText('kit-a', 'kit-a'), 0);
  });
});
