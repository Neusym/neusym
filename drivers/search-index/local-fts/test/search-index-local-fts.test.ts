import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { buildSearchIndexContractCases, isDocumentVisibleToScope } from '@neusym/contract-search-index';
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

  it("finds a document's terms by index when it is upserted again or deleted, not by reading the tenant's terms", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-index-fts-'));
    const dbPath = join(dir, 'index.db');
    try {
      const index = createLocalFtsSearchIndexDriver({ path: dbPath });
      await index.upsert([{ id: 'd1', tenantId: 't1', kind: 'chunk', text: 'alpha beta' }]);
      await index.upsert([{ id: 'd1', tenantId: 't1', kind: 'chunk', text: 'gamma' }]);
      assert.deepEqual((await index.search({ tenantId: 't1', query: 'alpha' })).map((h) => h.id), []);
      assert.deepEqual((await index.search({ tenantId: 't1', query: 'gamma' })).map((h) => h.id), ['d1']);
      await index.close();
      const db = new DatabaseSync(dbPath);
      try {
        const plan = (db.prepare(`EXPLAIN QUERY PLAN DELETE FROM index_terms WHERE tenant_id = 't1' AND doc_id = 'd1'`).all() as {
          detail: string;
        }[]).map((r) => r.detail);
        assert.match(plan.join(' | '), /USING (COVERING )?INDEX idx_index_terms_doc/);
      } finally {
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a search reads one snapshot: another process's upsert between its reads never shows a document under its old access", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-index-fts-'));
    const dbPath = join(dir, 'index.db');
    try {
      const index = createLocalFtsSearchIndexDriver({ path: dbPath });
      await index.upsert([
        { id: 'd1', tenantId: 't1', kind: 'chunk', text: 'quarterly plan', allowedScopes: ['team'] },
        { id: 'd2', tenantId: 't1', kind: 'chunk', text: 'quarterly notes' },
      ]);
      // Another process restricts d1 just after the search's first read.
      const other = new DatabaseSync(dbPath);
      other.exec('PRAGMA busy_timeout = 5000');
      const internals = index as unknown as { db: DatabaseSync };
      const prepare = internals.db.prepare.bind(internals.db);
      let interleaved = false;
      internals.db.prepare = ((sql: string) => {
        const statement = prepare(sql);
        if (interleaved) return statement;
        const all = statement.all.bind(statement);
        return Object.assign(statement, {
          all: (...params: never[]) => {
            const rows = all(...params);
            if (!interleaved) {
              interleaved = true;
              other.exec(`UPDATE index_docs SET allowed_scopes_json = '["board"]' WHERE tenant_id = 't1' AND id = 'd1'`);
            }
            return rows;
          },
        });
      }) as DatabaseSync['prepare'];
      try {
        const scope = { actorId: 'u1', activeScopeIds: ['team'] };
        const hits = await index.search({ tenantId: 't1', query: 'quarterly', scope });
        assert.ok(interleaved);
        for (const hit of hits) assert.ok(isDocumentVisibleToScope(hit, scope), `${hit.id} came back with access the caller lacks`);
        assert.deepEqual(hits.map((h) => h.id).sort(), ['d1', 'd2'], 'the search saw the index as it was when it began');
        // The next search sees the restriction.
        assert.deepEqual((await index.search({ tenantId: 't1', query: 'quarterly', scope })).map((h) => h.id), ['d2']);
      } finally {
        other.close();
        await index.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a search decides access once per distinct set of access lists and reads whole documents only for its hits', async () => {
    const index = createLocalFtsSearchIndexDriver({ path: ':memory:' });
    try {
      await index.upsert(
        Array.from({ length: 300 }, (_, i) => ({
          id: `d${String(i).padStart(3, '0')}`,
          tenantId: 't1',
          kind: 'chunk',
          text: i % 30 === 0 ? `alpha beta ${'filler '.repeat(i % 7)}` : 'alpha gamma',
          allowedScopes: i % 2 ? ['team'] : ['team', 'ops'],
          ...(i % 3 ? {} : { allowedActors: ['u1', 'u2'] }),
          metadata: { i },
        }))
      );
      const internals = index as unknown as { db: DatabaseSync };
      const prepare = internals.db.prepare.bind(internals.db);
      let wholeDocumentRows = 0;
      internals.db.prepare = ((sql: string) => {
        const statement = prepare(sql);
        if (!/text_body|SELECT \*|d\.\*/.test(sql)) return statement;
        const all = statement.all.bind(statement);
        return Object.assign(statement, {
          all: (...params: never[]) => {
            const rows = all(...params);
            wholeDocumentRows += rows.length;
            return rows;
          },
        });
      }) as DatabaseSync['prepare'];
      const parse = JSON.parse;
      let parses = 0;
      JSON.parse = ((text: string, reviver?: Parameters<typeof JSON.parse>[1]) => {
        parses++;
        return parse(text, reviver);
      }) as typeof JSON.parse;
      let hits: Awaited<ReturnType<typeof index.search>>;
      try {
        hits = await index.search({ tenantId: 't1', query: 'beta', limit: 3, scope: { actorId: 'u1', activeScopeIds: ['team'] } });
      } finally {
        JSON.parse = parse;
      }
      assert.equal(hits.length, 3);
      assert.ok(hits.every((h) => h.text.includes('beta')));
      assert.equal(wholeDocumentRows, 3, 'whole documents are read for the hits returned only');
      assert.ok(parses < 30, `parsed ${parses} JSON values for 300 documents with 4 distinct access lists`);
    } finally {
      await index.close();
    }
  });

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
