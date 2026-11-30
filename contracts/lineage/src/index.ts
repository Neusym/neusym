import assert from 'node:assert/strict';
import type { EventContract, PortContract, RuntimeContext } from '@neusym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const LINEAGE_PORT = 'lineage@1' as const;

export const LINEAGE_CONTRACT: PortContract = {
  port: LINEAGE_PORT,
  kind: 'kit',
  capabilities: contractJson.capabilities,
  description: contractJson.description,
};

export const EVENT_DERIVED_INVALIDATED = 'derived.invalidated' as const;

export const LINEAGE_EVENTS: readonly EventContract[] =
  contractJson.events as readonly EventContract[];

export interface DerivedInvalidatedPayload {
  readonly sourceId: string;
  /**
   * Every id downstream of `sourceId` whose edges were invalidated. Empty when the source has no
   * edges: the event is still published (a listener may key on `sourceId` alone), so a listener that
   * already handles the source's own change should act only on these ids.
   */
  readonly derivedIds: readonly string[];
  readonly reason?: string;
}

export type DerivedKind =
  | 'memory_claim'
  | 'summary'
  | 'graph_node'
  | 'cache_entry'
  | 'artifact'
  | 'custom';

export type LineageEdgeStatus = 'active' | 'invalidated';

export interface LineageEdgeRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly sourceId: string;
  readonly derivedId: string;
  readonly derivedKind: DerivedKind;
  readonly relation?: string;
  readonly status: LineageEdgeStatus;
  readonly createdAt: string;
  readonly invalidatedAt?: string;
}

export interface RecordLineageInput {
  readonly sourceId: string;
  readonly derivedId: string;
  readonly derivedKind: DerivedKind;
  readonly relation?: string;
}

export interface LineagePort {
  recordEdge(ctx: RuntimeContext, input: RecordLineageInput): Promise<LineageEdgeRecord>;
  listDownstream(
    ctx: RuntimeContext,
    sourceId: string,
    options?: { readonly transitive?: boolean; readonly includeInvalidated?: boolean }
  ): Promise<readonly LineageEdgeRecord[]>;
  listUpstream(
    ctx: RuntimeContext,
    derivedId: string,
    options?: { readonly includeInvalidated?: boolean }
  ): Promise<readonly LineageEdgeRecord[]>;
  invalidateFromSource(
    ctx: RuntimeContext,
    sourceId: string,
    reason?: string
  ): Promise<DerivedInvalidatedPayload>;
}

export interface LineageContractFixture {
  lineage: LineagePort;
  ctx: RuntimeContext;
  /** A context of another tenant. */
  otherTenantCtx: RuntimeContext;
  cleanup?: () => Promise<void> | void;
}

export type LineageContractFixtureBuilder = () =>
  | Promise<LineageContractFixture>
  | LineageContractFixture;

export interface LineageContractCase {
  name: string;
  run(): Promise<void>;
}

export function buildLineageContractCases(
  createFixture: LineageContractFixtureBuilder
): readonly LineageContractCase[] {
  const withFixture = async (body: (f: LineageContractFixture) => Promise<void>): Promise<void> => {
    const fixture = await createFixture();
    try {
      await body(fixture);
    } finally {
      await fixture.cleanup?.();
    }
  };

  return [
    {
      name: 'records multi-hop lineage edges and transitively invalidates downstream derivations',
      run: () =>
        withFixture(async ({ lineage, ctx }) => {
          await lineage.recordEdge(ctx, {
            sourceId: 'src-1',
            derivedId: 'claim-1',
            derivedKind: 'memory_claim',
            relation: 'extracted_from',
          });
          await lineage.recordEdge(ctx, {
            sourceId: 'claim-1',
            derivedId: 'summary-1',
            derivedKind: 'summary',
            relation: 'summarizes',
          });

          const direct = await lineage.listDownstream(ctx, 'src-1', { transitive: false });
          assert.deepEqual(
            direct.map((e) => e.derivedId),
            ['claim-1']
          );

          const transitive = await lineage.listDownstream(ctx, 'src-1', { transitive: true });
          assert.deepEqual(transitive.map((e) => e.derivedId).sort(), ['claim-1', 'summary-1']);

          const inv = await lineage.invalidateFromSource(ctx, 'src-1', 'source_updated');
          assert.equal(inv.sourceId, 'src-1');
          assert.deepEqual([...inv.derivedIds].sort(), ['claim-1', 'summary-1']);

          const activeAfter = await lineage.listDownstream(ctx, 'src-1', { transitive: true });
          assert.equal(activeAfter.length, 0);

          const allAfter = await lineage.listDownstream(ctx, 'src-1', {
            transitive: true,
            includeInvalidated: true,
          });
          assert.equal(allAfter.length, 2);
          assert.ok(allAfter.every((e) => e.status === 'invalidated'));
        }),
    },
    {
      name: "another tenant neither sees nor invalidates a tenant's lineage, even under the same source id",
      run: () =>
        withFixture(async ({ lineage, ctx, otherTenantCtx }) => {
          await lineage.recordEdge(ctx, { sourceId: 'src-1', derivedId: 'claim-1', derivedKind: 'memory_claim' });
          await lineage.recordEdge(ctx, { sourceId: 'claim-1', derivedId: 'summary-1', derivedKind: 'summary' });
          const all = { transitive: true, includeInvalidated: true } as const;

          assert.deepEqual(await lineage.listDownstream(otherTenantCtx, 'src-1', all), []);
          assert.deepEqual(await lineage.listUpstream(otherTenantCtx, 'summary-1', { includeInvalidated: true }), []);
          // Invalidating the same source id from the other tenant reaches none of this tenant's edges.
          assert.deepEqual((await lineage.invalidateFromSource(otherTenantCtx, 'src-1', 'source_updated')).derivedIds, []);
          assert.equal((await lineage.listDownstream(ctx, 'src-1', { transitive: true })).length, 2);

          // Each tenant's edges under one source id are its own to list and to invalidate.
          const theirs = await lineage.recordEdge(otherTenantCtx, {
            sourceId: 'src-1',
            derivedId: 'claim-b',
            derivedKind: 'memory_claim',
          });
          assert.equal(theirs.tenantId, otherTenantCtx.tenantId);
          const own = await lineage.invalidateFromSource(ctx, 'src-1', 'source_updated');
          assert.deepEqual([...own.derivedIds].sort(), ['claim-1', 'summary-1']);
          assert.deepEqual(
            (await lineage.listDownstream(otherTenantCtx, 'src-1', { transitive: true })).map((e) => e.derivedId),
            ['claim-b']
          );
          assert.ok((await lineage.listDownstream(ctx, 'src-1', all)).every((e) => e.tenantId === ctx.tenantId));
        }),
    },
  ];
}
