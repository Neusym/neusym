import assert from 'node:assert/strict';
import type { EventContract, PortContract, RuntimeContext } from '@nsym/sdk';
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
  ];
}
