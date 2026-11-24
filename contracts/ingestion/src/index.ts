import assert from 'node:assert/strict';
import type { EventContract, PortContract, RuntimeContext } from '@nsym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const INGESTION_PORT = 'ingestion@1' as const;

export const INGESTION_CONTRACT: PortContract = {
  port: INGESTION_PORT,
  kind: 'kit',
  capabilities: contractJson.capabilities,
  description: contractJson.description,
};

export const EVENT_SOURCE_CHANGED = 'source.changed' as const;

export const INGESTION_EVENTS: readonly EventContract[] =
  contractJson.events as readonly EventContract[];

export interface SourceChangedPayload {
  readonly sourceId: string;
  readonly action: 'added' | 'updated' | 'deleted';
  /** The source record's `version`, as text. */
  readonly version: string;
  readonly contentHash?: string;
  readonly chunkIds?: readonly string[];
}

export interface SourceDocRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly externalId: string;
  readonly title?: string;
  readonly content: string;
  readonly contentHash: string;
  /**
   * The `contentHash` whose chunks are in `index@1`. Behind `contentHash` when indexing failed after
   * the source was saved; ingesting the same content again indexes it then (review #80).
   */
  readonly indexedContentHash?: string;
  readonly version: number;
  readonly status: 'active' | 'deleted';
  readonly chunkCount: number;
  readonly allowedScopes?: readonly string[];
  readonly allowedActors?: readonly string[];
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface SourceChunkRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly sourceId: string;
  readonly chunkIndex: number;
  readonly text: string;
  readonly contentHash: string;
  readonly allowedScopes?: readonly string[];
  readonly allowedActors?: readonly string[];
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly updatedAt: string;
}

export interface IngestSourceInput {
  readonly externalId: string;
  readonly title?: string;
  readonly content: string;
  readonly chunkSize?: number;
  readonly chunkOverlap?: number;
  readonly allowedScopes?: readonly string[];
  readonly allowedActors?: readonly string[];
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface IngestSourceResult {
  readonly doc: SourceDocRecord;
  readonly chunks: readonly SourceChunkRecord[];
  readonly changed: boolean;
}

export interface DeleteSourceResult {
  readonly deleted: boolean;
  readonly sourceId: string;
  readonly removedChunks: number;
}

export interface IngestionPort {
  ingestSource(ctx: RuntimeContext, input: IngestSourceInput): Promise<IngestSourceResult>;
  deleteSource(ctx: RuntimeContext, sourceId: string): Promise<DeleteSourceResult>;
  getSource(ctx: RuntimeContext, sourceId: string): Promise<SourceDocRecord | undefined>;
  getSourceByExternalId(ctx: RuntimeContext, externalId: string): Promise<SourceDocRecord | undefined>;
  listSources(ctx: RuntimeContext, options?: { readonly includeDeleted?: boolean }): Promise<readonly SourceDocRecord[]>;
  listChunks(ctx: RuntimeContext, sourceId: string): Promise<readonly SourceChunkRecord[]>;
}

export interface IngestionContractFixture {
  ingestion: IngestionPort;
  ctx: RuntimeContext;
  cleanup?: () => Promise<void> | void;
}

export type IngestionContractFixtureBuilder = () =>
  | Promise<IngestionContractFixture>
  | IngestionContractFixture;

export interface IngestionContractCase {
  name: string;
  run(): Promise<void>;
}

export function buildIngestionContractCases(
  createFixture: IngestionContractFixtureBuilder
): readonly IngestionContractCase[] {
  const withFixture = async (body: (f: IngestionContractFixture) => Promise<void>): Promise<void> => {
    const fixture = await createFixture();
    try {
      await body(fixture);
    } finally {
      await fixture.cleanup?.();
    }
  };

  return [
    {
      name: 'ingests, deduplicates identical content, updates versions, and deletes cleanly',
      run: () =>
        withFixture(async ({ ingestion, ctx }) => {
          const first = await ingestion.ingestSource(ctx, {
            externalId: 'handbook:deploy',
            title: 'Deployment Guide',
            content: 'Deploy safely with canary rollouts and health checks.',
            allowedScopes: ['scope:eng'],
          });
          assert.equal(first.changed, true);
          assert.equal(first.doc.version, 1);
          assert.equal(first.doc.status, 'active');
          assert.ok(first.chunks.length >= 1);

          const repeat = await ingestion.ingestSource(ctx, {
            externalId: 'handbook:deploy',
            title: 'Deployment Guide',
            content: 'Deploy safely with canary rollouts and health checks.',
            allowedScopes: ['scope:eng'],
          });
          assert.equal(repeat.changed, false);
          assert.equal(repeat.doc.id, first.doc.id);
          assert.equal(repeat.doc.version, 1);

          const updated = await ingestion.ingestSource(ctx, {
            externalId: 'handbook:deploy',
            title: 'Deployment Guide v2',
            content: 'Always verify held-out eval suites before rollout promotion.',
            allowedScopes: ['scope:eng'],
          });
          assert.equal(updated.changed, true);
          assert.equal(updated.doc.id, first.doc.id);
          assert.equal(updated.doc.version, 2);
          assert.notEqual(updated.doc.contentHash, first.doc.contentHash);

          const del = await ingestion.deleteSource(ctx, first.doc.id);
          assert.equal(del.deleted, true);
          assert.equal((await ingestion.listChunks(ctx, first.doc.id)).length, 0);
          assert.equal((await ingestion.getSource(ctx, first.doc.id))?.status, 'deleted');
          assert.equal((await ingestion.listSources(ctx)).length, 0);
          assert.equal((await ingestion.listSources(ctx, { includeDeleted: true })).length, 1);
        }),
    },
  ];
}
