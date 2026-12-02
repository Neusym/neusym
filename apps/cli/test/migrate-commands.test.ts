import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { BUDGET_PORT, type BudgetPort } from '@neusym/contract-budget';
import { openWorkspace, runCli } from '../src/index.js';

const repoRoot = resolve(import.meta.dirname, '../../../..');

interface MigrationReport {
  kitId: string;
  fromVersion: number;
  targetVersion: number;
  applied: boolean;
  steps: unknown[];
}

/**
 * A `local` (SQLite) workspace whose kit `schema-demo` is at data schema version 2 with one
 * migration (1 -> 2), so a tenant's data starts one migration behind.
 */
function createWorkspace(rootDir: string, extra: Record<string, unknown> = {}): string {
  const wsDir = join(rootDir, 'ws');
  const kitDir = join(wsDir, 'node_modules', '@acme', 'kit-schema-demo');
  mkdirSync(join(kitDir, 'dist'), { recursive: true });
  writeFileSync(
    join(kitDir, 'kit.json'),
    JSON.stringify({
      id: 'schema-demo',
      version: '0.2.0',
      dataSchemaVersion: 2,
      needs: { minLevel: 'review' },
      provides: [],
      requires: [],
      optional: [],
      owns: ['demo_record'],
      collections: [{ name: 'demo_records', indexes: [] }],
      runs: [],
      contributes: [],
      events: { publishes: [], listens: [] },
      configSchema: { type: 'object', additionalProperties: false, properties: {} },
    })
  );
  writeFileSync(
    join(kitDir, 'package.json'),
    JSON.stringify({
      name: '@acme/kit-schema-demo',
      version: '0.2.0',
      type: 'module',
      exports: { '.': './dist/index.js', './kit.json': './kit.json' },
    })
  );
  writeFileSync(
    join(kitDir, 'dist', 'index.js'),
    `import { readFileSync } from 'node:fs';
const manifest = JSON.parse(readFileSync(new URL('../kit.json', import.meta.url), 'utf8'));
export default {
  manifest,
  migrations: [
    {
      fromVersion: 1,
      toVersion: 2,
      description: 'Write a v2 marker record',
      async migrate(store, ctx) {
        await store.commit({
          writes: [{ kind: 'put', collection: 'demo_records', id: 'migrated-v2', data: { tenantId: ctx.tenantId, v: 2 } }],
        });
      },
    },
  ],
  create: () => ({}),
};
`
  );
  writeFileSync(
    join(wsDir, 'workspace.json'),
    JSON.stringify({
      level: 'review',
      profile: 'local',
      kits: [
        '@neusym/kit-tasks@0.1.0',
        '@neusym/kit-tool-gateway@0.1.0',
        '@neusym/kit-secrets@0.1.0',
        '@neusym/kit-budget@0.1.0',
        '@neusym/kit-tenancy@0.1.0',
        '@neusym/kit-injection-guard@0.1.0',
        '@acme/kit-schema-demo@0.2.0',
      ],
      grants: { systemStore: ['tenancy'] },
      ...extra,
    })
  );
  return wsDir;
}

/** What `neusym migrate --dry-run` reports for `schema-demo` (it changes nothing). */
async function pendingDemoMigration(wsDir: string, tenantArgs: readonly string[] = []): Promise<MigrationReport> {
  const res = await runCli(['migrate', wsDir, '--dry-run', ...tenantArgs], repoRoot);
  assert.equal(res.exitCode, 0, res.stdout);
  const report = JSON.parse(res.stdout) as { dryRun: boolean; migrations: MigrationReport[] };
  assert.equal(report.dryRun, true);
  const demo = report.migrations.find((m) => m.kitId === 'schema-demo');
  assert.ok(demo, 'schema-demo is versioned');
  return demo;
}

/** The budget the `seeded` scope seed declares for the default tenant, read without applying seeds. */
async function seededScope(wsDir: string): Promise<unknown> {
  const session = await openWorkspace(wsDir, { fallbackRoot: repoRoot, skipBootMigrations: true, skipDomainSeeds: true });
  try {
    return await session.port<BudgetPort>(BUDGET_PORT)!.getScopeBudget(session.newContext(), 'seeded');
  } finally {
    await session.close();
  }
}

describe('neusym migrate and neusym db migrate', () => {
  it('leave kit data migrations to neusym migrate --apply, for the default tenant too', async () => {
    const root = mkdtempSync(join(tmpdir(), 'neusym-migrate-commands-'));
    try {
      const wsDir = createWorkspace(root);

      // A dry run of the default tenant plans the migration and applies nothing, as it boots too.
      const first = await pendingDemoMigration(wsDir);
      assert.equal(first.fromVersion, 1);
      assert.equal(first.applied, false);
      assert.equal(first.steps.length, 1);
      assert.equal((await pendingDemoMigration(wsDir)).steps.length, 1, 'a second dry run still finds it pending');

      // `db migrate` brings schemas up to date and runs no tenant's data migration.
      const db = await runCli(['db', 'migrate', wsDir], repoRoot);
      assert.equal(db.exitCode, 0, db.stdout);
      assert.equal((JSON.parse(db.stdout) as { migrated: boolean }).migrated, true);
      const afterDb = await pendingDemoMigration(wsDir);
      assert.equal(afterDb.fromVersion, 1, 'db migrate left the default tenant at version 1');
      assert.equal(afterDb.steps.length, 1);

      // `--apply` runs it, once.
      const apply = await runCli(['migrate', wsDir, '--apply'], repoRoot);
      assert.equal(apply.exitCode, 0, apply.stdout);
      const applied = (JSON.parse(apply.stdout) as { migrations: MigrationReport[] }).migrations.find(
        (m) => m.kitId === 'schema-demo'
      );
      assert.equal(applied?.applied, true);
      assert.equal(applied?.fromVersion, 1);
      const done = await pendingDemoMigration(wsDir);
      assert.equal(done.fromVersion, 2);
      assert.equal(done.steps.length, 0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("apply no domain seed: the next command applies them, after its tenant's data is migrated", async () => {
    const root = mkdtempSync(join(tmpdir(), 'neusym-migrate-seeds-'));
    try {
      const wsDir = createWorkspace(root, { domain: { seeds: { budgetScopes: [{ scopeId: 'seeded', maxSteps: 7 }] } } });

      assert.equal((await runCli(['db', 'migrate', wsDir], repoRoot)).exitCode, 0);
      assert.equal((await runCli(['migrate', wsDir, '--dry-run'], repoRoot)).exitCode, 0);
      assert.equal(await seededScope(wsDir), undefined, 'db migrate and a dry run wrote no seed');
      assert.equal((await runCli(['migrate', wsDir, '--apply'], repoRoot)).exitCode, 0);
      assert.equal(await seededScope(wsDir), undefined, 'migrate --apply wrote no seed');

      // Any other command boots as usual: it migrates the tenant's data, then applies the seeds.
      const session = await openWorkspace(wsDir, { fallbackRoot: repoRoot });
      await session.close();
      const scope = (await seededScope(wsDir)) as { limits?: { maxSteps?: number } } | undefined;
      assert.equal(scope?.limits?.maxSteps, 7);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('db migrate reads the workspace options wherever they stand, and refuses them', async () => {
    const root = mkdtempSync(join(tmpdir(), 'neusym-db-migrate-args-'));
    try {
      const wsDir = createWorkspace(root);
      for (const argv of [
        ['db', 'migrate', '--tenant', 'acme', wsDir],
        ['db', 'migrate', wsDir, '--tenant', 'acme'],
        ['db', 'migrate', wsDir, '--capture', 'none'],
      ]) {
        await assert.rejects(runCli(argv, repoRoot), /takes only <dir>.*neusym migrate <dir> --tenant <id>/s, argv.join(' '));
      }
      await assert.rejects(runCli(['db', 'migrate', '--tenant'], repoRoot), /Option --tenant needs a value/);
      assert.equal((await runCli(['db', 'migrate', wsDir, 'extra'], repoRoot)).exitCode, 1, 'one directory only');
      assert.equal((await runCli(['db', 'migrate'], repoRoot)).exitCode, 1, 'a directory is required');
      assert.equal((await runCli(['db', 'migrate', wsDir], repoRoot)).exitCode, 0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
