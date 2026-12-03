import type { JobHandle } from '@neusym/contract-jobs';
import type { RuntimeHandles } from '@neusym/sdk';

export interface VectorEmbeddingDoc {
  readonly id: string;
  readonly tenantId: string;
  readonly kind: string;
  readonly sourceId?: string;
  readonly title?: string;
  readonly text: string;
  readonly allowedScopes?: readonly string[];
  readonly requiredScopeSets?: readonly (readonly string[])[];
  readonly allowedActors?: readonly string[];
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly vector: readonly number[];
  readonly dimensions: number;
  readonly modelId: string;
  readonly textHash: string;
  readonly updatedAt: string;
}

/** An embedding job: index document ids to embed, and the fence a deletion of them advances. */
export interface EmbedJobPayload {
  readonly docIds: readonly string[];
  readonly fence: string;
}

export interface SearchVectorRuntime {
  readonly handles: RuntimeHandles;
  readonly minSimilarity: number;
  readonly maxScanDocs: number;
  readonly configuredModel: string | undefined;
  /** The `jobs@1` handle embeddings are deferred through, set when the kit starts with `jobs@1` bound. */
  readonly jobs: { handle?: JobHandle<EmbedJobPayload> };
}
