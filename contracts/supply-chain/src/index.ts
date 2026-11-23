import assert from 'node:assert/strict';
import type { ExtensionPointContract, PortContract, RuntimeContext } from '@nsym/sdk';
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
}

export type PackageVettingStatus = 'vetted' | 'revoked' | 'blocked';

export interface PackageVettingRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly packageName: string;
  readonly version: string;
  readonly digest: string;
  readonly registry?: string;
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

export interface SupplyChainContractFixture {
  supplyChain: SupplyChainPort;
  ctx: RuntimeContext;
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
  ];
}
