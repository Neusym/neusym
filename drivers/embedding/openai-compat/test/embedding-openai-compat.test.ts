import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildEmbeddingContractCases } from '@neusym/contract-embedding';
import type { RuntimeContext } from '@neusym/sdk';
import { createOpenAiCompatEmbedding } from '../src/index.js';

function makeCtx(): RuntimeContext {
  return {
    tenantId: 't1',
    traceId: 'tr-emb-1',
    mode: 'live',
    level: 'review',
    nowMs: () => 1_767_225_600_000,
    nowIso: () => '2026-01-01T00:00:00.000Z',
    nextId: (p = 'id') => `${p}_1`,
  };
}

/** Deterministic 4-dim toy embedding for offline contract tests. */
function fakeVector(text: string): number[] {
  const lower = text.toLowerCase();
  return [
    lower.includes('alpha') || lower.includes('deploy') ? 0.9 : 0.1,
    lower.includes('beta') || lower.includes('refund') ? 0.9 : 0.1,
    (text.length % 7) / 10 + 0.1,
    0.25,
  ];
}

function stubFetch(): typeof fetch {
  return async (_url, init) => {
    const parsed = JSON.parse(String(init?.body)) as { model: string; input: string[] };
    // Deliberately return items in reverse order to verify index reordering.
    const data = parsed.input
      .map((text, index) => ({ index, embedding: fakeVector(text) }))
      .reverse();
    return new Response(
      JSON.stringify({
        model: parsed.model,
        data,
        usage: { prompt_tokens: parsed.input.length * 4 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  };
}

describe('@neusym/driver-embedding-openai-compat', () => {
  const contractCases = buildEmbeddingContractCases(() => ({
    embedding: createOpenAiCompatEmbedding({
      baseUrl: 'https://embeddings.example.test/v1',
      defaultModel: 'text-embedding-3-small',
      fetchFn: stubFetch(),
    }),
    ctx: makeCtx(),
  }));

  for (const c of contractCases) {
    it(c.name, () => c.run());
  }

  it('batches large requests according to maxBatchSize and reorders out-of-order responses', async () => {
    let calls = 0;
    const driver = createOpenAiCompatEmbedding({
      baseUrl: 'https://embeddings.example.test/v1',
      defaultModel: 'text-embedding-3-small',
      maxBatchSize: 2,
      fetchFn: async (url, init) => {
        calls++;
        return stubFetch()(url, init);
      },
    });

    const res = await driver.embed(
      { texts: ['alpha 1', 'beta 2', 'alpha 3', 'beta 4', 'alpha 5'] },
      makeCtx()
    );
    assert.equal(calls, 3);
    assert.equal(res.vectors.length, 5);
    assert.equal(res.dimensions, 4);
    assert.equal(res.usage?.inputTokens, 20);
    assert.ok(res.vectors[0]![0]! > res.vectors[0]![1]!);
    assert.ok(res.vectors[1]![1]! > res.vectors[1]![0]!);
  });

  it('enforces HTTPS for non-loopback URLs, refuses redirects, and bounds response bytes', async () => {
    assert.throws(
      () =>
        createOpenAiCompatEmbedding({
          baseUrl: 'http://remote.example.test/v1',
          defaultModel: 'text-embedding-3-small',
        }),
      /https:\/\//
    );

    const redirectDriver = createOpenAiCompatEmbedding({
      baseUrl: 'https://embeddings.example.test/v1',
      defaultModel: 'text-embedding-3-small',
      fetchFn: async () => new Response(null, { status: 302, headers: { location: 'https://evil.test' } }),
    });
    await assert.rejects(() => redirectDriver.embed({ texts: ['hi'] }, makeCtx()), /EMBEDDING_REDIRECT_REFUSED/);

    const boundedDriver = createOpenAiCompatEmbedding({
      baseUrl: 'https://embeddings.example.test/v1',
      defaultModel: 'text-embedding-3-small',
      maxResponseBytes: 1024,
      fetchFn: async () => new Response('x'.repeat(2048), { status: 200 }),
    });
    await assert.rejects(() => boundedDriver.embed({ texts: ['hi'] }, makeCtx()), /EMBEDDING_INVALID_RESPONSE/);
  });
});
