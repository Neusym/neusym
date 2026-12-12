import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SECRETS_PORT, type SecretsPort } from '@neusym/contract-secrets';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import memoryStoreDriver from '@neusym/driver-store-memory';
import envVaultDriver from '@neusym/driver-vault-env';
import secretsKit from '@neusym/kit-secrets';
import type { ResolvedDomainSeeds } from '@neusym/loader';
import { applyDomainSeeds, assertSeedPortsAvailable, hasDomainSeeds } from '@neusym/operator';
import type { DriverDefinition } from '@neusym/sdk';
import { createBaseplateHarness } from '@neusym/testkit';

// A pack's credential refs reach secrets@1 at boot: a lease for the target leases the declared vault
// key, the secrets kit's allow-list still decides which keys a ref may name, and a changed key takes
// effect at the next apply.

const NO_SEEDS: ResolvedDomainSeeds = {
  agentDefs: [],
  defectDefinitions: [],
  policyRules: [],
  versionedSkills: [],
  versionedRuleTables: [],
  versionedModelRoutes: [],
  versionedConstraintSets: [],
  reversibilityPolicies: [],
  budgetScopes: [],
  standingSeals: [],
  grants: [],
  actorScopes: [],
  credentialRefs: [],
  trialSuites: [],
};

const bootSecrets = (env: Record<string, string>, allowedVaultKeys?: readonly string[]) =>
  createBaseplateHarness({
    level: 'review',
    levelRules: [],
    kits: [secretsKit],
    driverDefinitions: new Map<string, DriverDefinition>([
      ['store', memoryStoreDriver],
      ['bus', inprocBusDriver],
      ['vault', envVaultDriver],
    ]),
    kitConfigs: allowedVaultKeys !== undefined ? { secrets: { allowedVaultKeys } } : {},
    runtimeOverrides: { vault: { env } },
  });

describe('Credential ref seeds', () => {
  it('registers declared refs through secrets@1, re-applies the declaration, and keeps the vault-key allow-list', async () => {
    const seeds = (vaultKey: string): ResolvedDomainSeeds => ({
      ...NO_SEEDS,
      credentialRefs: [{ id: 'ticketing-token', target: 'ticketing', vaultKey, ttlSeconds: 900 }],
    });
    assert.equal(hasDomainSeeds(seeds('TICKETING_TOKEN')), true);
    assert.throws(
      () => assertSeedPortsAvailable(new Set(['tasks@1']), seeds('TICKETING_TOKEN')),
      /domain\.seeds\.credentialRefs requires port "secrets@1"/
    );
    assert.doesNotThrow(() => assertSeedPortsAvailable(new Set([SECRETS_PORT]), seeds('TICKETING_TOKEN')));

    const h = await bootSecrets({ TICKETING_TOKEN: 'tok-one', TICKETING_TOKEN_2: 'tok-two', OTHER: 'x' }, ['TICKETING_*']);
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'ops' });
      const secrets = h.kernel.requirePort<SecretsPort>(SECRETS_PORT);
      await assert.rejects(() => secrets.leaseForTarget(ctx, 'ticketing'), /No credential_ref registered/);

      const applied = await applyDomainSeeds(h.kernel, ctx, seeds('TICKETING_TOKEN'));
      assert.equal(applied.credentialRefsRegistered, 1);
      const lease = await secrets.leaseForTarget(ctx, 'ticketing');
      assert.deepEqual([lease.refId, lease.secretValue], ['ticketing-token', 'tok-one']);
      assert.equal(lease.expiresAtMs - ctx.nowMs(), 900_000, 'the ref keeps its ttlSeconds');

      // Another tenant has no ref until its own seeds are applied.
      const other = h.kernel.createContext({ tenantId: 't2', actorId: 'ops' });
      await assert.rejects(() => secrets.leaseForTarget(other, 'ticketing'), /No credential_ref registered/);

      // Applying the same declaration again (a command line applies the seeds on every start)
      // writes nothing: the tenant's refs epoch stays put, so no other process has to warm up again.
      const epoch = async (): Promise<number | undefined> => (await h.store.get('t1', 'credential_refs_meta', 'refs'))?.version;
      const epochBefore = await epoch();
      for (let i = 0; i < 5; i++) await applyDomainSeeds(h.kernel, ctx, seeds('TICKETING_TOKEN'));
      assert.equal(await epoch(), epochBefore, 'an unchanged ref moves no refs epoch');

      // The declaration wins at the next apply: a changed vault key takes effect, under the same id.
      const again = await applyDomainSeeds(h.kernel, ctx, seeds('TICKETING_TOKEN_2'));
      assert.notEqual(await epoch(), epochBefore, 'a changed ref moves it');
      assert.equal(again.credentialRefsRegistered, 1);
      assert.equal((await secrets.leaseForTarget(ctx, 'ticketing')).secretValue, 'tok-two');

      // A seed cannot reach past the secrets kit's allowedVaultKeys.
      await assert.rejects(() => applyDomainSeeds(h.kernel, ctx, seeds('OTHER')), (e: { code?: string }) => e.code === 'VAULT_KEY_NOT_ALLOWED');
      assert.equal((await secrets.leaseForTarget(ctx, 'ticketing')).secretValue, 'tok-two', 'the refused seed changed nothing');
    } finally {
      await h.stop();
    }
  });
});
