import assert from 'node:assert/strict';
import type { PortContract, RuntimeContext } from '@nsym/sdk';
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
   * marker another tenant already registered (each tenant would then block the other).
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
  ];
}
