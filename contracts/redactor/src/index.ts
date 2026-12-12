import assert from 'node:assert/strict';
import type { PortContract, RuntimeContext } from '@neusym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const REDACTOR_PORT = 'redactor@1' as const;

/**
 * The `output.release` refusal of a provider whose cache of the tenant's secret values is out of
 * date on this process (never warmed, expired, or another process changed the tenant's refs since).
 * It says nothing about the output, only that it could not be checked yet: `tasks@1` warms up again
 * and runs the release guards again before it blocks the output.
 */
export const CODE_SECRETS_NOT_WARMED = 'SECRETS_NOT_WARMED' as const;

/**
 * The redaction half of `secrets@1`, on a port of its own: a kit that only scrubs or checks text
 * asks for this one and never gets the members that lease, release or register credentials. The
 * `secrets@1` provider (`secrets`) provides both ports over the same values.
 */
export const REDACTOR_CONTRACT: PortContract = {
  port: REDACTOR_PORT,
  kind: 'kit',
  capabilities: contractJson.capabilities,
  /** Everything but `warmTenant`, which reads the vault: a guard's Phase 1 may scrub and check, never warm. */
  readMembers: contractJson.readMembers,
  description: contractJson.description,
};

export interface RedactorPort {
  /**
   * Makes sure this process knows `ctx.tenantId`'s secret values before text is scrubbed or checked:
   * a process that has leased nothing yet (after a restart, or a worker that only delivers events)
   * knows none, and would let them through. Callers run it outside a guard's Phase 1, before the
   * redaction or check that needs it (`tasks@1` runs it just before `output.release`). A provider
   * that keeps nothing per process resolves at once.
   */
  warmTenant(ctx: RuntimeContext): Promise<void>;
  /** Scrubs every secret value the context may see from a string. */
  redactText(ctx: RuntimeContext, text: string): string;
  /** Scrubs secret values from every string in a value (nested values and object keys). */
  redactValue<T>(ctx: RuntimeContext, value: T): T;
  /** Whether a string carries a secret value the context may see. */
  containsSecret(ctx: RuntimeContext, text: string): boolean;
  /**
   * Length in UTF-16 code units of the longest active secret value known for `ctx.tenantId` (0 when
   * none are loaded). Streaming callers use this to size their lookbehind window dynamically so long
   * secrets (JWTs, session tokens, multi-word credentials) never overflow a fixed holdback buffer.
   * Optional for providers built before it; callers check for it.
   */
  maxSecretLength?(ctx: RuntimeContext): number;
}

export interface RedactorContractFixture {
  redactor: RedactorPort;
  /** A context whose tenant holds `expectedSecret`; the provider knows it once `warmTenant` ran. */
  ctx: RuntimeContext;
  /** A context of another tenant, served by the same provider. */
  otherTenantCtx: RuntimeContext;
  expectedSecret: string;
  cleanup?: () => Promise<void> | void;
}

export type RedactorContractFixtureBuilder = () => Promise<RedactorContractFixture> | RedactorContractFixture;

export interface RedactorContractCase {
  name: string;
  run(): Promise<void>;
}

export function buildRedactorContractCases(
  createFixture: RedactorContractFixtureBuilder
): readonly RedactorContractCase[] {
  const withFixture = async (body: (f: RedactorContractFixture) => Promise<void>): Promise<void> => {
    const fixture = await createFixture();
    try {
      await body(fixture);
    } finally {
      await fixture.cleanup?.();
    }
  };

  return [
    {
      name: 'once the tenant is warm, scrubs and detects its secret in text, nested values and object keys',
      run: () =>
        withFixture(async ({ redactor, ctx, expectedSecret }) => {
          await redactor.warmTenant(ctx);
          assert.equal(redactor.containsSecret(ctx, `token=${expectedSecret}`), true);
          assert.equal(redactor.containsSecret(ctx, 'clean text'), false);

          const redacted = redactor.redactText(ctx, `Bearer ${expectedSecret}`);
          assert.ok(!redacted.includes(expectedSecret));
          assert.equal(redactor.redactText(ctx, 'clean text'), 'clean text');

          const scrubbed = redactor.redactValue(ctx, { nested: [expectedSecret, 'ok'], [expectedSecret]: 1 });
          assert.ok(!JSON.stringify(scrubbed).includes(expectedSecret));
          assert.equal(scrubbed.nested[1], 'ok');
        }),
    },
    {
      name: 'another tenant neither detects nor redacts this tenant\'s secret',
      run: () =>
        withFixture(async ({ redactor, ctx, otherTenantCtx, expectedSecret }) => {
          await redactor.warmTenant(ctx);
          await redactor.warmTenant(otherTenantCtx);
          assert.equal(redactor.containsSecret(otherTenantCtx, `token=${expectedSecret}`), false);
          assert.ok(redactor.redactText(otherTenantCtx, expectedSecret).includes(expectedSecret));
        }),
    },
  ];
}
