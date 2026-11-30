import assert from 'node:assert/strict';
import type { PortContract, RuntimeContext } from '@neusym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const DLP_PORT = 'dlp@1' as const;

/**
 * Host-only: a marker registered for one tenant blocks that string from every other tenant's model
 * context and released output, so registering markers can affect every tenant. The contract's
 * `audience` is `host`: composition refuses any kit that lists this port in `requires` or `optional`,
 * and only the host (operator) reaches it, through `kernel.getPort`.
 */
export const DLP_CONTRACT: PortContract = {
  port: DLP_PORT,
  kind: 'kit',
  audience: 'host',
  capabilities: contractJson.capabilities,
  description: contractJson.description,
};

/** Shorter markers would match ordinary text and block other tenants' outputs. */
export const MIN_DLP_MARKER_LENGTH = 6;

export interface DlpPort {
  /**
   * Adds markers for `ctx.tenantId`; they are persisted, so the checks hold after a restart and for
   * every kernel sharing the store. Throws on a marker shorter than `MIN_DLP_MARKER_LENGTH`, and on a
   * marker that equals, contains or is contained in a marker another tenant registered (one tenant's
   * own data would then be blocked as the other's). The check and the write are one atomic step:
   * of two registrations racing to add overlapping markers for different tenants, one is refused.
   */
  registerTenantMarkers(ctx: RuntimeContext, markers: readonly string[]): Promise<void>;
  /** Removes markers of `ctx.tenantId`; unknown markers are ignored. */
  removeTenantMarkers(ctx: RuntimeContext, markers: readonly string[]): Promise<void>;
  /** The markers registered for `ctx.tenantId`, sorted. */
  listTenantMarkers(ctx: RuntimeContext): Promise<readonly string[]>;
}

export interface DlpContractFixture {
  dlp: DlpPort;
  ctx: RuntimeContext;
  otherTenantCtx: RuntimeContext;
  cleanup?: () => Promise<void> | void;
}

export type DlpContractFixtureBuilder = () => Promise<DlpContractFixture> | DlpContractFixture;

export interface DlpContractCase {
  name: string;
  run(): Promise<void>;
}

export function buildDlpContractCases(createFixture: DlpContractFixtureBuilder): readonly DlpContractCase[] {
  const withFixture = async (body: (f: DlpContractFixture) => Promise<void>): Promise<void> => {
    const fixture = await createFixture();
    try {
      await body(fixture);
    } finally {
      await fixture.cleanup?.();
    }
  };

  return [
    {
      name: 'registers, lists and removes markers for the context tenant only',
      run: () =>
        withFixture(async ({ dlp, ctx, otherTenantCtx }) => {
          await assert.rejects(() => dlp.registerTenantMarkers(ctx, ['short']));
          await dlp.registerTenantMarkers(ctx, ['TENANT_MARKER_B', 'TENANT_MARKER_A']);
          await dlp.registerTenantMarkers(ctx, ['TENANT_MARKER_A']);
          assert.deepEqual(await dlp.listTenantMarkers(ctx), ['TENANT_MARKER_A', 'TENANT_MARKER_B']);
          assert.deepEqual(await dlp.listTenantMarkers(otherTenantCtx), []);

          await dlp.removeTenantMarkers(ctx, ['TENANT_MARKER_B', 'NEVER_REGISTERED']);
          assert.deepEqual(await dlp.listTenantMarkers(ctx), ['TENANT_MARKER_A']);

          // contract review #33: another tenant naming this tenant's marker removes nothing of it.
          await dlp.removeTenantMarkers(otherTenantCtx, ['TENANT_MARKER_A']);
          assert.deepEqual(await dlp.listTenantMarkers(ctx), ['TENANT_MARKER_A']);
        }),
    },
    {
      name: 'refuses a marker another tenant already registered',
      run: () =>
        withFixture(async ({ dlp, ctx, otherTenantCtx }) => {
          await dlp.registerTenantMarkers(ctx, ['SHARED_MARKER_1']);
          await assert.rejects(() => dlp.registerTenantMarkers(otherTenantCtx, ['SHARED_MARKER_1']), /another tenant/);
          assert.deepEqual(await dlp.listTenantMarkers(otherTenantCtx), []);
        }),
    },
    {
      name: 'refuses a marker inside, or around, another tenant\'s marker, also when both are registered at once',
      run: () =>
        withFixture(async ({ dlp, ctx, otherTenantCtx }) => {
          await dlp.registerTenantMarkers(ctx, ['ACCOUNT_991_X']);
          await assert.rejects(() => dlp.registerTenantMarkers(otherTenantCtx, ['ACCOUNT_991']), /another tenant/);
          await assert.rejects(() => dlp.registerTenantMarkers(otherTenantCtx, ['PREFIX_ACCOUNT_991_X']), /another tenant/);
          assert.deepEqual(await dlp.listTenantMarkers(otherTenantCtx), []);

          const raced = await Promise.allSettled([
            dlp.registerTenantMarkers(ctx, ['RACED_MARKER']),
            dlp.registerTenantMarkers(otherTenantCtx, ['RACED_MARKER_2']),
          ]);
          assert.deepEqual(raced.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
          const held = [...(await dlp.listTenantMarkers(ctx)), ...(await dlp.listTenantMarkers(otherTenantCtx))];
          assert.equal(held.filter((m) => m.startsWith('RACED_MARKER')).length, 1);
        }),
    },
  ];
}
