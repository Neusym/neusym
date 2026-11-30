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

export interface SearchVectorRuntime {
  readonly handles: RuntimeHandles;
  readonly minSimilarity: number;
  readonly maxScanDocs: number;
  readonly configuredModel: string | undefined;
}
