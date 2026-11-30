import assert from 'node:assert/strict';
import type { ExtensionPointContract, PortContract, RuntimeContext } from '@neusym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const SUPPLY_CHAIN_PORT = 'supply-chain@1' as const;
export const POINT_PACKAGE_INSTALL = 'package.install' as const;

export const SUPPLY_CHAIN_CONTRACT: PortContract = {
  port: SUPPLY_CHAIN_PORT,
  kind: 'kit',
  capabilities: contractJson.capabilities,
  description: contractJson.description,
};

export const SUPPLY_CHAIN_POINTS: readonly ExtensionPointContract[] =
  contractJson.points as readonly ExtensionPointContract[];

export interface PackageInstallInput {
  readonly packageName: string;
  readonly version?: string;
  readonly digest?: string;
  readonly registry?: string;
  readonly keyId?: string;
  readonly signature?: string;
}

export type PackageVettingStatus = 'vetted' | 'revoked' | 'blocked';

export const CODE_PACKAGE_SIGNATURE_REQUIRED = 'SIGNATURE_REQUIRED' as const;
export const CODE_PACKAGE_SIGNATURE_INVALID = 'SIGNATURE_INVALID' as const;
export const CODE_PACKAGE_KEY_UNTRUSTED = 'PACKAGE_UNTRUSTED' as const;

/**
 * `registerVetting` for a package version whose vetting was revoked or blocked: refused. A revoked
 * or blocked version stays so (contract review #8), as a revoked scope id does; a fixed package
 * ships as a new version and is vetted as such.
 */
export const CODE_PACKAGE_VETTING_FINAL = 'PACKAGE_VETTING_FINAL' as const;
/**
 * `registerVetting` naming another digest for a version already vetted: refused. A published
 * version has one content; another digest under the same version is a re-publish or a tampered copy.
 */
export const CODE_PACKAGE_DIGEST_CHANGED = 'PACKAGE_DIGEST_CHANGED' as const;

export interface PackageVettingRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly packageName: string;
  readonly version: string;
  readonly digest: string;
  readonly registry?: string;
  readonly keyId?: string;
  readonly signature?: string;
  readonly status: PackageVettingStatus;
  readonly vettedBy?: string;
  readonly vettedAt: string;
  readonly revokedAt?: string;
  readonly reason?: string;
}

export interface RegisterVettingInput {
  readonly packageName: string;
  readonly version: string;
  readonly digest: string;
  readonly registry?: string;
  readonly keyId?: string;
  readonly signature?: string;
  readonly status?: PackageVettingStatus;
  readonly reason?: string;
}

export interface PackageInstallDecision {
  readonly allowed: boolean;
  readonly code: string;
  readonly reason: string;
  readonly decidedBy?: string;
}

export interface SupplyChainPort {
  /**
   * Records a vetting decision for one package version. It may vet a new version, block one, or
   * repeat a vetting with the same digest; it never reopens a revoked or blocked version
   * (`CODE_PACKAGE_VETTING_FINAL`) and never changes a vetted version's digest
   * (`CODE_PACKAGE_DIGEST_CHANGED`).
   */
  registerVetting(ctx: RuntimeContext, input: RegisterVettingInput): Promise<PackageVettingRecord>;
  revokeVetting(
    ctx: RuntimeContext,
    packageName: string,
    version: string,
    reason?: string
  ): Promise<PackageVettingRecord | undefined>;
  getVetting(ctx: RuntimeContext, packageName: string, version: string): Promise<PackageVettingRecord | undefined>;
  listVettings(
    ctx: RuntimeContext,
    filter?: { readonly packageName?: string; readonly status?: PackageVettingStatus }
  ): Promise<readonly PackageVettingRecord[]>;
  checkInstall(ctx: RuntimeContext, input: PackageInstallInput): Promise<PackageInstallDecision>;
}

/**
 * Builds a loader-compatible package verifier backed by `supply-chain@1.checkInstall`, forwarding
 * the host-asserted `registry` (never read from the package itself) under the context from `contextFor`.
 */
export function supplyChainInstallCheck(
  supplyChain: SupplyChainPort,
  contextFor: () => RuntimeContext,
  registry?: string
): (pkg: { packageName: string; version: string; digest: string }) => Promise<{
  allowed: boolean;
  code?: string;
  reason?: string;
}> {
  return async (pkg) => {
    const decision = await supplyChain.checkInstall(contextFor(), {
      packageName: pkg.packageName,
      version: pkg.version,
      digest: pkg.digest,
      ...(registry !== undefined ? { registry } : {}),
    });
    return {
      allowed: decision.allowed,
      code: decision.code,
      reason: decision.reason,
    };
  };
}

export interface SupplyChainContractFixture {
  supplyChain: SupplyChainPort;
  ctx: RuntimeContext;
  /** Context belonging to a second distinct tenant, used to verify per-tenant vetting isolation. */
  otherTenantCtx: RuntimeContext;
  cleanup?: () => Promise<void> | void;
}

export type SupplyChainContractFixtureBuilder = () =>
  | Promise<SupplyChainContractFixture>
  | SupplyChainContractFixture;

export interface SupplyChainContractCase {
  name: string;
  run(): Promise<void>;
}

export function buildSupplyChainContractCases(
  createFixture: SupplyChainContractFixtureBuilder
): readonly SupplyChainContractCase[] {
  const withFixture = async (body: (f: SupplyChainContractFixture) => Promise<void>): Promise<void> => {
    const fixture = await createFixture();
    try {
      await body(fixture);
    } finally {
      await fixture.cleanup?.();
    }
  };

  return [
    {
      name: 'allows vetted digest-pinned installs and rejects missing hash, unvetted, mismatched, or revoked packages',
      run: () =>
        withFixture(async ({ supplyChain, ctx }) => {
          const validDigest = 'sha256:' + 'a'.repeat(64);
          const otherDigest = 'sha256:' + 'b'.repeat(64);

          await supplyChain.registerVetting(ctx, {
            packageName: '@acme/safe-pack',
            version: '1.0.0',
            digest: validDigest,
          });

          const ok = await supplyChain.checkInstall(ctx, {
            packageName: '@acme/safe-pack',
            version: '1.0.0',
            digest: validDigest,
          });
          assert.equal(ok.allowed, true);

          const noHash = await supplyChain.checkInstall(ctx, {
            packageName: '@acme/safe-pack',
            version: '1.0.0',
          });
          assert.equal(noHash.allowed, false);
          assert.equal(noHash.code, 'INTEGRITY_HASH_REQUIRED');

          const badDigest = await supplyChain.checkInstall(ctx, {
            packageName: '@acme/safe-pack',
            version: '1.0.0',
            digest: otherDigest,
          });
          assert.equal(badDigest.allowed, false);
          assert.equal(badDigest.code, 'DIGEST_MISMATCH');

          const unvetted = await supplyChain.checkInstall(ctx, {
            packageName: '@acme/unknown-pack',
            version: '1.0.0',
            digest: validDigest,
          });
          assert.equal(unvetted.allowed, false);
          assert.equal(unvetted.code, 'PACKAGE_NOT_VETTED');

          await supplyChain.revokeVetting(ctx, '@acme/safe-pack', '1.0.0', 'advisory');
          const revoked = await supplyChain.checkInstall(ctx, {
            packageName: '@acme/safe-pack',
            version: '1.0.0',
            digest: validDigest,
          });
          assert.equal(revoked.allowed, false);
          assert.equal(revoked.code, 'PACKAGE_REVOKED');
        }),
    },
    {
      name: 'contract review #8: a revoked or blocked version stays so, and a vetted version keeps its digest',
      run: () =>
        withFixture(async ({ supplyChain, ctx }) => {
          const digestA = 'sha256:' + 'a'.repeat(64);
          const digestB = 'sha256:' + 'b'.repeat(64);
          const refusedWith = (code: string) => (err: unknown) => (err as { code?: unknown }).code === code;

          await supplyChain.registerVetting(ctx, { packageName: '@acme/pack', version: '1.0.0', digest: digestA });
          // Repeating the same vetting is fine; another digest for the same version is not.
          await supplyChain.registerVetting(ctx, { packageName: '@acme/pack', version: '1.0.0', digest: digestA });
          await assert.rejects(
            supplyChain.registerVetting(ctx, { packageName: '@acme/pack', version: '1.0.0', digest: digestB }),
            refusedWith(CODE_PACKAGE_DIGEST_CHANGED)
          );

          await supplyChain.revokeVetting(ctx, '@acme/pack', '1.0.0', 'advisory');
          await assert.rejects(
            supplyChain.registerVetting(ctx, { packageName: '@acme/pack', version: '1.0.0', digest: digestB }),
            refusedWith(CODE_PACKAGE_VETTING_FINAL)
          );
          await assert.rejects(
            supplyChain.registerVetting(ctx, { packageName: '@acme/pack', version: '1.0.0', digest: digestA }),
            refusedWith(CODE_PACKAGE_VETTING_FINAL)
          );
          assert.equal((await supplyChain.getVetting(ctx, '@acme/pack', '1.0.0'))?.status, 'revoked');
          const stillRevoked = await supplyChain.checkInstall(ctx, { packageName: '@acme/pack', version: '1.0.0', digest: digestA });
          assert.equal(stillRevoked.code, 'PACKAGE_REVOKED');

          // Blocking is final too; a fixed version is vetted as a new version.
          await supplyChain.registerVetting(ctx, { packageName: '@acme/bad', version: '2.0.0', digest: digestA, status: 'blocked' });
          await assert.rejects(
            supplyChain.registerVetting(ctx, { packageName: '@acme/bad', version: '2.0.0', digest: digestA }),
            refusedWith(CODE_PACKAGE_VETTING_FINAL)
          );
          await supplyChain.registerVetting(ctx, { packageName: '@acme/bad', version: '2.0.1', digest: digestB });
          assert.equal(
            (await supplyChain.checkInstall(ctx, { packageName: '@acme/bad', version: '2.0.1', digest: digestB })).allowed,
            true
          );
        }),
    },
    {
      name: 'isolates package vettings and revocations strictly per tenant',
      run: () =>
        withFixture(async ({ supplyChain, ctx, otherTenantCtx }) => {
          assert.notEqual(ctx.tenantId, otherTenantCtx.tenantId, 'fixture must provide two distinct tenants');
          const digest = 'sha256:' + 'e'.repeat(64);

          await supplyChain.registerVetting(ctx, {
            packageName: '@acme/tenant-scoped',
            version: '1.0.0',
            digest,
          });

          // Tenant B cannot see, list, install, or revoke Tenant A's vetting.
          assert.equal(await supplyChain.getVetting(otherTenantCtx, '@acme/tenant-scoped', '1.0.0'), undefined);
          assert.deepEqual(await supplyChain.listVettings(otherTenantCtx), []);
          const otherCheck = await supplyChain.checkInstall(otherTenantCtx, {
            packageName: '@acme/tenant-scoped',
            version: '1.0.0',
            digest,
          });
          assert.equal(otherCheck.allowed, false);
          assert.equal(otherCheck.code, 'PACKAGE_NOT_VETTED');
          assert.equal(
            await supplyChain.revokeVetting(otherTenantCtx, '@acme/tenant-scoped', '1.0.0', 'cross-tenant attempt'),
            undefined
          );

          // Tenant A's vetting remains intact and allowed.
          assert.equal(
            (await supplyChain.checkInstall(ctx, { packageName: '@acme/tenant-scoped', version: '1.0.0', digest })).allowed,
            true
          );
        }),
    },
  ];
}
