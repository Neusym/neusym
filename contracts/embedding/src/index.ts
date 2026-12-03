import assert from 'node:assert/strict';
import type { PortContract, RuntimeContext } from '@neusym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const EMBEDDING_PORT = 'embedding@1' as const;

export const EMBEDDING_CONTRACT: PortContract = {
  port: EMBEDDING_PORT,
  kind: 'driver',
  capabilities: contractJson.capabilities,
  members: contractJson.members,
  /**
   * Not `embed`: it sends text to a paid, external provider, which a guard's Phase 1 (read-only,
   * and run again on every retry) must not do. A guard that needs vectors reads stored ones.
   */
  readMembers: contractJson.readMembers,
  tenantBinding: contractJson.tenantBinding as PortContract['tenantBinding'],
  description: contractJson.description,
};

export interface EmbeddingRequest {
  /** Input texts to embed; output vectors MUST preserve this exact order. */
  readonly texts: readonly string[];
  /** Optional model override; defaults to the driver's configured model. */
  readonly model?: string;
  /** Optional requested vector dimensionality when supported by the provider. */
  readonly dimensions?: number;
  /** Caller cancellation signal (runtime-only). */
  readonly signal?: AbortSignal;
}

export interface EmbeddingUsage {
  readonly inputTokens: number;
  readonly costUsd?: number;
}

export interface EmbeddingResponse {
  readonly modelId: string;
  readonly vectors: readonly (readonly number[])[];
  readonly dimensions: number;
  readonly usage?: EmbeddingUsage;
}

export interface EmbeddingDriver {
  readonly id: string;
  embed(request: EmbeddingRequest, ctx: RuntimeContext): Promise<EmbeddingResponse>;
  dimensions?(ctx: RuntimeContext, modelId?: string): Promise<number | undefined> | number | undefined;
  close?(): Promise<void>;
}

/**
 * Returns an L2-normalized copy of `vector` so cosine similarity reduces to a dot product.
 * Rejects non-finite elements; returns a copy of a zero vector unchanged.
 */
export function normalizeVector(vector: readonly number[]): number[] {
  let sumSq = 0;
  for (let i = 0; i < vector.length; i++) {
    const v = vector[i]!;
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      throw new Error(`Embedding vector contains non-finite value at index ${i}.`);
    }
    sumSq += v * v;
  }
  if (sumSq === 0) return vector.slice();
  const norm = Math.sqrt(sumSq);
  return vector.map((v) => v / norm);
}

/**
 * Deterministic cosine similarity in `[-1, 1]`. Returns `0` when vectors differ in length, are
 * empty, or either has zero magnitude.
 */
export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let magA = 0;
  let magB = 0;
  for (let i = 0; i < a.length; i++) {
    const av = a[i]!;
    const bv = b[i]!;
    if (!Number.isFinite(av) || !Number.isFinite(bv)) return 0;
    dot += av * bv;
    magA += av * av;
    magB += bv * bv;
  }
  if (magA === 0 || magB === 0) return 0;
  const sim = dot / (Math.sqrt(magA) * Math.sqrt(magB));
  return Math.max(-1, Math.min(1, sim));
}

export interface EmbeddingContractFixture {
  embedding: EmbeddingDriver;
  ctx: RuntimeContext;
  cleanup?: () => Promise<void> | void;
}

export type EmbeddingContractFixtureBuilder = () =>
  | Promise<EmbeddingContractFixture>
  | EmbeddingContractFixture;

export interface EmbeddingContractCase {
  name: string;
  run(): Promise<void>;
}

export function buildEmbeddingContractCases(
  createFixture: EmbeddingContractFixtureBuilder
): readonly EmbeddingContractCase[] {
  const withFixture = async (body: (f: EmbeddingContractFixture) => Promise<void>): Promise<void> => {
    const fixture = await createFixture();
    try {
      await body(fixture);
    } finally {
      await fixture.embedding.close?.();
      await fixture.cleanup?.();
    }
  };

  return [
    {
      name: 'embeds a batch of texts in order with consistent finite dimensions',
      run: () =>
        withFixture(async ({ embedding, ctx }) => {
          const res = await embedding.embed(
            { texts: ['alpha deployment policy', 'beta billing refund', 'alpha deployment policy'] },
            ctx
          );
          assert.equal(typeof res.modelId, 'string');
          assert.ok(res.modelId.length > 0);
          assert.equal(res.vectors.length, 3);
          assert.ok(Number.isInteger(res.dimensions) && res.dimensions > 0);
          for (const vec of res.vectors) {
            assert.equal(vec.length, res.dimensions);
            for (const x of vec) {
              assert.ok(typeof x === 'number' && Number.isFinite(x));
            }
          }
          // Identical input text yields maximally similar vectors.
          const selfSim = cosineSimilarity(res.vectors[0]!, res.vectors[2]!);
          assert.ok(selfSim > 0.999, `expected identical texts cosine ~1, got ${selfSim}`);
          if (res.usage !== undefined) {
            assert.ok(Number.isInteger(res.usage.inputTokens) && res.usage.inputTokens >= 0);
          }
        }),
    },
    {
      name: 'handles an empty text batch cleanly without throwing',
      run: () =>
        withFixture(async ({ embedding, ctx }) => {
          const res = await embedding.embed({ texts: [] }, ctx);
          assert.equal(res.vectors.length, 0);
          assert.ok(Number.isInteger(res.dimensions) && res.dimensions >= 0);
        }),
    },
    {
      name: 'reports positive integer dimensions when dimensions() is implemented',
      run: () =>
        withFixture(async ({ embedding, ctx }) => {
          if (!embedding.dimensions) return;
          const dims = await embedding.dimensions(ctx);
          if (dims !== undefined) {
            assert.ok(Number.isInteger(dims) && dims > 0);
          }
        }),
    },
  ];
}
