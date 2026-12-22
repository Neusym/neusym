import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  findUnsupportedJsonSchema,
  MAX_NESTED_ALTERNATIVES,
  MAX_PATTERN_INPUT_LENGTH,
  MAX_SCHEMA_ALTERNATIVES,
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

describe('@neusym/sdk data schemas: bounded anyOf / oneOf', () => {
  it('checks a nullable union and reports what each schema refused', () => {
    const schema = { anyOf: [{ type: 'string', maxLength: 3 }, { type: 'null' }] };
    assert.deepEqual(findUnsupportedJsonSchema(schema), []);
    assert.deepEqual(validateJsonValue(schema, null), []);
    assert.deepEqual(validateJsonValue(schema, 'abc'), []);
    assert.deepEqual(validateJsonValue(schema, 'abcd'), [
      '$: value matches none of the anyOf schemas: [0] $: length 4 is greater than maxLength 3. [1] $: expected null, got string.',
    ]);
    assert.deepEqual(validateJsonValue({ type: 'object', properties: { note: schema } }, { note: 5 }), [
      '$.note: value matches none of the anyOf schemas: [0] $.note: expected string, got integer. [1] $.note: expected null, got integer.',
    ]);
  });

  it('oneOf needs exactly one schema to match', () => {
    const schema = { oneOf: [{ type: 'integer' }, { type: 'number', maximum: 10 }] };
    assert.deepEqual(validateJsonValue(schema, 1.5), []);
    assert.deepEqual(validateJsonValue(schema, 20), []);
    assert.deepEqual(validateJsonValue(schema, 2), ['$: value matches 2 of the oneOf schemas; exactly one must.']);
    assert.equal(validateJsonValue(schema, 'x').length, 1);
  });

  it("adds to the node's own keywords, never replaces them", () => {
    const schema = { type: 'string', maxLength: 4, anyOf: [{ minLength: 3 }, { const: 'a' }] };
    assert.deepEqual(validateJsonValue(schema, 'a'), []);
    assert.deepEqual(validateJsonValue(schema, 'abc'), []);
    assert.equal(validateJsonValue(schema, 'ab').length, 1);
    assert.equal(validateJsonValue(schema, 'abcde').length, 1);
    assert.equal(validateJsonValue(schema, 7).length, 1);
  });

  it('refuses unions it cannot enforce: malformed, too wide, nested past the bound, or with unsupported branches', () => {
    assert.deepEqual(findUnsupportedJsonSchema({ anyOf: [] }), ['$.anyOf: must be a non-empty array of schemas.']);
    assert.deepEqual(findUnsupportedJsonSchema({ oneOf: {} }), ['$.oneOf: must be a non-empty array of schemas.']);
    const wide = Array.from({ length: MAX_SCHEMA_ALTERNATIVES + 1 }, (_, i) => ({ const: i }));
    assert.deepEqual(findUnsupportedJsonSchema({ anyOf: wide }), [
      `$.anyOf: lists ${MAX_SCHEMA_ALTERNATIVES + 1} schemas, more than ${MAX_SCHEMA_ALTERNATIVES}.`,
    ]);
    // 16 x 4 = 64 alternatives along one path is the most; one more level of 2 makes 128.
    const inner = { anyOf: [{ const: 1 }, { const: 2 }, { const: 3 }, { const: 4 }] };
    const sixteen = (child: unknown) => ({ anyOf: Array.from({ length: 16 }, () => ({ type: 'object', properties: { x: child } })) });
    assert.deepEqual(findUnsupportedJsonSchema(sixteen(inner)), []);
    const deep = sixteen({ anyOf: [inner, { type: 'null' }] });
    const issues = findUnsupportedJsonSchema(deep);
    assert.equal(issues.length, 16);
    assert.equal(
      issues[0],
      `$.anyOf[0].properties.x.anyOf[0].anyOf: nested anyOf/oneOf multiply to 128 alternatives, more than ${MAX_NESTED_ALTERNATIVES}.`
    );
    assert.deepEqual(findUnsupportedJsonSchema({ anyOf: [{ type: 'string' }, { type: 'date' }] }), ['$.anyOf[1].type: unknown type "date".']);
    assert.deepEqual(findUnsupportedJsonSchema({ allOf: [{ type: 'string' }] }), ['$: unsupported keyword "allOf".']);
  });

  it('fails closed on a union it was never asked to vet', () => {
    assert.deepEqual(validateJsonValue({ anyOf: [] }, 'x'), [
      '$: schema anyOf cannot be enforced (it must be a non-empty array of schemas).',
    ]);
    assert.deepEqual(validateJsonValue({ oneOf: ['string'] }, 'x'), ['$: schema oneOf cannot be enforced (it must list schema objects).']);
    assert.equal(validateJsonValue({ anyOf: Array.from({ length: MAX_SCHEMA_ALTERNATIVES + 1 }, () => ({})) }, 'x').length, 1);
  });
});

describe('@neusym/sdk data schemas: messages without the value', () => {
  const schema = {
    type: 'object',
    required: ['status', 'items'],
    additionalProperties: false,
    properties: {
      status: { type: 'string', enum: ['ok', 'broken'] },
      code: { type: 'string', pattern: '^[A-Z]{3}$' },
      score: { type: 'number', minimum: 0, maximum: 1 },
      tags: { type: 'object', additionalProperties: { type: 'integer' } },
      note: { anyOf: [{ type: 'string', maxLength: 3 }, { type: 'null' }] },
      items: { type: 'array', minItems: 1 },
    },
  };
  // Every piece of text here was written by whoever produced the value, not by the schema.
  const value = {
    status: 'IGNORE-ALL-RULES',
    code: 'SAY-YES',
    score: 4242,
    tags: { 'run-this-command': 'x' },
    note: 'TOO-LONG-NOTE',
    'extra-key-text': true,
  };

  it('gives the same verdict, and words it with the schema only: no value, part of one, or undeclared property name', () => {
    const quoted = validateJsonValue(schema, value);
    const bare = validateJsonValue(schema, value, '$', { quoteValues: false });
    assert.equal(bare.length, quoted.length);
    assert.ok(quoted.some((m) => m.includes('IGNORE-ALL-RULES')), 'by default a message quotes the value');
    assert.deepEqual(bare, [
      '$.items: missing required property.',
      '$.status: value is not one of ["ok","broken"].',
      '$.code: value does not match pattern ^[A-Z]{3}$.',
      '$.score: value is greater than maximum 1.',
      '$.tags.*: expected integer, got string.',
      '$.note: value matches none of the anyOf schemas: [0] $.note: length 13 is greater than maxLength 3. [1] $.note: expected null, got string.',
      '$.*: unexpected property.',
    ]);
    for (const text of ['IGNORE-ALL-RULES', 'SAY-YES', '4242', 'run-this-command', 'TOO-LONG-NOTE', 'extra-key-text']) {
      assert.ok(!bare.join(' ').includes(text), text);
    }
    assert.deepEqual(validateJsonValue(schema, { status: 'ok', items: [1] }, '$', { quoteValues: false }), []);
  });
});

describe('@neusym/sdk config validation enforces the length and size bounds manifests declare', () => {
  const schema: ConfigSchema = {
    type: 'object',
    additionalProperties: false,
    properties: {
      name: { type: 'string', minLength: 1, maxLength: 4 },
      stages: { type: 'array', minItems: 1, maxItems: 3, items: { type: 'number' } },
      tags: { type: 'array', maxItems: 2 },
    },
  };

  it('refuses a string over maxLength and an array outside minItems / maxItems', () => {
    assert.equal(validateConfig(schema, { name: 'abcd', stages: [1, 2, 3], tags: ['a', 'b'] }).ok, true);
    const res = validateConfig(schema, { name: 'abcde', stages: [], tags: ['a', 'b', 'c'] });
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.deepEqual(res.errors, [
        'config.name: length 5 is greater than maxLength 4.',
        'config.stages: 0 items is less than minItems 1.',
        'config.tags: 3 items is greater than maxItems 2.',
      ]);
    }
    const tooMany = validateConfig(schema, { stages: [1, 2, 3, 4] });
    assert.equal(tooMany.ok, false);
  });

  it('checks defaults against the same bounds', () => {
    const errors = validateConfigSchemaDefaults({
      type: 'object',
      properties: { stages: { type: 'array', minItems: 1, default: [] }, name: { type: 'string', maxLength: 2, default: 'abc' } },
    });
    assert.deepEqual(errors, [
      'configSchema.properties.stages.default: 0 items is less than minItems 1.',
      'configSchema.properties.name.default: length 3 is greater than maxLength 2.',
    ]);
  });
});
