import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { RuntimeContext } from '@neusym/sdk';
import {
  isDocumentVisibleToScope,
  resolveIndexScopeFilter,
  type ActorScopeSource,
} from '../src/index.js';

const ctx = (actorId?: string): RuntimeContext =>
  ({ tenantId: 't1', ...(actorId !== undefined ? { actorId } : {}) }) as unknown as RuntimeContext;

const scopesOf = (records: Record<string, { id: string; revoked: boolean }[]>): ActorScopeSource => ({
  async listActorScopes(_ctx, actorId) {
    return records[actorId] ?? [];
  },
});

describe('@neusym/contract-index resolveIndexScopeFilter (review #69)', () => {
  const scopes = scopesOf({
    alice: [
      { id: 'sc:eng', revoked: false },
      { id: 'sc:fin', revoked: false },
    ],
    rita: [{ id: 'sc:eng', revoked: true }],
  });
  const finDoc = { allowedScopes: ['sc:fin'] };

  it('derives scopes from the actor record and lets a caller list only narrow them', async () => {
    assert.deepEqual(await resolveIndexScopeFilter(scopes, ctx('alice')), {
      actorId: 'alice',
      activeScopeIds: ['sc:eng', 'sc:fin'],
      revoked: false,
    });
    assert.deepEqual(
      (await resolveIndexScopeFilter(scopes, ctx('alice'), ['sc:fin', 'sc:hr']))?.activeScopeIds,
      ['sc:fin']
    );
  });

  it('never grants a scope just because the caller names it', async () => {
    // An actor with no scope records.
    const mallory = await resolveIndexScopeFilter(scopes, ctx('mallory'), ['sc:fin']);
    assert.deepEqual(mallory?.activeScopeIds, []);
    assert.equal(isDocumentVisibleToScope(finDoc, mallory), false);
    // A context with no actor.
    const system = await resolveIndexScopeFilter(scopes, ctx(), ['sc:fin']);
    assert.equal(system, undefined);
    assert.equal(isDocumentVisibleToScope(finDoc, system), false);
    assert.equal(isDocumentVisibleToScope({}, system), true);
  });

  it('marks an actor whose every scope is revoked as revoked', async () => {
    assert.deepEqual(await resolveIndexScopeFilter(scopes, ctx('rita'), ['sc:eng']), {
      actorId: 'rita',
      activeScopeIds: [],
      revoked: true,
    });
  });
});
