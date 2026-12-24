import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { RuntimeContext } from '@neusym/sdk';
import { readableResetTime, recordProviderLimit, type ProviderLimitStore } from '../src/index.js';

type Commit = Parameters<ProviderLimitStore['commit']>[0];

const NOW = Date.parse('2026-12-24T10:00:00.000Z');

describe('@neusym/lib-kit-helpers provider limits', () => {
  it('takes a reset time only when it is a moment a date can hold', () => {
    assert.equal(readableResetTime(NOW), NOW);
    for (const bad of [undefined, Number.NaN, Number.POSITIVE_INFINITY, 1e18, -1]) assert.equal(readableResetTime(bad), undefined);
  });

  it('waits as if no reset was given when the one it was given is unreadable', async () => {
    const commits: Commit[] = [];
    const store = { get: async () => undefined, commit: async (c: Commit) => void commits.push(c) } as unknown as ProviderLimitStore;
    const ctx = { tenantId: 't1', traceId: 'tr1', nowMs: () => NOW, nowIso: () => new Date(NOW).toISOString() } as unknown as RuntimeContext;
    const input = { adapter: 'a', signal: 's', waitMs: 60_000, maxWaitMs: 3_600_000, code: 'LIMIT', source: 'x', taskId: 't', runId: 'r' };
    assert.equal(await recordProviderLimit(store, ctx, { ...input, resetsAtMs: 1e18 }), NOW + 60_000);
    const [event] = commits[0]!.events!;
    assert.deepEqual([(event!.payload as { resetsAt?: string }).resetsAt, (event!.payload as { waitUntil?: string }).waitUntil], [undefined, new Date(NOW + 60_000).toISOString()]);
    assert.equal(await recordProviderLimit(store, ctx, { ...input, resetsAtMs: NOW + 5_000 }), NOW + 5_000);
  });
});
