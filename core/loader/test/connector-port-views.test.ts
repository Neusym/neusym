import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { PLATFORM_LEVEL_POLICY } from '@neusym/contract-levels';
import { openWorkspaceSession } from '../src/index.js';

const repoRoot = resolve(import.meta.dirname, '../../../..');

interface ViewItem {
  readonly name: string;
  readonly ports: readonly string[];
  readonly view?: Record<string, (...args: unknown[]) => Promise<unknown>>;
}

describe('openWorkspaceSession: connectors get read-only views of the kit ports they declare', () => {
  it('hands a context-checked view with only the read members, and never a driver port', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'neusym-port-views-')));
    try {
      const connDir = join(dir, 'packs', 'p', 'conn');
      mkdirSync(connDir, { recursive: true });
      writeFileSync(join(dir, 'packs', 'p', 'pack.json'), JSON.stringify({ id: 'p', version: '1.0.0', needsPorts: [], connectors: { reader: './conn/index.mjs' }, line: [] }));
      writeFileSync(
        join(connDir, 'manifest.json'),
        JSON.stringify({
          id: 'reader',
          version: '1.0.0',
          // artifacts@1: a kit's port with read members; vault@1: a driver; tools@1: nothing provides it here.
          requires: ['artifacts@1'],
          optional: ['vault@1', 'tools@1'],
          network: false,
          configSchema: { type: 'object', additionalProperties: false, properties: {} },
        })
      );
      writeFileSync(
        join(connDir, 'index.mjs'),
        "import m from './manifest.json' with { type: 'json' };\n" +
          "export default { manifest: m, create: (_config, runtime) => [{ name: 'reader', ports: Object.keys(runtime.ports ?? {}).sort(), view: runtime.ports?.['artifacts@1'] }] };\n"
      );
      writeFileSync(
        join(dir, 'workspace.json'),
        JSON.stringify({ level: 'draft', profile: 'test', kits: ['@neusym/kit-artifacts'], packs: ['./packs/p/pack.json'] })
      );
      let seq = 0;
      const session = await openWorkspaceSession<ViewItem>({
        workspaceDir: dir,
        fallbackDirs: [repoRoot],
        levelPolicy: PLATFORM_LEVEL_POLICY,
        levelRules: [],
        clock: { nowMs: () => 1_767_225_600_000, nowIso: () => '2026-01-01T00:00:00.000Z' },
        ids: { next: (prefix = 'id') => `${prefix}_${++seq}` },
        env: {},
        extraPorts: ['vault'],
      });
      try {
        const [item] = session.connectorItems;
        assert.deepEqual(item?.ports, ['artifacts@1']);
        const view = item!.view!;
        // Only the contract's read members: nothing that writes.
        assert.deepEqual(Object.keys(view).sort(), ['getArtifact', 'getArtifactContent', 'getLatestByKey', 'listArtifacts', 'listVersions']);
        assert.ok(Object.isFrozen(view));
        assert.equal((view as Record<string, unknown>).saveArtifact, undefined);

        const kernel = session.kernel;
        const t1 = kernel.createContext({ tenantId: 't1', actorId: 'a1' });
        const t2 = kernel.createContext({ tenantId: 't2', actorId: 'a2' });
        const saved = await kernel
          .requirePort<{ saveArtifact(ctx: unknown, input: unknown): Promise<{ artifact: { id: string } }> }>('artifacts@1')
          .saveArtifact(t1, { key: 'notes/a', content: 'hello', kind: 'data' });

        // With the context it is handed, the connector reads that tenant's records.
        const found = (await view.getArtifact!(t1, saved.artifact.id)) as { id: string } | undefined;
        assert.equal(found?.id, saved.artifact.id);
        assert.equal(await view.getArtifact!(t2, saved.artifact.id), undefined);
        // A context it made up, or one changed to another tenant, is refused.
        await assert.rejects(async () => view.getArtifact!({ tenantId: 't1', traceId: 'forged' }, saved.artifact.id), { code: 'CONTEXT_NOT_ISSUED' });
        await assert.rejects(async () => view.getArtifact!({ ...t2, tenantId: 't1' }, saved.artifact.id), { code: 'CONTEXT_TENANT_MISMATCH' });

        // The kernel names the consumer "<kind>:<id>", so it can never pass for a kit.
        assert.throws(() => kernel.readOnlyPortView('artifacts@1', 'artifacts'), /consumer is named/);
        assert.equal(kernel.readOnlyPortView('vault@1', 'connector:reader'), undefined);
      } finally {
        await session.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
