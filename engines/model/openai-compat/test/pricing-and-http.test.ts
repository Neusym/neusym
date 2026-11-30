import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isModelError } from '@neusym/contract-model';
import type { RuntimeContext } from '@neusym/sdk';
import {
  createOpenAiCompatModel,
  estimateTokenCostUsd,
  isRetryableHttpStatus,
  lookupModelPricing,
  parseRetryAfterMs,
  resolveModelPricing,
  stripJsonCodeFence,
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

describe('@neusym/engine-model-openai-compat pricing and HTTP classification module', () => {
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

  it('review #39: a 200 reply with an error body and no choices is a retryable model error, not an empty answer', async () => {
    const model = createOpenAiCompatModel({
      baseUrl: 'http://127.0.0.1:11434/v1',
      defaultModel: 'gpt-4o-mini',
      fetchFn: async () =>
        new Response(JSON.stringify({ error: { message: 'upstream overloaded', type: 'server_error' } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    });
    await assert.rejects(
      () => model.propose({ messages: [{ role: 'user', content: 'hi' }] }, makeCtx()),
      (err: unknown) => {
        const e = err as { code?: string; retryable?: boolean; message?: string };
        return e.code === 'MODEL_HTTP_SERVER_ERROR' && e.retryable === true && /upstream overloaded/.test(e.message ?? '');
      }
    );
  });

  it('supports per-model pricing overrides including explicit $0 and cached input token pricing', () => {
    const freeLocal = resolveModelPricing('deepseek-chat', {
      modelPricing: { 'deepseek-chat': { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } },
    });
    assert.equal(freeLocal.source, 'configured');
    assert.equal(freeLocal.inputUsdPerMillion, 0);
    assert.equal(freeLocal.outputUsdPerMillion, 0);

    const multi = resolveModelPricing('gpt-4.1-mini', {
      modelPricing: {
        'gpt-4.1': { inputUsdPerMillion: 2.0, outputUsdPerMillion: 8.0 },
        'gpt-4.1-mini': { inputUsdPerMillion: 0.5, outputUsdPerMillion: 1.5, cachedInputUsdPerMillion: 0.1 },
      },
    });
    assert.equal(multi.source, 'configured');
    // 600k uncached @ $0.50/M = $0.30 + 400k cached @ $0.10/M = $0.04 + 100k output @ $1.50/M = $0.15 -> $0.49
    assert.ok(Math.abs(estimateTokenCostUsd(1_000_000, 100_000, multi, 400_000) - 0.49) < 1e-9);

    // Configured rate for `gpt-4o` also matches versioned server responses like `gpt-4o-2024-11-20`
    const versionedOverride = resolveModelPricing('gpt-4o-2024-11-20', {
      modelPricing: { 'gpt-4o': { inputUsdPerMillion: 1.0, outputUsdPerMillion: 4.0 } },
    });
    assert.equal(versionedOverride.source, 'configured');
    assert.equal(versionedOverride.inputUsdPerMillion, 1.0);
    assert.equal(versionedOverride.outputUsdPerMillion, 4.0);
  });

  it('uses max_completion_tokens and omits temperature for reasoning models like o3-mini and gpt-5-mini', async () => {
    let sentBody: Record<string, unknown> | undefined;
    const model = createOpenAiCompatModel({
      baseUrl: 'https://api.openai.com/v1',
      defaultModel: 'o3-mini',
      fetchFn: async (_url, init) => {
        sentBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            id: 'chatcmpl_1',
            model: 'o3-mini',
            choices: [{ finish_reason: 'stop', message: { content: 'done', reasoning_content: 'thought' } }],
            usage: {
              prompt_tokens: 100,
              completion_tokens: 50,
              prompt_tokens_details: { cached_tokens: 40 },
              completion_tokens_details: { reasoning_tokens: 30 },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json', 'x-request-id': 'req_42' } }
        );
      },
    });

    const res = await model.propose(
      { messages: [{ role: 'user', content: 'solve' }], maxTokens: 512, temperature: 0.7, reasoningEffort: 'high' },
      makeCtx()
    );
    assert.equal(sentBody?.max_tokens, undefined);
    assert.equal(sentBody?.max_completion_tokens, 512);
    assert.equal(sentBody?.temperature, undefined);
    assert.equal(sentBody?.reasoning_effort, 'high');
    assert.equal(res.provider, 'openai');
    assert.equal(res.requestId, 'req_42');
    assert.equal(res.reasoning, 'thought');
    assert.equal(res.usage.cachedInputTokens, 40);
    assert.equal(res.usage.reasoningTokens, 30);
    assert.equal(res.usage.costSource, 'catalog');

    const desc = await model.describeModel(makeCtx(), 'o3-mini');
    assert.equal(desc?.provider, 'openai');
    assert.equal(desc?.capabilities?.usesMaxCompletionTokens, true);
    assert.equal(desc?.capabilities?.supportsTemperature, false);
  });

  it('honors gateway-reported usage.cost, strips JSON code fences, and parses Retry-After / auth / invalid JSON errors', async () => {
    const okModel = createOpenAiCompatModel({
      baseUrl: 'https://openrouter.ai/api/v1',
      defaultModel: 'anthropic/claude-sonnet-4',
      provider: 'openrouter',
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            model: 'anthropic/claude-sonnet-4',
            choices: [{ finish_reason: 'stop', message: { content: '```json\n{"ok":true}\n```' } }],
            usage: { prompt_tokens: 100, completion_tokens: 20, cost: 0.00123 },
          }),
          { status: 200 }
        ),
    });

    const res = await okModel.propose(
      { messages: [{ role: 'user', content: 'hi' }], responseSchema: { type: 'object' } },
      makeCtx()
    );
    assert.deepEqual(res.structured, { ok: true });
    assert.equal(res.usage.costUsd, 0.00123);
    assert.equal(res.usage.costSource, 'provider');
    assert.equal(stripJsonCodeFence('```json\n{"a":1}\n```'), '{"a":1}');

    const rateLimited = createOpenAiCompatModel({
      baseUrl: 'https://api.openai.com/v1',
      defaultModel: 'gpt-4o-mini',
      fetchFn: async () => new Response('slow down', { status: 429, headers: { 'retry-after': '5' } }),
    });
    await assert.rejects(
      () => rateLimited.propose({ messages: [{ role: 'user', content: 'hi' }] }, makeCtx()),
      (err: unknown) =>
        isModelError(err) &&
        err.code === 'MODEL_RATE_LIMITED' &&
        err.retryable === true &&
        err.retryAfterMs === 5_000 &&
        err.modelId === 'gpt-4o-mini'
    );
    assert.equal(parseRetryAfterMs('12', 1000), 12_000);

    const authFailed = createOpenAiCompatModel({
      baseUrl: 'https://api.openai.com/v1',
      defaultModel: 'gpt-4o-mini',
      fetchFn: async () => new Response('unauthorized', { status: 401 }),
    });
    await assert.rejects(
      () => authFailed.propose({ messages: [{ role: 'user', content: 'hi' }] }, makeCtx()),
      (err: unknown) => isModelError(err) && err.code === 'MODEL_AUTH_ERROR' && err.retryable === false
    );

    const invalidJson = createOpenAiCompatModel({
      baseUrl: 'https://api.openai.com/v1',
      defaultModel: 'gpt-4o-mini',
      fetchFn: async () => new Response('<html>502 Bad Gateway</html>', { status: 200 }),
    });
    await assert.rejects(
      () => invalidJson.propose({ messages: [{ role: 'user', content: 'hi' }] }, makeCtx()),
      (err: unknown) => isModelError(err) && err.code === 'MODEL_INVALID_RESPONSE' && err.retryable === true
    );
  });
});
