import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { modelErrorCodeOf } from '../src/index.js';

describe('@neusym/contract-model error codes', () => {
  it('contract review #13: error codes outside the MODEL_* vocabulary become MODEL_CALL_FAILED', () => {
    const coded = (code: unknown) => Object.assign(new Error('x'), { code });
    assert.equal(modelErrorCodeOf(coded('MODEL_RATE_LIMITED')), 'MODEL_RATE_LIMITED');
    assert.equal(modelErrorCodeOf(coded('MODEL_SOMETHING_NEW_2')), 'MODEL_SOMETHING_NEW_2');
    assert.equal(modelErrorCodeOf(coded('ECONNRESET')), 'MODEL_CALL_FAILED');
    assert.equal(modelErrorCodeOf(coded('context_length_exceeded')), 'MODEL_CALL_FAILED');
    assert.equal(modelErrorCodeOf(coded('MODEL_')), 'MODEL_CALL_FAILED');
    assert.equal(modelErrorCodeOf(coded(42)), 'MODEL_CALL_FAILED');
    assert.equal(modelErrorCodeOf(Object.assign(new Error('t'), { name: 'TimeoutError' })), 'MODEL_TIMEOUT');
    // A DOMException's numeric `code` is not a MODEL_* code; its name still marks a timeout.
    assert.equal(modelErrorCodeOf(new DOMException('aborted', 'AbortError')), 'MODEL_TIMEOUT');
    assert.equal(modelErrorCodeOf('plain string'), 'MODEL_CALL_FAILED');
  });
});
