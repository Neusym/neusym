import assert from 'node:assert/strict';
import type { PortContract } from '@neusym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const VAULT_PORT = 'vault@1' as const;

export const VAULT_CONTRACT: PortContract = {
  port: VAULT_PORT,
  kind: 'driver',
  capabilities: contractJson.capabilities,
  members: contractJson.members,
  readMembers: contractJson.readMembers,
  tenantBinding: contractJson.tenantBinding as PortContract['tenantBinding'],
  description: contractJson.description,
};

export interface SecretLease {
  readonly leaseId: string;
  readonly key: string;
  readonly value: string;
  readonly expiresAtMs: number;
}

export interface VaultDriver {
  lease(key: string, ttlSeconds: number): Promise<SecretLease>;
  /**
   * Extends a lease this driver issued by `ttlSeconds`, keeping its value: a dynamic credential stays
   * valid without being replaced. Refused with `VAULT_LEASE_NOT_RENEWABLE` for a lease that holds
   * nothing renewable (a static secret, an unknown or expired id); lease the key again instead.
   */
  renew?(leaseId: string, ttlSeconds: number): Promise<SecretLease>;
  revoke?(leaseId: string): Promise<void>;
  /** Redacts any known leased secret values from an arbitrary string. */
  redact(input: string): string;
  close?(): Promise<void>;
}

export interface VaultContractFixture {
  vault: VaultDriver;
  knownKey: string;
  expectedValue: string;
  missingKey: string;
  cleanup?: () => Promise<void> | void;
}

export type VaultContractFixtureBuilder = () => Promise<VaultContractFixture> | VaultContractFixture;

export interface VaultContractCase {
  name: string;
  run(): Promise<void>;
}

export function buildVaultContractCases(
  createFixture: VaultContractFixtureBuilder
): readonly VaultContractCase[] {
  const withFixture = async (body: (f: VaultContractFixture) => Promise<void>): Promise<void> => {
    const fixture = await createFixture();
    try {
      await body(fixture);
    } finally {
      await fixture.vault.close?.();
      await fixture.cleanup?.();
    }
  };

  return [
    {
      name: 'leases an existing secret with TTL and redacts leased values from text',
      run: () =>
        withFixture(async ({ vault, knownKey, expectedValue }) => {
          const lease = await vault.lease(knownKey, 60);
          assert.equal(lease.key, knownKey);
          assert.equal(lease.value, expectedValue);
          assert.ok(lease.leaseId.length > 0);

          const scrubbed = vault.redact(`Authorization: Bearer ${expectedValue} ok`);
          assert.ok(!scrubbed.includes(expectedValue));
          assert.ok(scrubbed.includes('[REDACTED]'));
        }),
    },
    {
      name: 'rejects requests for missing secret keys',
      run: () =>
        withFixture(async ({ vault, missingKey }) => {
          // The code is what callers match on (an optional `vault?:` secret tolerates only it).
          await assert.rejects(
            () => vault.lease(missingKey, 60),
            (err: unknown) => (err as { code?: unknown }).code === 'VAULT_KEY_NOT_FOUND'
          );
        }),
    },
  ];
}
