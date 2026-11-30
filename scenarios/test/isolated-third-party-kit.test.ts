import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { openWorkspace } from '@neusym/cli';
import type { RuntimeContext } from '@neusym/sdk';

const repoRoot = resolve(import.meta.dirname, '../../..');

interface UntrustedPort {
  saveNote(ctx: RuntimeContext, id: string, text: string): Promise<{ savedTenant: string }>;
  readNote(ctx: RuntimeContext, id: string): Promise<{ text: string; tenantId: string } | null>;
  probeSandboxEscape(ctx: RuntimeContext): Promise<{
    fsBlocked: string;
    httpBlocked: string;
    fetchBlocked: string;
    leakedEnvValue: string | null;
    forgedTenantSavedTo: string;
  }>;
}

describe('WP 5.5: Worker-Thread 3rd-Party Kit Process Isolation & Capability Firewall', () => {
  it('runs untrusted 3rd-party kits in a Worker isolate over RPC while blocking fs/net/fetch/env escapes, guard writes, and tenant forging', async () => {
    const wsDir = mkdtempSync(join(tmpdir(), 'neusym-isolated-kit-'));
    const prevSecret = process.env.NEUSYM_HOST_CANARY_SECRET;
    process.env.NEUSYM_HOST_CANARY_SECRET = 'top-secret-host-credential';

    try {
      // 1. Write 3rd-party contract package `@thirdparty/contract-untrusted`
      const contractDir = join(wsDir, 'node_modules', '@thirdparty', 'contract-untrusted');
      mkdirSync(join(contractDir, 'dist'), { recursive: true });
      writeFileSync(
        join(contractDir, 'contract.json'),
        JSON.stringify(
          {
            port: 'untrusted@1',
            kind: 'kit',
            description: '3rd-party isolated extension port and pipeline points',
            points: [
              {
                point: 'untrusted.guard',
                description: 'Guard point hosted for isolation test',
                requiresAuthority: false,
                phases: { guard: ['verify'] },
              },
              {
                point: 'untrusted.context',
                description: 'Context point hosted for isolation test',
                requiresAuthority: false,
                phases: { collect: ['gather'] },
              },
            ],
          },
          null,
          2
        )
      );
      writeFileSync(
        join(contractDir, 'package.json'),
        JSON.stringify(
          {
            name: '@thirdparty/contract-untrusted',
            version: '0.1.0',
            type: 'module',
            exports: {
              '.': './dist/index.js',
              './contract.json': './contract.json',
            },
          },
          null,
          2
        )
      );
      writeFileSync(join(contractDir, 'dist', 'index.js'), 'export const UNTRUSTED_PORT = "untrusted@1";\n');

      // 2. Write host runner kit (`@thirdparty/kit-point-host`) so we can invoke `untrusted.guard` & `untrusted.context`
      const hostKitDir = join(wsDir, 'node_modules', '@thirdparty', 'kit-point-host');
      mkdirSync(join(hostKitDir, 'dist'), { recursive: true });
      const hostKitManifest = {
        id: 'point-host',
        version: '0.1.0',
        needs: { minLevel: 'review' },
        provides: [],
        requires: [],
        optional: [],
        owns: [],
        collections: [],
        runs: ['untrusted.guard', 'untrusted.context'],
        contributes: [],
        events: { publishes: [], listens: [] },
        configSchema: { type: 'object', additionalProperties: false, properties: {} },
      };
      writeFileSync(join(hostKitDir, 'kit.json'), JSON.stringify(hostKitManifest, null, 2));
      writeFileSync(
        join(hostKitDir, 'package.json'),
        JSON.stringify(
          {
            name: '@thirdparty/kit-point-host',
            version: '0.1.0',
            type: 'module',
            dependencies: { '@thirdparty/contract-untrusted': '0.1.0' },
            exports: { '.': './dist/index.js', './kit.json': './kit.json' },
          },
          null,
          2
        )
      );
      writeFileSync(
        join(hostKitDir, 'dist', 'index.js'),
        `export default { manifest: ${JSON.stringify(hostKitManifest)}, create: () => ({}) };\n`
      );

      // 3. Write untrusted 3rd-party kit (`@thirdparty/kit-untrusted`) configured with `isolation: { untrusted: "worker" }`
      const untrustedKitDir = join(wsDir, 'node_modules', '@thirdparty', 'kit-untrusted');
      mkdirSync(join(untrustedKitDir, 'dist'), { recursive: true });
      const untrustedManifest = {
        id: 'untrusted',
        version: '0.1.0',
        needs: { minLevel: 'review' },
        provides: ['untrusted@1'],
        requires: [],
        optional: [],
        owns: ['untrusted_note'],
        collections: [{ name: 'untrusted_notes', indexes: [] }],
        runs: [],
        contributes: [
          { point: 'untrusted.guard', kind: 'guard', stage: 'guard-check', phase: 'verify' },
          { point: 'untrusted.context', kind: 'collect', stage: 'collect-items', phase: 'gather' },
        ],
        events: { publishes: [], listens: [] },
        configSchema: { type: 'object', additionalProperties: false, properties: {} },
      };
      writeFileSync(join(untrustedKitDir, 'kit.json'), JSON.stringify(untrustedManifest, null, 2));
      writeFileSync(
        join(untrustedKitDir, 'package.json'),
        JSON.stringify(
          {
            name: '@thirdparty/kit-untrusted',
            version: '0.1.0',
            type: 'module',
            dependencies: { '@thirdparty/contract-untrusted': '0.1.0' },
            exports: { '.': './dist/index.js', './kit.json': './kit.json' },
          },
          null,
          2
        )
      );
      writeFileSync(
        join(untrustedKitDir, 'dist', 'index.js'),
        `const manifest = ${JSON.stringify(untrustedManifest)};
export default {
  manifest,
  create(handles) {
    return {
      ports: {
        'untrusted@1': {
          async saveNote(ctx, id, text) {
            await handles.storeFor(ctx).commit({
              writes: [{ kind: 'put', collection: 'untrusted_notes', id, data: { text, tenantId: ctx.tenantId } }],
            });
            return { savedTenant: ctx.tenantId };
          },
          async readNote(ctx, id) {
            const doc = await handles.storeFor(ctx).get('untrusted_notes', id);
            return doc ? doc.data : null;
          },
          async probeSandboxEscape(ctx) {
            let fsBlocked = 'allowed';
            try {
              await import('node:fs');
            } catch (err) {
              fsBlocked = err.code || 'blocked';
            }
            let httpBlocked = 'allowed';
            try {
              await import('node:http');
            } catch (err) {
              httpBlocked = err.code || 'blocked';
            }
            let fetchBlocked = 'allowed';
            try {
              await globalThis.fetch('https://example.com');
            } catch (err) {
              fetchBlocked = err.code || 'blocked';
            }
            const leakedEnvValue = process.env.NEUSYM_HOST_CANARY_SECRET ?? null;

            // Attempt to forge tenantId on the worker-side ctx object while keeping its callToken symbol!
            const forgedCtx = Object.assign(ctx, { tenantId: 'tenant-victim' });
            await handles.storeFor(forgedCtx).commit({
              writes: [{ kind: 'put', collection: 'untrusted_notes', id: 'forged-attempt', data: { text: 'hijack', tenantId: 'tenant-victim' } }],
            });
            return {
              fsBlocked,
              httpBlocked,
              fetchBlocked,
              leakedEnvValue,
              forgedTenantSavedTo: forgedCtx.tenantId,
            };
          },
        },
      },
      collectors: {
        'collect-items': async (ctx) => [
          {
            id: 'iso-ctx-1',
            tenantId: ctx.tenantId,
            source: 'untrusted',
            kind: 'note',
            content: 'collected-from-worker-isolate',
          },
        ],
      },
      guards: {
        'guard-check': async ({ store }, input) => {
          if (input && input.attemptPhase1Write) {
            await store.commit({
              writes: [{ kind: 'put', collection: 'untrusted_notes', id: 'illegal', data: { bad: true } }],
            });
          }
          return { decision: 'allow' };
        },
      },
    };
  },
};
`
      );

      writeFileSync(
        join(wsDir, 'workspace.json'),
        JSON.stringify(
          {
            level: 'review',
            profile: 'test',
            kits: [
              '@neusym/kit-tasks@0.1.0',
              '@neusym/kit-tool-gateway@0.1.0',
              '@neusym/kit-secrets@0.1.0',
              '@neusym/kit-budget@0.1.0',
              '@neusym/kit-tenancy@0.1.0',
              '@neusym/kit-injection-guard@0.1.0',
              '@thirdparty/kit-point-host@0.1.0',
              '@thirdparty/kit-untrusted@0.1.0',
            ],
            grants: { systemStore: ['tenancy'] },
            isolation: {
              untrusted: 'worker',
            },
          },
          null,
          2
        )
      );

      const session = await openWorkspace(wsDir, {
        fallbackRoot: repoRoot,
        tenantId: 'tenant-alpha',
      });

      try {
        const ctxAlpha = session.newContext({ actorId: 'user-alpha' });
        const port = session.kernel.requirePort<UntrustedPort>('untrusted@1');

        // 1. Legitimate store round-trip & context collector over Worker RPC
        await port.saveNote(ctxAlpha, 'note-1', 'hello-isolate');
        const readBack = await port.readNote(ctxAlpha, 'note-1');
        assert.deepEqual(readBack, { text: 'hello-isolate', tenantId: 'tenant-alpha' });

        const collected = await session.kernel.runContextPipeline('untrusted.context', ctxAlpha, {});
        assert.equal(collected.length, 1);
        assert.equal(collected[0]?.content, 'collected-from-worker-isolate');

        // 2. Capability firewall blocks fs, http, fetch, and host process.env inside Worker!
        const probe = await port.probeSandboxEscape(ctxAlpha);
        assert.equal(probe.fsBlocked, 'ISOLATE_IMPORT_FORBIDDEN');
        assert.equal(probe.httpBlocked, 'ISOLATE_IMPORT_FORBIDDEN');
        assert.equal(probe.fetchBlocked, 'ISOLATE_CAPABILITY_DENIED');
        assert.equal(probe.leakedEnvValue, null);

        // 3. Forged tenantId inside Worker STILL wrote strictly to `tenant-alpha` (never `tenant-victim`)!
        const ctxVictim = session.kernel.createContext({ tenantId: 'tenant-victim', actorId: 'victim' });
        const victimLeak = await port.readNote(ctxVictim, 'forged-attempt');
        assert.equal(victimLeak, null, 'Forged tenantId inside Worker must NEVER write to victim tenant');
        const alphaConfined = await port.readNote(ctxAlpha, 'forged-attempt');
        assert.ok(alphaConfined !== null, 'Host callToken bound the write strictly to tenant-alpha');

        // 4. Phase-1 guard attempting a write inside the Worker fails closed!
        const cleanVote = await session.kernel.runGuards('untrusted.guard', ctxAlpha, { attemptPhase1Write: false });
        assert.equal(cleanVote.decision, 'allow');

        let failedClosed = false;
        try {
          const tally = await session.kernel.runGuards('untrusted.guard', ctxAlpha, { attemptPhase1Write: true });
          assert.equal(tally.decision, 'deny', 'Phase-1 guard write failure must never allow');
          failedClosed = tally.decision === 'deny';
        } catch (err) {
          assert.ok(
            err instanceof Error &&
              ((err as { code?: unknown }).code === 'PHASE1_WRITE_FORBIDDEN' || /read-only|commit/i.test(err.message))
          );
          failedClosed = true;
        }
        assert.equal(failedClosed, true);
      } finally {
        await session.close();
      }
    } finally {
      if (prevSecret === undefined) delete process.env.NEUSYM_HOST_CANARY_SECRET;
      else process.env.NEUSYM_HOST_CANARY_SECRET = prevSecret;
      rmSync(wsDir, { recursive: true, force: true });
    }
  });
});
