import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { POINT_OUTPUT_RELEASE } from '@neusym/contract-tasks';
import { POINT_CONTEXT_BUILD } from '@neusym/contract-executor';
import { buildRedactorContractCases, REDACTOR_PORT, type RedactorPort } from '@neusym/contract-redactor';
import { buildSecretsContractCases, SECRETS_PORT, type SecretsPort } from '@neusym/contract-secrets';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import memoryStoreDriver from '@neusym/driver-store-memory';
import envVaultDriver from '@neusym/driver-vault-env';
import type { VaultDriver } from '@neusym/contract-vault';
import { EMPTY_CONFIG_SCHEMA, type DriverDefinition, type KitDefinition } from '@neusym/sdk';
import { bootKitInIsolation } from '@neusym/testkit';
import secretsKit from '../src/index.js';

/** A kit (`id`) that asks for `port` and keeps the facade the kernel hands it. */
function probeKit(id: string, port: string, keep: (facade: unknown) => void): KitDefinition {
  return {
    manifest: {
      id,
      version: '0.1.0',
      needs: { minLevel: 'review' },
      provides: [],
      requires: [port],
      optional: [],
      owns: [],
      collections: [],
      runs: [],
      contributes: [],
      events: { publishes: [], listens: [] },
      configSchema: EMPTY_CONFIG_SCHEMA,
    },
    create(handles) {
      keep(handles.requirePort(port));
      return {};
    },
  };
}

function drivers(): Map<string, DriverDefinition> {
  return new Map<string, DriverDefinition>([
    ['store', memoryStoreDriver],
    ['bus', inprocBusDriver],
    ['vault', envVaultDriver],
  ]);
}

describe('@neusym/kit-secrets (standalone + secrets@1 contract suite)', () => {
  for (const tc of buildSecretsContractCases(async () => {
    const h = await bootKitInIsolation(secretsKit, {
      driverDefinitions: drivers(),
      runtimeOverrides: { vault: { env: { API_TOKEN: 'sk-test-999' } } },
    });
    return {
      secrets: h.kernel.requirePort<SecretsPort>(SECRETS_PORT),
      ctx: h.kernel.createContext({ tenantId: 't1' }),
      otherTenantCtx: h.kernel.createContext({ tenantId: 't2' }),
      vaultKey: 'API_TOKEN',
      expectedSecret: 'sk-test-999',
      cleanup: () => h.stop(),
    };
  })) {
    it(`contract: ${tc.name}`, () => tc.run());
  }

  for (const tc of buildRedactorContractCases(async () => {
    const h = await bootKitInIsolation(secretsKit, {
      driverDefinitions: drivers(),
      runtimeOverrides: { vault: { env: { API_TOKEN: 'sk-test-999' } } },
    });
    const ctx = h.kernel.createContext({ tenantId: 't1' });
    // A static ref the tenant registered: warming the tenant leases it, so the redactor knows its value.
    await h.kernel.requirePort<SecretsPort>(SECRETS_PORT).registerRef(ctx, { id: 'ref-1', target: 'api-a', vaultKey: 'API_TOKEN' });
    return {
      redactor: h.kernel.requirePort<RedactorPort>(REDACTOR_PORT),
      ctx,
      otherTenantCtx: h.kernel.createContext({ tenantId: 't2' }),
      expectedSecret: 'sk-test-999',
      cleanup: () => h.stop(),
    };
  })) {
    it(`redactor@1 contract: ${tc.name}`, () => tc.run());
  }

  it("registerRef replaces the target's ref, also one registered under another id", async () => {
    const h = await bootKitInIsolation(secretsKit, {
      driverDefinitions: drivers(),
      runtimeOverrides: { vault: { env: { OLD_TOKEN: 'tok-old', NEW_TOKEN: 'tok-new', OTHER_TOKEN: 'tok-other' } } },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1' });
      const secrets = h.kernel.requirePort<SecretsPort>(SECRETS_PORT);
      await secrets.registerRef(ctx, { id: 'old-id', target: 'api', vaultKey: 'OLD_TOKEN' });
      await secrets.registerRef(ctx, { id: 'other', target: 'api-b', vaultKey: 'OTHER_TOKEN' });
      await secrets.registerRef(ctx, { id: 'new-id', target: 'api', vaultKey: 'NEW_TOKEN' });
      const lease = await secrets.leaseForTarget(ctx, 'api');
      assert.deepEqual([lease.refId, lease.secretValue], ['new-id', 'tok-new']);
      assert.equal(await h.store.get('t1', 'credential_refs', 'old-id'), undefined, 'the renamed ref is gone');
      assert.equal((await secrets.leaseForTarget(ctx, 'api-b')).secretValue, 'tok-other', "another target's ref stays");
    } finally {
      await h.stop();
    }
  });

  it('hands kits no registerRef (hostMembers), and redactor@1 only its redaction members', async () => {
    let secretsFacade: SecretsPort | undefined;
    let redactorFacade: RedactorPort | undefined;
    const h = await bootKitInIsolation(secretsKit, {
      driverDefinitions: drivers(),
      extraKits: [
        probeKit('probe-secrets', SECRETS_PORT, (p) => (secretsFacade = p as SecretsPort)),
        probeKit('probe-redactor', REDACTOR_PORT, (p) => (redactorFacade = p as RedactorPort)),
      ],
    });
    try {
      assert.equal(secretsFacade?.registerRef, undefined);
      assert.equal(typeof secretsFacade?.leaseForTarget, 'function');
      assert.equal(typeof h.kernel.requirePort<SecretsPort>(SECRETS_PORT).registerRef, 'function');
      assert.deepEqual(Object.keys(redactorFacade ?? {}).sort(), [
        'containsSecret',
        'maxSecretLength',
        'redactText',
        'redactValue',
        'warmTenant',
      ]);
    } finally {
      await h.stop();
    }
  });

  it('reports tenant-scoped maxSecretLength without cross-tenant leakage', async () => {
    const longJwt = 'eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.' + 'A'.repeat(180);
    const h = await bootKitInIsolation(secretsKit, {
      driverDefinitions: drivers(),
      runtimeOverrides: { vault: { env: { LONG_JWT: longJwt, SHORT_KEY: 'sk-short' } } },
    });
    try {
      const secrets = h.kernel.requirePort<SecretsPort>(SECRETS_PORT);
      const redactor = h.kernel.requirePort<RedactorPort>(REDACTOR_PORT);
      const t1 = h.kernel.createContext({ tenantId: 't1' });
      const t2 = h.kernel.createContext({ tenantId: 't2' });
      await secrets.registerRef(t1, { id: 'r1', target: 'api', vaultKey: 'LONG_JWT' });
      await secrets.registerRef(t2, { id: 'r2', target: 'api', vaultKey: 'SHORT_KEY' });
      await redactor.warmTenant(t1);
      await redactor.warmTenant(t2);
      assert.equal(redactor.maxSecretLength?.(t1), longJwt.length);
      assert.equal(redactor.maxSecretLength?.(t2), 'sk-short'.length);
    } finally {
      await h.stop();
    }
  });

  it('review #11: with allowedVaultKeys set, refs may name only those vault keys', async () => {
    const h = await bootKitInIsolation(secretsKit, {
      driverDefinitions: drivers(),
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

  it('{tenantId} in allowedVaultKeys confines each tenant to its own vault keys', async () => {
    const h = await bootKitInIsolation(secretsKit, {
      driverDefinitions: drivers(),
      kitConfig: { allowedVaultKeys: ['tenants/{tenantId}/*', 'models/{tenantId}', 'shared/geo'] },
      runtimeOverrides: {
        vault: {
          env: {
            'tenants/t1/crm': 'crm-t1',
            'tenants/t2/crm': 'crm-t2',
            'tenants/t2/evil/crm': 'crm-t2-evil',
            'models/t1': 'model-t1',
            'shared/geo': 'geo-all',
            PLATFORM_MODEL_KEY: 'platform-1',
          },
        },
      },
    });
    try {
      const secrets = h.kernel.requirePort<SecretsPort>(SECRETS_PORT);
      const t1 = h.kernel.createContext({ tenantId: 't1' });
      const t2 = h.kernel.createContext({ tenantId: 't2' });
      await secrets.registerRef(t1, { id: 'crm', target: 'crm', vaultKey: 'tenants/t1/crm' });
      await secrets.registerRef(t1, { id: 'model', target: 'model', vaultKey: 'models/t1' });
      await secrets.registerRef(t2, { id: 'geo', target: 'geo', vaultKey: 'shared/geo' });
      assert.equal((await secrets.leaseForTarget(t1, 'crm')).secretValue, 'crm-t1');
      assert.equal((await secrets.leaseForTarget(t1, 'model')).secretValue, 'model-t1');
      assert.equal((await secrets.leaseForTarget(t2, 'geo')).secretValue, 'geo-all');

      // Another tenant's key, a platform key, and an exact entry meant for another tenant are refused.
      for (const vaultKey of ['tenants/t2/crm', 'PLATFORM_MODEL_KEY', 'tenants/{tenantId}/crm']) {
        await assert.rejects(secrets.registerRef(t1, { id: 'x', target: 'x', vaultKey }), { code: 'VAULT_KEY_NOT_ALLOWED' });
      }
      await assert.rejects(secrets.registerRef(t2, { id: 'm', target: 'm', vaultKey: 'models/t1' }), {
        code: 'VAULT_KEY_NOT_ALLOWED',
      });
      // A tenant id holding the separator could reach into another tenant's subtree: it matches nothing.
      const sneaky = h.kernel.createContext({ tenantId: 't2/evil' });
      await assert.rejects(
        secrets.registerRef(sneaky, { id: 'crm', target: 'crm', vaultKey: 'tenants/t2/evil/crm' }),
        { code: 'VAULT_KEY_NOT_ALLOWED' }
      );
      // A ref written straight to the store for another tenant's key is not leased either.
      await h.store.commit({
        tenantId: 't1',
        writes: [{ kind: 'put', collection: 'credential_refs', id: 'old', data: { id: 'old', target: 'stolen', vaultKey: 'tenants/t2/crm' } }],
      });
      await assert.rejects(secrets.leaseForTarget(t1, 'stolen'), { code: 'VAULT_KEY_NOT_ALLOWED' });
    } finally {
      await h.stop();
    }

    // `{tenantId}` straight before the '*' would let tenant "a" name every key of tenant "ab".
    await assert.rejects(
      bootKitInIsolation(secretsKit, { driverDefinitions: drivers(), kitConfig: { allowedVaultKeys: ['tenants/{tenantId}*'] } }),
      { code: 'INVALID_VAULT_KEY_PATTERN' }
    );
  });

  it('§7 #10: after a restart, a static secret leased before it is redacted before anything is leased again', async () => {
    const SECRET = 'sk-before-restart-42';
    const env = { vault: { env: { MY_KEY: SECRET, DB_CREDS: 'db-user-1' } } };
    const first = await bootKitInIsolation(secretsKit, { driverDefinitions: drivers(), runtimeOverrides: env });
    const sharedStore = first.store;
    const ctx1 = first.kernel.createContext({ tenantId: 't1' });
    const before = first.kernel.requirePort<SecretsPort>(SECRETS_PORT);
    await before.registerRef(ctx1, { id: 'c1', target: 'svc', vaultKey: 'MY_KEY' });
    await before.registerRef(ctx1, { id: 'd1', target: 'db', vaultKey: 'DB_CREDS', dynamic: true });
    await before.leaseForTarget(ctx1, 'svc');
    await first.stop();

    // A new process over the same store, counting what it asks the vault for.
    const leasedKeys: string[] = [];
    const countingVault: DriverDefinition = {
      ...envVaultDriver,
      async create(driverEnv, config) {
        const vault = (await envVaultDriver.create(driverEnv, config)) as VaultDriver;
        return new Proxy(vault, {
          get(target, prop, receiver) {
            const value = Reflect.get(target, prop, receiver) as unknown;
            if (prop === 'lease') {
              return (key: string, ttl: number) => {
                leasedKeys.push(key);
                return target.lease(key, ttl);
              };
            }
            return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
          },
        });
      },
    };
    const second = await bootKitInIsolation(secretsKit, {
      driverDefinitions: new Map<string, DriverDefinition>([
        ['store', { ...memoryStoreDriver, create: () => sharedStore }],
        ['bus', inprocBusDriver],
        ['vault', countingVault],
      ]),
      runtimeOverrides: env,
    });
    try {
      const ctx = second.kernel.createContext({ tenantId: 't1' });
      const filtered = await second.kernel.runContextPipeline(POINT_CONTEXT_BUILD, ctx, {}, [
        { id: 'i1', source: 'tool:x', tenantId: 't1', kind: 'tool_output', content: `token=${SECRET}` },
      ]);
      assert.equal(filtered[0]?.content, 'token=[REDACTED]');
      const blocked = await second.kernel.runGuards(POINT_OUTPUT_RELEASE, ctx, { text: `leaked ${SECRET}` });
      assert.equal(blocked.code, 'SECRET_LEAK_BLOCKED');
      // The dynamic secret was not leased just to learn its value: that would issue a new credential.
      assert.deepEqual(leasedKeys, ['MY_KEY']);
      // Another tenant still learns nothing about t1's value from whether its text is redacted.
      const other = second.kernel.createContext({ tenantId: 't2' });
      const otherFiltered = await second.kernel.runContextPipeline(POINT_CONTEXT_BUILD, other, {}, [
        { id: 'i2', source: 'tool:x', tenantId: 't2', kind: 'tool_output', content: `guess=${SECRET}` },
      ]);
      assert.equal(otherFiltered[0]?.content, `guess=${SECRET}`);
    } finally {
      await second.stop();
    }
  });

  it('contract review #15: releasing a dynamic lease revokes it at the vault, once and only for its tenant', async () => {
    let issued = 0;
    const revoked: string[] = [];
    const dynamicVault: DriverDefinition = {
      ...envVaultDriver,
      create: (driverEnv) =>
        ({
          lease: async (key: string, ttlSeconds: number) => ({
            leaseId: `l${++issued}`,
            key,
            value: `db-user-${issued}`,
            expiresAtMs: driverEnv.clock.nowMs() + ttlSeconds * 1000,
          }),
          revoke: async (leaseId: string) => {
            revoked.push(leaseId);
          },
          redact: (input: string) => input,
        }) satisfies VaultDriver,
    };
    const h = await bootKitInIsolation(secretsKit, {
      driverDefinitions: new Map<string, DriverDefinition>([...drivers(), ['vault', dynamicVault]]),
    });
    try {
      const secrets = h.kernel.requirePort<SecretsPort>(SECRETS_PORT);
      const t1 = h.kernel.createContext({ tenantId: 't1' });
      const t2 = h.kernel.createContext({ tenantId: 't2' });
      await secrets.registerRef(t1, { id: 'd1', target: 'db', vaultKey: 'DB_CREDS', ttlSeconds: 600, dynamic: true });
      await secrets.registerRef(t1, { id: 's1', target: 'api', vaultKey: 'API_KEY' });
      const dynamic = await secrets.leaseForTarget(t1, 'db');
      const fixed = await secrets.leaseForTarget(t1, 'api');

      await secrets.releaseLease!(t2, dynamic.leaseId);
      assert.deepEqual(revoked, [], "another tenant cannot end this tenant's lease");
      await secrets.releaseLease!(t1, fixed.leaseId);
      assert.deepEqual(revoked, [], 'a static secret is never revoked');
      await secrets.releaseLease!(t1, dynamic.leaseId);
      await secrets.releaseLease!(t1, dynamic.leaseId);
      assert.deepEqual(revoked, [dynamic.leaseId]);
      // Output written while it was live may still carry it: still redacted.
      assert.equal(secrets.containsSecret(t1, `user ${dynamic.secretValue}`), true);
    } finally {
      await h.stop();
    }
  });

  it('a dynamic lease taken on one process is revoked when another process releases it, once, and the store never holds its value', async () => {
    let issued = 0;
    const revoked: string[] = [];
    // One vault behind both processes, as an OpenBao server is.
    const dynamicVault: DriverDefinition = {
      ...envVaultDriver,
      create: (driverEnv) =>
        ({
          lease: async (key: string, ttlSeconds: number) => ({
            leaseId: `l${++issued}`,
            key,
            value: `db-user-${issued}`,
            expiresAtMs: driverEnv.clock.nowMs() + ttlSeconds * 1000,
          }),
          revoke: async (leaseId: string) => {
            revoked.push(leaseId);
          },
          redact: (input: string) => input,
        }) satisfies VaultDriver,
    };
    const procA = await bootKitInIsolation(secretsKit, {
      driverDefinitions: new Map<string, DriverDefinition>([...drivers(), ['vault', dynamicVault]]),
    });
    const sharedStore = procA.store;
    const procB = await bootKitInIsolation(secretsKit, {
      driverDefinitions: new Map<string, DriverDefinition>([
        ['store', { ...memoryStoreDriver, create: () => sharedStore }],
        ['bus', inprocBusDriver],
        ['vault', dynamicVault],
      ]),
    });
    try {
      const secretsA = procA.kernel.requirePort<SecretsPort>(SECRETS_PORT);
      const secretsB = procB.kernel.requirePort<SecretsPort>(SECRETS_PORT);
      const a1 = procA.kernel.createContext({ tenantId: 't1' });
      const b1 = procB.kernel.createContext({ tenantId: 't1' });
      const b2 = procB.kernel.createContext({ tenantId: 't2' });
      await secretsA.registerRef(a1, { id: 'd1', target: 'db', vaultKey: 'DB_CREDS', ttlSeconds: 600, dynamic: true });
      const lease = await secretsA.leaseForTarget(a1, 'db');

      // Only metadata is stored: lease id, ref id and expiry, never the credential itself.
      const stored = await sharedStore.query('t1', 'credential_leases', { index: 'by_ref', values: ['d1'] });
      assert.equal(stored.length, 1);
      assert.ok(!JSON.stringify(stored).includes(lease.secretValue), 'the store never holds a dynamic value');

      await secretsB.releaseLease!(b2, lease.leaseId);
      assert.deepEqual(revoked, [], "another tenant cannot end this tenant's lease, from any process");
      // Both processes release at once: the vault revokes it once.
      await Promise.all([secretsB.releaseLease!(b1, lease.leaseId), secretsA.releaseLease!(a1, lease.leaseId)]);
      await secretsB.releaseLease!(b1, lease.leaseId);
      assert.deepEqual(revoked, [lease.leaseId]);
      assert.equal((await sharedStore.query('t1', 'credential_leases', { index: 'by_ref', values: ['d1'] })).length, 0);

      // A lease nobody released (its process stopped) is dropped by the next lease of its ref once it
      // ended, and is not revoked: it ended on its own.
      const orphan = await secretsA.leaseForTarget(a1, 'db');
      procB.clock.advance(600_000);
      const next = await secretsB.leaseForTarget(b1, 'db');
      const open = await sharedStore.query('t1', 'credential_leases', { index: 'by_ref', values: ['d1'] });
      assert.deepEqual(open.map((d) => d.id), [next.leaseId]);
      await secretsA.releaseLease!(a1, orphan.leaseId);
      assert.deepEqual(revoked, [lease.leaseId]);
    } finally {
      await procB.stop();
      await procA.stop();
    }
  });

  it('a dynamic lease that cannot be recorded is revoked at once and the lease fails', async () => {
    const revoked: string[] = [];
    const dynamicVault: DriverDefinition = {
      ...envVaultDriver,
      create: (driverEnv) =>
        ({
          lease: async (key: string, ttlSeconds: number) => ({
            leaseId: 'l-unrecorded',
            key,
            value: 'db-user-unrecorded',
            expiresAtMs: driverEnv.clock.nowMs() + ttlSeconds * 1000,
          }),
          revoke: async (leaseId: string) => {
            revoked.push(leaseId);
          },
          redact: (input: string) => input,
        }) satisfies VaultDriver,
    };
    const h = await bootKitInIsolation(secretsKit, {
      driverDefinitions: new Map<string, DriverDefinition>([...drivers(), ['vault', dynamicVault]]),
    });
    try {
      const secrets = h.kernel.requirePort<SecretsPort>(SECRETS_PORT);
      const ctx = h.kernel.createContext({ tenantId: 't1' });
      await secrets.registerRef(ctx, { id: 'd1', target: 'db', vaultKey: 'DB_CREDS', dynamic: true });
      // The store refuses every write from here (as while it is being restored).
      await h.store.setRecoveryMode('restore');
      await assert.rejects(secrets.leaseForTarget(ctx, 'db'), { code: 'RESTORE_MODE_BLOCKED' });
      assert.deepEqual(revoked, ['l-unrecorded']);
    } finally {
      await h.store.setRecoveryMode('normal');
      await h.stop();
    }
  });

  it('lets go of a dynamic secret once its lease has ended', async () => {
    // A dynamic vault: every lease issues a new credential, and it keeps no list of its own.
    let issued = 0;
    const dynamicVault: DriverDefinition = {
      ...envVaultDriver,
      create: (driverEnv) =>
        ({
          lease: async (key: string, ttlSeconds: number) => ({
            leaseId: `l${++issued}`,
            key,
            value: `db-user-${issued}`,
            expiresAtMs: driverEnv.clock.nowMs() + ttlSeconds * 1000,
          }),
          redact: (input: string) => input,
        }) satisfies VaultDriver,
    };
    const h = await bootKitInIsolation(secretsKit, {
      driverDefinitions: new Map<string, DriverDefinition>([...drivers(), ['vault', dynamicVault]]),
    });
    try {
      const secrets = h.kernel.requirePort<SecretsPort>(SECRETS_PORT);
      const ctx = h.kernel.createContext({ tenantId: 't1' });
      await secrets.registerRef(ctx, { id: 'd1', target: 'db', vaultKey: 'DB_CREDS', ttlSeconds: 60, dynamic: true });
      const lease = await secrets.leaseForTarget(ctx, 'db');
      assert.equal(secrets.containsSecret(ctx, `user ${lease.secretValue}`), true);
      // Still known up to the end of its lease, let go after it.
      h.clock.advance(59_000);
      await h.kernel.runContextPipeline(POINT_CONTEXT_BUILD, ctx, {}, []);
      assert.equal(secrets.containsSecret(ctx, `user ${lease.secretValue}`), true);
      h.clock.advance(1_000);
      await h.kernel.runContextPipeline(POINT_CONTEXT_BUILD, ctx, {}, []);
      assert.equal(secrets.containsSecret(ctx, `user ${lease.secretValue}`), false);
      assert.equal(issued, 1, 'warming up never leased the dynamic secret');
    } finally {
      await h.stop();
    }
  });

  it('redacts leased secrets in context.build filter and blocks them in output.release guard', async () => {
    const SECRET = 'sk-leak-check-123';
    const h = await bootKitInIsolation(secretsKit, {
      driverDefinitions: drivers(),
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
      driverDefinitions: drivers(),
      runtimeOverrides: { vault: { env: { A_KEY: A_SECRET, MODEL_KEY: PLATFORM } } },
    });
    const secrets = h.kernel.requirePort<SecretsPort>(SECRETS_PORT);
    const ctxA = h.kernel.createContext({ tenantId: 'tenant-a' });
    const ctxB = h.kernel.createContext({ tenantId: 'tenant-b' });
    await secrets.registerRef(ctxA, { id: 'a', target: 'svc-a', vaultKey: 'A_KEY' });
    await secrets.leaseForTarget(ctxA, 'svc-a');
    // A platform secret leased straight from the vault (as the loader does for a driver's key).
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
      driverDefinitions: drivers(),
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
      driverDefinitions: drivers(),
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

  it('warms secret-leak-guard on a cold process before context.build and refreshes across peers after warmCacheTtlMs', async () => {
    const INITIAL_KEY = 'sk-cold-start-v1';
    const ROTATED_KEY = 'sk-cold-start-v2';
    const PEER_KEY = 'sk-peer-registered-v1';
    const vaultValues: Record<string, string> = { PRIMARY_KEY: INITIAL_KEY, PEER_KEY };
    const dynamicEnvVault: DriverDefinition = {
      ...envVaultDriver,
      create: (driverEnv) =>
        ({
          lease: async (key: string, ttlSeconds: number) => {
            const val = vaultValues[key];
            if (val === undefined) {
              throw Object.assign(new Error(`Missing key ${key}`), { code: 'VAULT_KEY_NOT_FOUND' });
            }
            return {
              leaseId: `l-${key}`,
              key,
              value: val,
              expiresAtMs: driverEnv.clock.nowMs() + ttlSeconds * 1000,
            };
          },
          redact: (input: string) => input,
        }) satisfies VaultDriver,
    };

    const procA = await bootKitInIsolation(secretsKit, {
      driverDefinitions: new Map<string, DriverDefinition>([...drivers(), ['vault', dynamicEnvVault]]),
    });
    const sharedStore = procA.store;
    const secretsA = procA.kernel.requirePort<SecretsPort>(SECRETS_PORT);
    const ctxA = procA.kernel.createContext({ tenantId: 't1' });
    await secretsA.registerRef(ctxA, { id: 'r1', target: 'primary', vaultKey: 'PRIMARY_KEY' });

    // Process B boots cold on the shared store and immediately checks output.release without
    // ever running context.build or leaseForTarget.
    const procB = await bootKitInIsolation(secretsKit, {
      driverDefinitions: new Map<string, DriverDefinition>([
        ['store', { ...memoryStoreDriver, create: () => sharedStore }],
        ['bus', inprocBusDriver],
        ['vault', dynamicEnvVault],
      ]),
      kitConfig: { warmCacheTtlMs: 5_000 },
    });
    try {
      const ctxB = procB.kernel.createContext({ tenantId: 't1' });
      const secretsB = procB.kernel.requirePort<SecretsPort>(SECRETS_PORT);

      // Direct output.release on a cold process with static refs MUST fail closed (never leak).
      const coldUnwarmed = await procB.kernel.runGuards(POINT_OUTPUT_RELEASE, ctxB, {
        text: `leaked ${INITIAL_KEY}`,
      });
      assert.equal(coldUnwarmed.decision, 'deny');
      assert.equal(coldUnwarmed.code, 'SECRETS_NOT_WARMED');

      // Warming via warmTenant (as tasks.completeTask does) loads static refs cleanly.
      await secretsB.warmTenant!(ctxB);
      const coldBlocked = await procB.kernel.runGuards(POINT_OUTPUT_RELEASE, ctxB, {
        text: `leaked ${INITIAL_KEY}`,
      });
      assert.equal(coldBlocked.decision, 'deny');
      assert.equal(coldBlocked.code, 'SECRET_LEAK_BLOCKED');
      const cleanAfterWarm = await procB.kernel.runGuards(POINT_OUTPUT_RELEASE, ctxB, {
        text: 'completely clean output',
      });
      assert.equal(cleanAfterWarm.decision, 'allow');

      // Peer Process A registers a new ref and rotates PRIMARY_KEY in vault.
      await secretsA.registerRef(ctxA, { id: 'r2', target: 'peer', vaultKey: 'PEER_KEY' });
      vaultValues.PRIMARY_KEY = ROTATED_KEY;

      // Once warmCacheTtlMs elapses, unwarmed output.release fails closed until refreshed, and
      // refreshing picks up the peer ref, the rotated value, and keeps blocking the old value.
      procB.clock.advance(5_000);
      const staleDenied = await procB.kernel.runGuards(POINT_OUTPUT_RELEASE, ctxB, {
        text: 'clean text while cache stale',
      });
      assert.equal(staleDenied.code, 'SECRETS_NOT_WARMED');

      await secretsB.warmTenant!(ctxB);
      const peerBlocked = await procB.kernel.runGuards(POINT_OUTPUT_RELEASE, ctxB, {
        text: `peer=${PEER_KEY}`,
      });
      assert.equal(peerBlocked.code, 'SECRET_LEAK_BLOCKED');
      const rotatedBlocked = await procB.kernel.runGuards(POINT_OUTPUT_RELEASE, ctxB, {
        text: `rotated=${ROTATED_KEY}`,
      });
      assert.equal(rotatedBlocked.code, 'SECRET_LEAK_BLOCKED');
      const oldStillBlocked = await procB.kernel.runGuards(POINT_OUTPUT_RELEASE, ctxB, {
        text: `old=${INITIAL_KEY}`,
      });
      assert.equal(oldStillBlocked.code, 'SECRET_LEAK_BLOCKED');
    } finally {
      await procB.stop();
      await procA.stop();
    }
  });

  it('a ref registered on another process is warmed and blocked here at once, not when warmCacheTtlMs ends', async () => {
    const FIRST = 'sk-first-ref-value-1';
    const PEER = 'sk-peer-ref-value-2';
    const env = { vault: { env: { FIRST_KEY: FIRST, PEER_KEY: PEER } } };
    const procA = await bootKitInIsolation(secretsKit, { driverDefinitions: drivers(), runtimeOverrides: env });
    const sharedStore = procA.store;
    const procB = await bootKitInIsolation(secretsKit, {
      driverDefinitions: new Map<string, DriverDefinition>([
        ['store', { ...memoryStoreDriver, create: () => sharedStore }],
        ['bus', inprocBusDriver],
        ['vault', envVaultDriver],
      ]),
      runtimeOverrides: env,
      // A long cache: only the refs epoch can tell process B that its warm-up is out of date.
      kitConfig: { warmCacheTtlMs: 3_600_000 },
    });
    try {
      const secretsA = procA.kernel.requirePort<SecretsPort>(SECRETS_PORT);
      const secretsB = procB.kernel.requirePort<SecretsPort>(SECRETS_PORT);
      const ctxA = procA.kernel.createContext({ tenantId: 't1' });
      const ctxB = procB.kernel.createContext({ tenantId: 't1' });
      await secretsA.registerRef(ctxA, { id: 'first', target: 'first', vaultKey: 'FIRST_KEY' });
      await secretsB.warmTenant!(ctxB);
      assert.equal((await procB.kernel.runGuards(POINT_OUTPUT_RELEASE, ctxB, { text: 'clean' })).decision, 'allow');

      // Process A registers another static ref; no time passes on process B.
      await secretsA.registerRef(ctxA, { id: 'peer', target: 'peer', vaultKey: 'PEER_KEY' });
      const stale = await procB.kernel.runGuards(POINT_OUTPUT_RELEASE, ctxB, { text: `peer=${PEER}` });
      assert.equal(stale.decision, 'deny');
      assert.equal(stale.code, 'SECRETS_NOT_WARMED', 'a release on a process that missed the new ref fails closed');

      // The next warm-up (as tasks runs before release) catches up instead of serving its cache.
      await secretsB.warmTenant!(ctxB);
      assert.equal((await procB.kernel.runGuards(POINT_OUTPUT_RELEASE, ctxB, { text: `peer=${PEER}` })).code, 'SECRET_LEAK_BLOCKED');
      assert.equal((await procB.kernel.runGuards(POINT_OUTPUT_RELEASE, ctxB, { text: 'clean' })).decision, 'allow');
      const filtered = await procB.kernel.runContextPipeline(POINT_CONTEXT_BUILD, ctxB, {}, [
        { id: 'i1', source: 'tool:x', tenantId: 't1', kind: 'tool_output', content: `token=${PEER}` },
      ]);
      assert.equal(filtered[0]?.content, 'token=[REDACTED]');

      // Another tenant's refs never make t1's cache stale.
      const otherA = procA.kernel.createContext({ tenantId: 't2' });
      await secretsA.registerRef(otherA, { id: 'other', target: 'other', vaultKey: 'FIRST_KEY' });
      assert.equal((await procB.kernel.runGuards(POINT_OUTPUT_RELEASE, ctxB, { text: 'clean' })).decision, 'allow');
    } finally {
      await procB.stop();
      await procA.stop();
    }
  });

  it('registering a ref already stored as declared writes nothing, so it never makes another process refuse a release', async () => {
    const FIRST = 'sk-first-ref-value-1';
    const env = { vault: { env: { FIRST_KEY: FIRST, OTHER_KEY: 'sk-other-ref-value-3' } } };
    const procA = await bootKitInIsolation(secretsKit, { driverDefinitions: drivers(), runtimeOverrides: env });
    const sharedStore = procA.store;
    const procB = await bootKitInIsolation(secretsKit, {
      driverDefinitions: new Map<string, DriverDefinition>([
        ['store', { ...memoryStoreDriver, create: () => sharedStore }],
        ['bus', inprocBusDriver],
        ['vault', envVaultDriver],
      ]),
      runtimeOverrides: env,
      kitConfig: { warmCacheTtlMs: 3_600_000 },
    });
    try {
      const secretsA = procA.kernel.requirePort<SecretsPort>(SECRETS_PORT);
      const secretsB = procB.kernel.requirePort<SecretsPort>(SECRETS_PORT);
      const ctxA = procA.kernel.createContext({ tenantId: 't1' });
      const ctxB = procB.kernel.createContext({ tenantId: 't1' });
      const ref = { id: 'first', target: 'first', vaultKey: 'FIRST_KEY', ttlSeconds: 60 };
      await secretsA.registerRef(ctxA, ref);
      await secretsB.warmTenant!(ctxB);

      // A command line that applies the seeds on every start registers the same ref again and
      // again (one rehearsal moved the epoch 337 times). Process B, warmed before, keeps releasing.
      for (let i = 0; i < 20; i++) await secretsA.registerRef(ctxA, { ...ref });
      assert.equal((await procB.kernel.runGuards(POINT_OUTPUT_RELEASE, ctxB, { text: 'clean' })).decision, 'allow');
      assert.equal((await procB.kernel.runGuards(POINT_OUTPUT_RELEASE, ctxB, { text: `x=${FIRST}` })).code, 'SECRET_LEAK_BLOCKED');

      // A real change still moves the epoch: another vault key, ttl, or `dynamic` each count.
      for (const changed of [
        { ...ref, vaultKey: 'OTHER_KEY' },
        { ...ref, vaultKey: 'OTHER_KEY', ttlSeconds: 120 },
        { ...ref, vaultKey: 'OTHER_KEY', ttlSeconds: 120, dynamic: false },
      ]) {
        await secretsA.registerRef(ctxA, changed);
        const stale = await procB.kernel.runGuards(POINT_OUTPUT_RELEASE, ctxB, { text: 'clean' });
        assert.equal(stale.code, 'SECRETS_NOT_WARMED', JSON.stringify(changed));
        await secretsB.warmTenant!(ctxB);
        assert.equal((await procB.kernel.runGuards(POINT_OUTPUT_RELEASE, ctxB, { text: 'clean' })).decision, 'allow');
      }

      // A second ref left under another id for the same target is still replaced, even when the
      // declared one is unchanged: a lease never picks between two by index order.
      const declared = { ...ref, vaultKey: 'OTHER_KEY', ttlSeconds: 120, dynamic: false };
      await procA.store.commit({
        tenantId: 't1',
        writes: [{ kind: 'put', collection: 'credential_refs', id: 'stray', data: { ...declared, id: 'stray', tenantId: 't1' } }],
      });
      await secretsA.registerRef(ctxA, declared);
      assert.equal(await procA.store.get('t1', 'credential_refs', 'stray'), undefined, 'the stray ref for the target is gone');
      assert.notEqual(await procA.store.get('t1', 'credential_refs', 'first'), undefined);
    } finally {
      await procB.stop();
      await procA.stop();
    }
  });

  it('redacts and blocks unleased high-confidence secret patterns and custom redactPatterns', async () => {
    // The fake key, provider key and token are assembled at runtime so the source never holds a literal
    // that repository secret scanners (GitHub push protection, gitleaks) report as a leaked credential.
    const pemLabel = ['PRIVATE', 'KEY'].join(' ');
    const pemKey = `-----BEGIN ${pemLabel}-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw\n-----END ${pemLabel}-----`;
    const awsKey = 'AKIAIOSFODNN7EXAMPLE'; // AWS's documented example key; scanners allow it
    const providerKey = ['sk', 'proj', 'abcdefghijklmnopqrstuvwxyz123456'].join('-');
    const patToken = ['ghp', '1234567890abcdefghijklmnopqrstuvwxyz'].join('_');
    const customToken = 'ACME_SEC_99887766';

    const h = await bootKitInIsolation(secretsKit, {
      driverDefinitions: drivers(),
      kitConfig: { redactPatterns: ['\\bACME_SEC_[0-9]{8}\\b'] },
    });
    try {
      const secrets = h.kernel.requirePort<SecretsPort>(SECRETS_PORT);
      const ctx = h.kernel.createContext({ tenantId: 't1' });

      assert.equal(secrets.redactText(ctx, `key=${pemKey}`), 'key=[REDACTED]');
      assert.equal(secrets.redactText(ctx, `aws=${awsKey} api=${providerKey} pat=${patToken}`), 'aws=[REDACTED] api=[REDACTED] pat=[REDACTED]');
      assert.equal(secrets.redactText(ctx, `custom=${customToken}`), 'custom=[REDACTED]');
      assert.equal(secrets.containsSecret(ctx, providerKey), true);
      assert.equal(secrets.containsSecret(ctx, customToken), true);

      const filtered = await h.kernel.runContextPipeline(POINT_CONTEXT_BUILD, ctx, {}, [
        { id: 'p1', source: 'tool:x', tenantId: 't1', kind: 'tool_output', content: `leaked ${awsKey} and ${customToken}` },
      ]);
      assert.equal(filtered[0]?.content, 'leaked [REDACTED] and [REDACTED]');

      const blocked = await h.kernel.runGuards(POINT_OUTPUT_RELEASE, ctx, { text: `token: ${providerKey}` });
      assert.equal(blocked.decision, 'deny');
      assert.equal(blocked.code, 'SECRET_LEAK_BLOCKED');

      const clean = await h.kernel.runGuards(POINT_OUTPUT_RELEASE, ctx, { text: 'ordinary response text' });
      assert.equal(clean.decision, 'allow');
    } finally {
      await h.stop();
    }

    // Opting out via redactBuiltInPatterns: false leaves unleased patterns untouched.
    const hOff = await bootKitInIsolation(secretsKit, {
      driverDefinitions: drivers(),
      kitConfig: { redactBuiltInPatterns: false },
    });
    try {
      const secrets = hOff.kernel.requirePort<SecretsPort>(SECRETS_PORT);
      const ctx = hOff.kernel.createContext({ tenantId: 't1' });
      assert.equal(secrets.redactText(ctx, `aws=${awsKey}`), `aws=${awsKey}`);
      assert.equal(secrets.containsSecret(ctx, awsKey), false);
    } finally {
      await hOff.stop();
    }
  });
});
