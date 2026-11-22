import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { RuntimeContext } from '@nsym/sdk';
import {
  createOpenAiCompatModel,
  estimateTokenCostUsd,
  isRetryableHttpStatus,
  lookupModelPricing,
  resolveModelPricing,
} from '../src/index.js';

function makeCtx(): RuntimeContext {
  return {
    tenantId: 't1',
    traceId: 'tr-1',
    mode: 'live',
    level: 'review',
    nowMs: () => 1_767_225_600_000,
    nowIso: () => '2026-01-01T00:00:00.000Z',
    nextId: (p = 'id') => `${p}_1`,
  };
}

describe('@nsym/engine-model-openai-compat pricing and HTTP classification module', () => {
  it('resolves list pricing for versioned and provider-prefixed model ids, with explicit overrides winning', () => {
    const exact = lookupModelPricing('gpt-4o-mini');
    assert.deepEqual(exact, { inputUsdPerMillion: 0.15, outputUsdPerMillion: 0.6 });

    const prefixed = lookupModelPricing('openai/gpt-4o-2024-11-20');
    assert.deepEqual(prefixed, { inputUsdPerMillion: 2.5, outputUsdPerMillion: 10.0 });

    assert.equal(lookupModelPricing('local-ollama-custom'), undefined);

    const configured = resolveModelPricing('gpt-4o', { inputUsdPerMillion: 9, outputUsdPerMillion: 18 });
    assert.equal(configured.source, 'configured');
    assert.equal(configured.inputUsdPerMillion, 9);

    const catalog = resolveModelPricing('anthropic/claude-sonnet-4-20250514', {
      inputUsdPerMillion: 0,
      outputUsdPerMillion: 0,
    });
    assert.equal(catalog.source, 'catalog');
    assert.equal(estimateTokenCostUsd(1_000_000, 500_000, catalog), 3 + 7.5);
  });

  it('classifies 4xx client errors as non-retryable and 429/408/5xx as retryable', async () => {
    assert.equal(isRetryableHttpStatus(400), false);
    assert.equal(isRetryableHttpStatus(401), false);
    assert.equal(isRetryableHttpStatus(403), false);
    assert.equal(isRetryableHttpStatus(408), true);
    assert.equal(isRetryableHttpStatus(429), true);
    assert.equal(isRetryableHttpStatus(500), true);
    assert.equal(isRetryableHttpStatus(503), true);

    const make = (status: number) =>
      createOpenAiCompatModel({
        baseUrl: 'http://127.0.0.1:11434/v1',
        defaultModel: 'gpt-4o-mini',
        fetchFn: async () => new Response('denied', { status }),
      });

    await assert.rejects(
      () => make(400).propose({ messages: [{ role: 'user', content: 'hi' }] }, makeCtx()),
      (err: unknown) => {
        const e = err as { code?: string; statusCode?: number; retryable?: boolean };
        return e.code === 'MODEL_HTTP_CLIENT_ERROR' && e.statusCode === 400 && e.retryable === false;
      }
    );

    await assert.rejects(
      () => make(429).propose({ messages: [{ role: 'user', content: 'hi' }] }, makeCtx()),
      (err: unknown) => {
        const e = err as { code?: string; statusCode?: number; retryable?: boolean };
        return e.code === 'MODEL_RATE_LIMITED' && e.statusCode === 429 && e.retryable === true;
      }
    );

    await assert.rejects(
      () => make(503).propose({ messages: [{ role: 'user', content: 'hi' }] }, makeCtx()),
      (err: unknown) => {
        const e = err as { code?: string; statusCode?: number; retryable?: boolean };
        return e.code === 'MODEL_HTTP_SERVER_ERROR' && e.statusCode === 503 && e.retryable === true;
      }
    );
  });
});
