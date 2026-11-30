import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CODE_OPERATION_PARAMS_NOT_JSON, operationParamsHash } from '../src/index.js';

describe('@neusym/contract-operations operationParamsHash (contract review #32)', () => {
  it('digests plain JSON arguments deterministically and tells different ones apart', () => {
    const a = operationParamsHash('crm.update', { id: 'c-1', fields: { tier: 'gold', seats: 3 } });
    assert.equal(a, operationParamsHash('crm.update', { fields: { seats: 3, tier: 'gold' }, id: 'c-1' }));
    assert.notEqual(a, operationParamsHash('crm.update', { id: 'c-1', fields: { tier: 'gold', seats: 4 } }));
    assert.notEqual(a, operationParamsHash('crm.delete', { id: 'c-1', fields: { tier: 'gold', seats: 3 } }));
  });

  it('refuses values that stable JSON would collapse, instead of letting two calls share a digest', () => {
    const refused = (err: unknown) => (err as { code?: unknown }).code === CODE_OPERATION_PARAMS_NOT_JSON;
    const cyclic: Record<string, unknown> = { a: 1 };
    cyclic.self = cyclic;
    for (const args of [
      { at: new Date(0) },
      { m: new Map([['k', 1]]) },
      { s: new Set([1]) },
      { n: Number.NaN },
      { n: Number.POSITIVE_INFINITY },
      { big: 1n },
      { list: [1, () => 2] },
      cyclic,
    ] as Record<string, unknown>[]) {
      assert.throws(() => operationParamsHash('t', args), refused);
    }
    // Shared, non-cyclic references are fine.
    const shared = { v: 1 };
    assert.doesNotThrow(() => operationParamsHash('t', { a: shared, b: shared, c: Object.create(null) }));
  });
});
