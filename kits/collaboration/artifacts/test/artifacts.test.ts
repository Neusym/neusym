import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ARTIFACTS_PORT,
  buildArtifactsContractCases,
  type ArtifactsPort,
} from '@nsym/contract-artifacts';
import { SECRETS_PORT, type SecretsPort } from '@nsym/contract-secrets';
import memoryBlobsEngine from '@nsym/engine-blobs-memory';
import inprocBusEngine from '@nsym/engine-bus-inproc';
import memoryStoreEngine from '@nsym/engine-store-memory';
import type { EngineDefinition } from '@nsym/sdk';
import { bootKitInIsolation } from '@nsym/testkit';
import artifactsKit from '../src/index.js';

const engines = (): Map<string, EngineDefinition> =>
  new Map<string, EngineDefinition>([
    ['store', memoryStoreEngine],
    ['bus', inprocBusEngine],
    ['blobs', memoryBlobsEngine],
  ]);

describe('@nsym/kit-artifacts (standalone isolation & artifacts@1 contract)', () => {
  for (const tc of buildArtifactsContractCases(async () => {
    const h = await bootKitInIsolation(artifactsKit, { level: 'draft', engineDefinitions: engines() });
    return {
      artifacts: h.kernel.requirePort<ArtifactsPort>(ARTIFACTS_PORT),
      ctx: h.kernel.createContext({ tenantId: 'tenant-a' }),
      otherTenantCtx: h.kernel.createContext({ tenantId: 'tenant-b' }),
      cleanup: () => h.stop(),
    };
  })) {
    it(tc.name, async () => {
      await tc.run();
    });
  }

  it('creates a new version when promoting kind for identical content and redacts leased secrets before blob storage', async () => {
    const secret = 'sk-artifact-secret-999';
    const stubSecrets: SecretsPort = {
      async registerRef() {
        throw new Error('unused');
      },
      async leaseForTarget() {
        throw new Error('unused');
      },
      redactText(_ctx, text) {
        return text.replaceAll(secret, '[REDACTED]');
      },
      redactValue(_ctx, value) {
        return JSON.parse(JSON.stringify(value).replaceAll(secret, '[REDACTED]'));
      },
      containsSecret(_ctx, text) {
        return text.includes(secret);
      },
    };
    const h = await bootKitInIsolation(artifactsKit, {
      level: 'draft',
      engineDefinitions: engines(),
      stubPorts: { [SECRETS_PORT]: stubSecrets },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a' });
      const artifacts = h.kernel.requirePort<ArtifactsPort>(ARTIFACTS_PORT);

      // 1. Secret in content and metadata is redacted before hashing/persisting
      const v1 = await artifacts.saveArtifact(ctx, {
        key: 'notes/check.txt',
        kind: 'draft',
        content: `Report with token ${secret}`,
        metadata: { raw: secret },
      });
      const loaded = await artifacts.getArtifactContent(ctx, v1.artifact.id);
      assert.equal(loaded?.text, 'Report with token [REDACTED]');
      assert.equal((loaded?.artifact.metadata as { raw: string }).raw, '[REDACTED]');
      assert.ok(!JSON.stringify(loaded).includes(secret));

      // 2. Same content promoted from 'draft' -> 'evidence' creates v2 rather than silently returning 'draft'
      const v2 = await artifacts.saveArtifact(ctx, {
        key: 'notes/check.txt',
        kind: 'evidence',
        content: `Report with token ${secret}`,
      });
      assert.equal(v2.deduplicated, false);
      assert.equal(v2.artifact.version, 2);
      assert.equal(v2.artifact.kind, 'evidence');
      assert.equal(v2.artifact.sha256, v1.artifact.sha256);
    } finally {
      await h.stop();
    }
  });
});
