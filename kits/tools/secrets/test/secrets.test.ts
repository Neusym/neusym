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

  it('review #11: with allowedVaultKeys set, refs may name only those vault keys', async () => {
    const h = await bootKitInIsolation(secretsKit, {
      engineDefinitions: engines(),
      kitConfig: { allowedVaultKeys: ['CRM_API_KEY', 'ERP_*'] },
      runtimeOverrides: { vault: { env: { CRM_API_KEY: 'crm-1', ERP_TOKEN: 'erp-1', AWS_SECRET_ACCESS_KEY: 'aws-1' } } },
    });
    try {
      const secrets = h.kernel.requirePort<SecretsPort>(SECRETS_PORT);
      const ctx = h.kernel.createContext({ tenantId: 't1' });
      await secrets.registerRef(ctx, { id: 'crm', target: 'crm', vaultKey: 'CRM_API_KEY' });
      await secrets.registerRef(ctx, { id: 'erp', target: 'erp', vaultKey: 'ERP_TOKEN' });
      assert.equal((await secrets.leaseForTarget(ctx, 'erp')).secretValue, 'erp-1');
      await assert.rejects(
        secrets.registerRef(ctx, { id: 'aws', target: 'aws', vaultKey: 'AWS_SECRET_ACCESS_KEY' }),
        { code: 'VAULT_KEY_NOT_ALLOWED' }
      );
      // A ref stored before the list existed (written straight to the store) cannot be leased either.
      await h.store.commit({
        tenantId: 't1',
        writes: [
          {
            kind: 'put',
            collection: 'credential_refs',
            id: 'old',
            data: { id: 'old', target: 'legacy', vaultKey: 'AWS_SECRET_ACCESS_KEY' },
          },
        ],
      });
      await assert.rejects(secrets.leaseForTarget(ctx, 'legacy'), { code: 'VAULT_KEY_NOT_ALLOWED' });
    } finally {
      await h.stop();
    }
  });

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

  it("never acts as an oracle for another tenant's leased value, while platform secrets stay scrubbed for all", async () => {
    const A_SECRET = 'sk-tenant-a-777';
    const PLATFORM = 'sk-platform-model-key';
    const h = await bootKitInIsolation(secretsKit, {
      engineDefinitions: engines(),
      runtimeOverrides: { vault: { env: { A_KEY: A_SECRET, MODEL_KEY: PLATFORM } } },
    });
    const secrets = h.kernel.requirePort<SecretsPort>(SECRETS_PORT);
    const ctxA = h.kernel.createContext({ tenantId: 'tenant-a' });
    const ctxB = h.kernel.createContext({ tenantId: 'tenant-b' });
    await secrets.registerRef(ctxA, { id: 'a', target: 'svc-a', vaultKey: 'A_KEY' });
    await secrets.leaseForTarget(ctxA, 'svc-a');
    // A platform secret leased straight from the vault (as the loader does for an engine's key).
    await h.kernel.requirePort<{ lease(key: string, ttl: number): Promise<unknown> }>('vault@1').lease('MODEL_KEY', 60);

    // Tenant A's own value is redacted and blocked for A.
    assert.equal(secrets.redactText(ctxA, `x ${A_SECRET}`), 'x [REDACTED]');
    assert.equal((await h.kernel.runGuards(POINT_OUTPUT_RELEASE, ctxA, { text: A_SECRET })).code, 'SECRET_LEAK_BLOCKED');

    // Tenant B guessing A's value learns nothing: neither redacted nor blocked.
    assert.equal(secrets.redactText(ctxB, `guess ${A_SECRET}`), `guess ${A_SECRET}`);
    assert.equal(secrets.containsSecret(ctxB, A_SECRET), false);
    assert.notEqual((await h.kernel.runGuards(POINT_OUTPUT_RELEASE, ctxB, { text: A_SECRET })).decision, 'deny');

    // The platform secret is still scrubbed for every tenant, even next to A's value.
    assert.equal(secrets.redactText(ctxB, `${PLATFORM} ${A_SECRET}`), `[REDACTED] ${A_SECRET}`);
    assert.equal(secrets.redactText(ctxA, `${PLATFORM} ${A_SECRET}`), '[REDACTED] [REDACTED]');
    // Text that already holds the private-use sentinels survives the masking unchanged.
    const tricky = `\uE000\uE0010\uE002 ${A_SECRET} \uE000o`;
    assert.equal(secrets.redactText(ctxB, tricky), tricky);
    await h.stop();
  });

  it('redacts object keys, numbers, and a secret that contains another one whole', async () => {
    const h = await bootKitInIsolation(secretsKit, {
      engineDefinitions: engines(),
      runtimeOverrides: { vault: { env: { KEY: 'sk-live-ABCDEF123456', PIN: '482913', SHORT: 'hunter2', LONG: 'hunter2-9f8e7d6c5b4a' } } },
    });
    const secrets = h.kernel.requirePort<SecretsPort>(SECRETS_PORT);
    const ctx = h.kernel.createContext({ tenantId: 't1' });
    for (const key of ['KEY', 'PIN', 'SHORT', 'LONG']) {
      await secrets.registerRef(ctx, { id: key, target: key, vaultKey: key });
      await secrets.leaseForTarget(ctx, key);
    }

    const out = secrets.redactValue(ctx, {
      headers: { 'sk-live-ABCDEF123456': 'bearer', other: 1 },
      pin: 482913,
      count: 7,
      ok: true,
    });
    assert.deepEqual(out, { headers: { '[REDACTED]': 'bearer', other: 1 }, pin: '[REDACTED]', count: 7, ok: true });
    // Two keys that redact alike are both kept
    assert.deepEqual(Object.keys(secrets.redactValue(ctx, { 'a-482913': 1, 'a-hunter2': 2 })), ['a-[REDACTED]', 'a-[REDACTED]#2']);
    // The longer secret goes whole, not as "[REDACTED]-9f8e7d6c5b4a"
    assert.equal(secrets.redactText(ctx, 'token=hunter2-9f8e7d6c5b4a'), 'token=[REDACTED]');
    await h.stop();
  });

  it('prevents a short foreign-tenant secret from masking a longer platform secret that contains it', async () => {
    const FOREIGN_SUB = 'plat-sub';
    const PLATFORM_SUPER = 'sk-plat-sub-999999';
    const h = await bootKitInIsolation(secretsKit, {
      engineDefinitions: engines(),
      runtimeOverrides: { vault: { env: { B_KEY: FOREIGN_SUB, PLAT_KEY: PLATFORM_SUPER } } },
    });
    const secrets = h.kernel.requirePort<SecretsPort>(SECRETS_PORT);
    const ctxA = h.kernel.createContext({ tenantId: 'tenant-a' });
    const ctxB = h.kernel.createContext({ tenantId: 'tenant-b' });

    await secrets.registerRef(ctxB, { id: 'b', target: 'svc-b', vaultKey: 'B_KEY' });
    await secrets.leaseForTarget(ctxB, 'svc-b');
    await h.kernel.requirePort<{ lease(key: string, ttl: number): Promise<unknown> }>('vault@1').lease('PLAT_KEY', 60);

    // Tenant A must still have the full platform secret redacted even though tenant B leased a substring of it
    assert.equal(secrets.redactText(ctxA, `key=${PLATFORM_SUPER}`), 'key=[REDACTED]');
    assert.equal(secrets.containsSecret(ctxA, `key=${PLATFORM_SUPER}`), true);
    await h.stop();
  });
});
