import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { POINT_OUTPUT_RELEASE } from '@nsym/contract-tasks';
import { POINT_CONTEXT_BUILD } from '@nsym/contract-executor';
import { buildSecretsContractCases, SECRETS_PORT, type SecretsPort } from '@nsym/contract-secrets';
import inprocBusEngine from '@nsym/engine-bus-inproc';
import memoryStoreEngine from '@nsym/engine-store-memory';
import envVaultEngine from '@nsym/engine-vault-env';
import type { EngineDefinition } from '@nsym/sdk';
import { bootKitInIsolation } from '@nsym/testkit';
import secretsKit from '../src/index.js';

function engines(): Map<string, EngineDefinition> {
  return new Map<string, EngineDefinition>([
    ['store', memoryStoreEngine],
    ['bus', inprocBusEngine],
    ['vault', envVaultEngine],
  ]);
}

describe('@nsym/kit-secrets (standalone + secrets@1 contract suite)', () => {
  for (const tc of buildSecretsContractCases(async () => {
    const h = await bootKitInIsolation(secretsKit, {
      engineDefinitions: engines(),
      runtimeOverrides: { vault: { env: { API_TOKEN: 'sk-test-999' } } },
    });
    return {
      secrets: h.kernel.requirePort<SecretsPort>(SECRETS_PORT),
      ctx: h.kernel.createContext({ tenantId: 't1' }),
      vaultKey: 'API_TOKEN',
      expectedSecret: 'sk-test-999',
      cleanup: () => h.stop(),
    };
  })) {
    it(`contract: ${tc.name}`, () => tc.run());
  }

  it('redacts leased secrets in context.build filter and blocks them in output.release guard', async () => {
    const SECRET = 'sk-leak-check-123';
    const h = await bootKitInIsolation(secretsKit, {
      engineDefinitions: engines(),
      runtimeOverrides: { vault: { env: { MY_KEY: SECRET } } },
    });
    const secrets = h.kernel.requirePort<SecretsPort>(SECRETS_PORT);
    const ctx = h.kernel.createContext({ tenantId: 't1' });
    await secrets.registerRef(ctx, { id: 'c1', target: 'svc', vaultKey: 'MY_KEY' });
    await secrets.leaseForTarget(ctx, 'svc');

    const filtered = await h.kernel.runContextPipeline(POINT_CONTEXT_BUILD, ctx, {}, [
      { id: 'i1', source: 'tool:x', tenantId: 't1', kind: 'tool_output', content: `token=${SECRET}` },
    ]);
    assert.equal(filtered[0]?.content, 'token=[REDACTED]');

    const blocked = await h.kernel.runGuards(POINT_OUTPUT_RELEASE, ctx, { text: `leaked ${SECRET}` });
    assert.equal(blocked.decision, 'deny');
    assert.equal(blocked.code, 'SECRET_LEAK_BLOCKED');

    const clean = await h.kernel.runGuards(POINT_OUTPUT_RELEASE, ctx, { text: 'safe text' });
    assert.equal(clean.decision, 'allow');
    await h.stop();
  });
});
