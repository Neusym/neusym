import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  findUnsupportedJsonSchema,
  MAX_PATTERN_INPUT_LENGTH,
  MAX_SCHEMA_PATTERN_LENGTH,
  validateConfig,
  validateConfigSchemaDefaults,
  validateJsonValue,
  type ConfigSchema,
} from '../src/index.js';

describe('@neusym/sdk config validation keeps prototypes out of config', () => {
  const open: ConfigSchema = {
    type: 'object',
    additionalProperties: true,
    properties: {
      map: { type: 'object', additionalProperties: true },
      list: { type: 'array' },
      counts: { type: 'object', additionalProperties: { type: 'integer' } },
    },
  };

  it('refuses a __proto__ key instead of letting it set the validated object prototype', () => {
    const nested = validateConfig(open, { map: JSON.parse('{"__proto__": {"admin": true}}') });
    assert.equal(nested.ok, false);
    if (!nested.ok) assert.deepEqual(nested.errors, ['config.map.__proto__: this key is not allowed in config.']);

    const root = validateConfig(open, JSON.parse('{"__proto__": {"admin": true}}'));
    assert.equal(root.ok, false);
    if (!root.ok) assert.deepEqual(root.errors, ['config.__proto__: this key is not allowed in config.']);

    const typed = validateConfig(open, { counts: JSON.parse('{"a": 1, "__proto__": 2}') });
    assert.equal(typed.ok, false);
    if (!typed.ok) assert.deepEqual(typed.errors, ['config.counts.__proto__: this key is not allowed in config.']);

    assert.equal(({} as Record<string, unknown>).admin, undefined, 'Object.prototype untouched');
  });

  it('refuses constructor and prototype keys at any depth, as the YAML reader does', () => {
    const deep = validateConfig(open, { extra: { a: [{ ok: 1 }, { constructor: { name: 'x' } }] } });
    assert.equal(deep.ok, false);
    if (!deep.ok) assert.deepEqual(deep.errors, ['config.extra.a[1].constructor: this key is not allowed in config.']);

    const inList = validateConfig(open, { list: [{ prototype: {} }] });
    assert.equal(inList.ok, false);
    if (!inList.ok) assert.deepEqual(inList.errors, ['config.list[0].prototype: this key is not allowed in config.']);
  });

  it('keeps ordinary keys as own properties of a plain object', () => {
    const res = validateConfig(open, { map: { proto: 1, __proto: 2, constructorName: 'x' }, list: [{ a: 1 }], extra: 'y' });
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(Object.getPrototypeOf(res.value), Object.prototype);
      assert.deepEqual(res.value, { map: { proto: 1, __proto: 2, constructorName: 'x' }, list: [{ a: 1 }], extra: 'y' });
      assert.ok(Object.hasOwn(res.value, 'extra'));
    }
  });

  it('reports a schema that declares a forbidden config key', () => {
    const errors = validateConfigSchemaDefaults(
      JSON.parse('{"type":"object","properties":{"constructor":{"type":"string"}}}') as ConfigSchema
    );
    assert.deepEqual(errors, ['configSchema.properties.constructor: "constructor" cannot be a config key.']);
    // A JSON manifest can hold an own "__proto__" key (an object literal cannot: it sets the prototype).
    const withProto = validateConfigSchemaDefaults(
      JSON.parse('{"type":"object","properties":{"nested":{"type":"object","properties":{"__proto__":{"type":"string"}}}}}') as ConfigSchema
    );
    assert.deepEqual(withProto, ['configSchema.properties.nested.properties.__proto__: "__proto__" cannot be a config key.']);
  });
});

describe('@neusym/sdk schema patterns cannot backtrack catastrophically', () => {
  // Each of these holds the RegExp engine for seconds on a short input it fails to match.
  const exponential = ['^(a+)+$', '(a*)*b', '^(\\w+\\s?)*$', '(a|ab)+$', '(\\w|\\d)+$', '(.*a){12}', '^([a-z0-9]+-?)+$', '(/?[a-z]+)*$'];
  const polynomial = ['\\d+\\d+\\d+x', '.*=.*;', '[a-z]*\\w+!', '(\\.[a-z]+)*[a-z]+$', '\\s*(?:\\s+)?x'];
  // Patterns the repository's manifests and tests use, and common safe shapes.
  const safe = [
    '^[A-Za-z0-9!_.*\'()-]+(/[A-Za-z0-9!_.*\'()-]+)*/?$',
    '^(none|bridge|[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62})$',
    '^[1-9][0-9]*[bBkKmMgG]?$',
    '^[a-z0-9][a-z0-9._-]{0,63}$',
    '^[0-9a-f]{64}$',
    '^https?://',
    '^INV-[0-9]{4}$',
    '^(?:[a-z0-9]+-)*[a-z0-9]+$',
    '^[\\w.+-]+@[\\w-]+(\\.[\\w-]+)+$',
    '^v?\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z.-]+)?$',
    '^(?=.*[A-Z])(?=.*\\d).{8,}$',
    '^(?:\\.|_)+$',
  ];

  it('refuses nested and overlapping repetition up front, and accepts the safe shapes', () => {
    for (const pattern of [...exponential, ...polynomial]) {
      const issues = findUnsupportedJsonSchema({ type: 'string', pattern });
      assert.equal(issues.length, 1, pattern);
      assert.match(issues[0]!, /^\$\.pattern: pattern could backtrack catastrophically: /, pattern);
    }
    for (const pattern of safe) assert.deepEqual(findUnsupportedJsonSchema({ type: 'string', pattern }), [], pattern);
  });

  it('fails closed: a value is refused, never matched, under an unsafe pattern', () => {
    // Matching `^(a+)+$` on this input would take minutes.
    const errors = validateJsonValue({ type: 'string', pattern: '^(a+)+$' }, `${'a'.repeat(40)}!`);
    assert.equal(errors.length, 1);
    assert.match(errors[0]!, /^\$: schema pattern "\^\(a\+\)\+\$" cannot be enforced \(pattern could backtrack catastrophically/);
    assert.deepEqual(validateJsonValue({ type: 'string', pattern: '^(?:[a-z0-9]+-)*[a-z0-9]+$' }, 'a-b-c'), []);
  });

  it('refuses a pattern over the length cap, and a string over the input cap', () => {
    const long = 'a'.repeat(MAX_SCHEMA_PATTERN_LENGTH + 1);
    assert.deepEqual(findUnsupportedJsonSchema({ type: 'string', pattern: long }), [
      `$.pattern: pattern is longer than ${MAX_SCHEMA_PATTERN_LENGTH} characters.`,
    ]);
    assert.deepEqual(findUnsupportedJsonSchema({ type: 'string', pattern: 'a'.repeat(MAX_SCHEMA_PATTERN_LENGTH) }), []);

    const schema = { type: 'string', pattern: '^[a-z]+$' };
    assert.deepEqual(validateJsonValue(schema, 'a'.repeat(MAX_PATTERN_INPUT_LENGTH)), []);
    assert.deepEqual(validateJsonValue(schema, 'a'.repeat(MAX_PATTERN_INPUT_LENGTH + 1)), [
      `$: length ${MAX_PATTERN_INPUT_LENGTH + 1} is more than the ${MAX_PATTERN_INPUT_LENGTH} characters checked against pattern ^[a-z]+$.`,
    ]);
    // A string schema without a pattern has no input cap.
    assert.deepEqual(validateJsonValue({ type: 'string' }, 'a'.repeat(MAX_PATTERN_INPUT_LENGTH + 1)), []);
  });

  it('applies the same rules to config schemas', () => {
    const schema: ConfigSchema = {
      type: 'object',
      additionalProperties: false,
      properties: { name: { type: 'string', pattern: '^(\\w+\\s?)*$' }, prefix: { type: 'string', pattern: safe[0]! } },
    };
    const defaults = validateConfigSchemaDefaults(schema);
    assert.equal(defaults.length, 1);
    assert.match(defaults[0]!, /^configSchema\.properties\.name\.pattern: pattern could backtrack catastrophically: /);

    const res = validateConfig(schema, { name: 'a b c', prefix: 'tenants/a/' });
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.errors.length, 1);
      assert.match(res.errors[0]!, /^config\.name: schema pattern .* cannot be enforced/);
    }
    assert.equal(validateConfig({ ...schema, properties: { prefix: schema.properties.prefix! } }, { prefix: 'tenants/a/' }).ok, true);
    // An invalid pattern keeps its own message.
    assert.deepEqual(validateJsonValue({ type: 'string', pattern: '([' }, 'x'), ['$: invalid schema pattern "([".']);
  });
});
