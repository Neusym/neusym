import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { buildSearchIndexContractCases } from '@neusym/contract-search-index';
import { createLocalFtsSearchIndexDriver } from '../src/index.js';

describe('@neusym/driver-search-index-local-fts (search-index@1 contract & durability)', () => {
  for (const tc of buildSearchIndexContractCases(() => {
    const index = createLocalFtsSearchIndexDriver({ path: ':memory:' });
    return { index, cleanup: () => index.close() };
  })) {
    it(tc.name, async () => {
      await tc.run();
    });
  }

  it('persists documents, terms, and deletions on disk across close and reopen', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-index-fts-'));
    const dbPath = join(dir, 'nested', 'index.db');

    try {
      const first = createLocalFtsSearchIndexDriver({ path: dbPath });
      await first.upsert([
        {
          id: 'doc-durable-1',
          tenantId: 'tenant-a',
          kind: 'chunk',
          sourceId: 'src-durable',
          title: 'Durable Runbook',
          text: 'Write-ahead log persists index entries cleanly.',
          allowedScopes: ['scope:ops'],
        },
        {
          id: 'doc-durable-2',
          tenantId: 'tenant-a',
          kind: 'chunk',
          sourceId: 'src-other',
          text: 'Secondary runbook note.',
        },
      ]);
      await first.flush();
      await first.close();

      const reopened = createLocalFtsSearchIndexDriver({ path: dbPath });
      try {
        assert.equal(await reopened.count('tenant-a'), 2);
        const hits = await reopened.search({
          tenantId: 'tenant-a',
          query: 'write ahead persists',
          scope: { actorId: 'op-1', activeScopeIds: ['scope:ops'] },
        });
        assert.deepEqual(
          hits.map((h) => h.id),
          ['doc-durable-1']
        );

        assert.equal(await reopened.deleteBySource('tenant-a', 'src-durable'), 1);
      } finally {
        await reopened.close();
      }

      const third = createLocalFtsSearchIndexDriver({ path: dbPath });
      try {
        assert.equal(await third.count('tenant-a'), 1);
        const afterDelete = await third.search({
          tenantId: 'tenant-a',
          query: 'write ahead persists',
          scope: { actorId: 'op-1', activeScopeIds: ['scope:ops'] },
        });
        assert.equal(afterDelete.length, 0);
      } finally {
        await third.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
