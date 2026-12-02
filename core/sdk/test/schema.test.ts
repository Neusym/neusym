import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { validateConfig, validateConfigSchemaDefaults, type ConfigSchema } from '../src/index.js';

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
