import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import type { SeedComparison } from '@neusym/operator';
import { openServerWorkspace, SERVER_ROUTES } from '../src/index.js';

const repoRoot = resolve(import.meta.dirname, '../../../..');

function writeWorkspace(dir: string, maxSteps: number): void {
  writeFileSync(
    join(dir, 'workspace.json'),
    JSON.stringify({
      level: 'review',
      profile: 'test',
      kits: ['tenancy', 'secrets', 'injection-guard', 'budget', 'tasks', 'tool-gateway'].map((k) => `@neusym/kit-${k}@0.1.0`),
      grants: { systemStore: ['tenancy'] },
      bindingOverrides: { store: { driver: '@neusym/driver-store-sqlite', config: { path: join(dir, 'state.db') } } },
      domain: { seeds: { budgetScopes: [{ scopeId: 'nightly', maxSteps }] } },
    })
  );
}

describe('@neusym/server seeds at start', () => {
  it('tells the host, per seed tenant, when the store holds other seeds than the files, and goes on starting', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-server-seeds-'));
    const open = async (): Promise<SeedComparison[]> => {
      const drift: SeedComparison[] = [];
      const ws = await openServerWorkspace(dir, {
        fallbackRoot: repoRoot,
        env: {},
        seedTenants: ['t1', 't2'],
        seedDrift: {
          onDrift: (comparison) => drift.push(comparison),
          onError: (_tenantId, err) => assert.fail(String(err)),
        },
      });
      await ws.close();
      return drift;
    };
    try {
      writeWorkspace(dir, 50);
      assert.deepEqual(await open(), [], 'a store the start seeded holds what the files declare');
      // The file changed: the start leaves the stored scope as it is, and says so for each tenant.
      writeWorkspace(dir, 80);
      const drift = await open();
      assert.deepEqual(
        drift.map((c) => [c.tenantId, c.drift, c.differences.map((d) => `${d.state} ${d.kind}:${d.id} ${d.fields?.join(',')}`)]),
        [
          ['t1', 1, ['changed budget-scope:nightly maxSteps']],
          ['t2', 1, ['changed budget-scope:nightly maxSteps']],
        ]
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('has no route that applies seeds: applying them is an operator command on the host', () => {
    assert.deepEqual(
      SERVER_ROUTES.filter((r) => r.id.includes('seed') || r.segments.some((s) => s.includes('seed'))).map((r) => r.id),
      []
    );
  });
});
