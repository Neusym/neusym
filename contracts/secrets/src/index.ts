import assert from 'node:assert/strict';
import type { PortContract, RuntimeContext } from '@nsym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const SECRETS_PORT = 'secrets@1' as const;

export const SECRETS_CONTRACT: PortContract = {
  port: SECRETS_PORT,
  kind: 'kit',
  capabilities: contractJson.capabilities,
  description: contractJson.description,
};

export interface CredentialRef {
  id: string;
  target: string;
  vaultKey: string;
  ttlSeconds?: number;
  /**
   * A dynamic secret: every lease issues a new credential (OpenBao database or cloud engines).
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
  registerRef(ctx: RuntimeContext, ref: CredentialRef): Promise<void>;
  leaseForTarget(ctx: RuntimeContext, target: string): Promise<LeasedCredential>;
  /** Scrubs every leased secret value the context may see from a string. */
  redactText(ctx: RuntimeContext, text: string): string;
  /** Scrubs leased secret values from every string in a value (nested values and object keys). */
  redactValue<T>(ctx: RuntimeContext, value: T): T;
  containsSecret(ctx: RuntimeContext, text: string): boolean;
}

export interface SecretsContractFixture {
  secrets: SecretsPort;
  ctx: RuntimeContext;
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
        }),
    },
  ];
}
