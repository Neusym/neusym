import assert from 'node:assert/strict';
import type { PortContract, RuntimeContext } from '@neusym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const SECRETS_PORT = 'secrets@1' as const;

export const SECRETS_CONTRACT: PortContract = {
  port: SECRETS_PORT,
  kind: 'kit',
  capabilities: contractJson.capabilities,
  /** Registering a credential ref is the host's: no kit names which vault key a target leases. */
  hostMembers: contractJson.hostMembers,
  description: contractJson.description,
};

export interface CredentialRef {
  id: string;
  target: string;
  vaultKey: string;
  ttlSeconds?: number;
  /**
   * A dynamic secret: every lease issues a new credential (OpenBao database or cloud drivers).
   * It is leased only for the call that needs it, never again just to learn its value after a restart.
   */
  dynamic?: boolean;
}

export interface LeasedCredential {
  readonly leaseId: string;
  readonly refId: string;
  readonly target: string;
  readonly secretValue: string;
  readonly expiresAtMs: number;
}

export interface SecretsPort {
  /**
   * Registers (or replaces) the credential ref for `ref.target`, so a lease for that target leases
   * `ref.vaultKey`. A ref already stored exactly as given, alone on its target, is left as it is
   * (nothing written), so registering on every start costs no cache refresh elsewhere. Host only (`hostMembers`): a kit that could register refs could point a target
   * it may lease at any vault key the allow-list admits.
   */
  registerRef(ctx: RuntimeContext, ref: CredentialRef): Promise<void>;
  /**
   * Leases the credential registered for `target`. A dynamic one is a fresh credential that lives
   * until `expiresAtMs` unless released: a caller that leases for one call releases it when the call
   * settles (`releaseLease`).
   */
  leaseForTarget(ctx: RuntimeContext, target: string): Promise<LeasedCredential>;
  /**
   * Ends a lease the caller is done with (contract review #15): a dynamic credential is revoked at
   * the vault now (when the vault can revoke) instead of living until its lease runs out; a static
   * secret's lease needs nothing. An unknown id, an already released one, or another tenant's lease
   * is ignored. The value stays redacted until its lease would have ended, since output written while
   * it was live may still carry it. Optional for providers built before it; callers check for it.
   */
  releaseLease?(ctx: RuntimeContext, leaseId: string): Promise<void>;
  /**
   * Warms (or refreshes after `warmCacheTtlMs`) the process's static-secret redaction and
   * leak-guard cache for `ctx.tenantId`. Callers running `output.release` (such as `tasks@1`)
   * invoke this outside guard Phase 1 so `secret-leak-guard` stays read-only yet never fails open.
   */
  warmTenant?(ctx: RuntimeContext): Promise<void>;
  /** Scrubs every leased secret value the context may see from a string. */
  redactText(ctx: RuntimeContext, text: string): string;
  /** Scrubs leased secret values from every string in a value (nested values and object keys). */
  redactValue<T>(ctx: RuntimeContext, value: T): T;
  containsSecret(ctx: RuntimeContext, text: string): boolean;
  /**
   * Length in UTF-16 code units of the longest active secret value known for `ctx.tenantId` (0 when
   * none are loaded). Optional for providers built before it; callers check for it.
   */
  maxSecretLength?(ctx: RuntimeContext): number;
}

export interface SecretsContractFixture {
  secrets: SecretsPort;
  ctx: RuntimeContext;
  /** A context of another tenant, served by the same vault. */
  otherTenantCtx: RuntimeContext;
  vaultKey: string;
  expectedSecret: string;
  cleanup?: () => Promise<void> | void;
}

export type SecretsContractFixtureBuilder = () => Promise<SecretsContractFixture> | SecretsContractFixture;

export interface SecretsContractCase {
  name: string;
  run(): Promise<void>;
}

export function buildSecretsContractCases(
  createFixture: SecretsContractFixtureBuilder
): readonly SecretsContractCase[] {
  const withFixture = async (body: (f: SecretsContractFixture) => Promise<void>): Promise<void> => {
    const fixture = await createFixture();
    try {
      await body(fixture);
    } finally {
      await fixture.cleanup?.();
    }
  };

  return [
    {
      name: 'registers credential refs, leases secrets for targets, and scrubs leased values',
      run: () =>
        withFixture(async ({ secrets, ctx, vaultKey, expectedSecret }) => {
          await assert.rejects(() => secrets.leaseForTarget(ctx, 'missing-target'));

          await secrets.registerRef(ctx, { id: 'ref-1', target: 'api-a', vaultKey });
          const lease = await secrets.leaseForTarget(ctx, 'api-a');
          assert.equal(lease.secretValue, expectedSecret);
          assert.equal(lease.target, 'api-a');

          assert.equal(secrets.containsSecret(ctx, `token=${expectedSecret}`), true);
          assert.equal(secrets.containsSecret(ctx, 'clean text'), false);

          const redacted = secrets.redactText(ctx, `Bearer ${expectedSecret}`);
          assert.ok(!redacted.includes(expectedSecret));
          assert.ok(redacted.includes('[REDACTED]'));

          const scrubbed = secrets.redactValue(ctx, { nested: [expectedSecret, 'ok'] });
          assert.equal(scrubbed.nested[0], '[REDACTED]');
          assert.equal(scrubbed.nested[1], 'ok');

          // contract review #15: releasing a lease never forgets a value output may still carry,
          // and an unknown id is ignored.
          if (secrets.releaseLease !== undefined) {
            await secrets.releaseLease(ctx, lease.leaseId);
            await secrets.releaseLease(ctx, lease.leaseId);
            await secrets.releaseLease(ctx, 'no-such-lease');
            assert.equal(secrets.containsSecret(ctx, `token=${expectedSecret}`), true);
            assert.equal((await secrets.leaseForTarget(ctx, 'api-a')).secretValue, expectedSecret);
          }
        }),
    },
    {
      name: 'contract review #15: another tenant neither leases nor detects this tenant\'s secrets',
      run: () =>
        withFixture(async ({ secrets, ctx, otherTenantCtx, vaultKey, expectedSecret }) => {
          await secrets.registerRef(ctx, { id: 'ref-t1', target: 'api-t1', vaultKey });
          const lease = await secrets.leaseForTarget(ctx, 'api-t1');
          assert.equal(lease.secretValue, expectedSecret);
          await assert.rejects(() => secrets.leaseForTarget(otherTenantCtx, 'api-t1'));
          assert.equal(secrets.containsSecret(otherTenantCtx, `token=${expectedSecret}`), false);
          assert.ok(secrets.redactText(otherTenantCtx, expectedSecret).includes(expectedSecret));
        }),
    },
  ];
}
