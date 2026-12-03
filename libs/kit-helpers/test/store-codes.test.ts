import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { StoreError } from '@neusym/sdk';
import {
  CODE_CAS_CONFLICT,
  CODE_FENCE_STALE,
  CODE_RESTORE_MODE_BLOCKED,
  isFenceStale,
  storeErrorCodeOf,
} from '../src/index.js';

describe('@neusym/lib-kit-helpers store codes', () => {
  it('names the codes the store throws', () => {
    assert.equal(new StoreError(CODE_CAS_CONFLICT, 'x').code, 'CAS_CONFLICT');
    assert.equal(new StoreError(CODE_FENCE_STALE, 'x').code, 'FENCE_STALE');
    assert.equal(new StoreError(CODE_RESTORE_MODE_BLOCKED, 'x').code, 'RESTORE_MODE_BLOCKED');
  });

  it('reads a stale fence by its code, from a StoreError or from an error that crossed a worker isolate', () => {
    assert.equal(isFenceStale(new StoreError('FENCE_STALE', 'fenced out')), true);
    assert.equal(isFenceStale(Object.assign(new Error('Host RPC error'), { code: 'FENCE_STALE' })), true);
    assert.equal(isFenceStale(new StoreError('CAS_CONFLICT', 'version moved')), false);
    assert.equal(isFenceStale(new Error('FENCE_STALE')), false);
    for (const other of [undefined, null, 'FENCE_STALE', 42]) assert.equal(isFenceStale(other), false);
  });

  it('reads any error code that is a string, and nothing else', () => {
    assert.equal(storeErrorCodeOf(new StoreError('RESTORE_MODE_BLOCKED', 'restoring')), 'RESTORE_MODE_BLOCKED');
    assert.equal(storeErrorCodeOf(Object.assign(new Error('x'), { code: 'SESSION_NOT_FOUND' })), 'SESSION_NOT_FOUND');
    assert.equal(storeErrorCodeOf(Object.assign(new Error('x'), { code: 7 })), undefined);
    for (const other of [undefined, null, 'FENCE_STALE', 42, {}]) assert.equal(storeErrorCodeOf(other), undefined);
  });
});
