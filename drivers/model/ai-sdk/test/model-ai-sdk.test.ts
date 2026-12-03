import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { describe, it } from 'node:test';
import {
  APICallError,
  type LanguageModelV4,
  type LanguageModelV4CallOptions,
  type LanguageModelV4GenerateResult,
} from '@ai-sdk/provider';
import { buildModelContractCases, isModelError } from '@neusym/contract-model';
import type { RuntimeContext } from '@neusym/sdk';
import { createAiSdkModel, toV4Prompt } from '../src/index.js';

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

function mockLanguageModel(
  provider: string,
  modelId: string,
  handler: (options: LanguageModelV4CallOptions) => Promise<LanguageModelV4GenerateResult>
): LanguageModelV4 {
  return {
    specificationVersion: 'v4',
    provider,
    modelId,
    supportedUrls: {},
    doGenerate: handler,
    doStream: async () => {
      throw new Error('streaming not called by propose()');
    },
  };
}

describe('@neusym/driver-model-ai-sdk (Vercel AI SDK LanguageModelV4 driver)', () => {
  const contractCases = buildModelContractCases(() => ({
    model: createAiSdkModel({
      defaultModel: 'anthropic/claude-sonnet-4',
      resolveModel: (provider, modelId) =>
        mockLanguageModel(provider, modelId, async () => ({
          content: [
            { type: 'tool-call', toolCallId: 'call_1', toolName: 'read_item', input: '{"id":"42"}' },
          ],
          finishReason: { unified: 'tool-calls', raw: 'tool_use' },
          usage: {
            inputTokens: { total: 120, noCache: 80, cacheRead: 40, cacheWrite: 0 },
            outputTokens: { total: 30, text: 30, reasoning: 0 },
          },
          response: { id: 'msg_1', modelId: 'claude-sonnet-4-20250514' },
          warnings: [],
        })),
    }),
    ctx: makeCtx(),
  }));

  for (const c of contractCases) {
    it(c.name, () => c.run());
  }

  it('routes prefixed models across providers, translates tools/reasoning/usage, and groups consecutive tool results', async () => {
    const seen: Array<{ provider: string; modelId: string; options: LanguageModelV4CallOptions }> = [];
    const model = createAiSdkModel({
      defaultModel: 'openai/gpt-4.1-mini',
      resolveModel: (provider, modelId) =>
        mockLanguageModel(provider, modelId, async (options) => {
          seen.push({ provider, modelId, options });
          return {
            content: [
              { type: 'reasoning', text: 'Checking inputs carefully.' },
              { type: 'text', text: '```json\n{"status":"ok"}\n```' },
            ],
            finishReason: { unified: 'stop', raw: 'end_turn' },
            usage: {
              inputTokens: { total: 1_000_000, noCache: 500_000, cacheRead: 500_000, cacheWrite: 0 },
              outputTokens: { total: 100_000, text: 60_000, reasoning: 40_000 },
            },
            response: { id: 'resp_99', modelId },
            warnings: [],
          };
        }),
    });

    const res = await model.propose(
      {
        model: 'anthropic/claude-sonnet-4',
        messages: [
          { role: 'system', content: 'Be helpful.' },
          { role: 'user', content: 'Check two items.' },
          {
            role: 'assistant',
            content: '',
            toolCalls: [
              { id: 'c1', toolName: 'read_item', args: { id: '1' } },
              { id: 'c2', toolName: 'read_item', args: { id: '2' } },
            ],
          },
          { role: 'tool', toolCallId: 'c1', content: '{"ok":1}' },
          { role: 'tool', toolCallId: 'c2', content: '{"ok":2}' },
        ],
        responseSchema: { type: 'object', properties: { status: { type: 'string' } }, required: ['status'] },
        maxTokens: 256,
        reasoningEffort: 'medium',
      },
      makeCtx()
    );

    assert.equal(seen.length, 1);
    assert.equal(seen[0]!.provider, 'anthropic');
    assert.equal(seen[0]!.modelId, 'claude-sonnet-4');
    // Consecutive tool messages are merged into a single role:'tool' prompt entry with back-filled tool names.
    const toolTurn = seen[0]!.options.prompt[3];
    assert.equal(toolTurn?.role, 'tool');
    assert.equal(toolTurn.content.length, 2);
    assert.equal(toolTurn.content[0]?.type === 'tool-result' && toolTurn.content[0].toolName, 'read_item');

    assert.equal(res.provider, 'anthropic');
    assert.equal(res.modelId, 'claude-sonnet-4');
    assert.equal(res.requestId, 'resp_99');
    assert.equal(res.reasoning, 'Checking inputs carefully.');
    assert.deepEqual(res.structured, { status: 'ok' });
    assert.equal(res.usage.cachedInputTokens, 500_000);
    assert.equal(res.usage.reasoningTokens, 40_000);
    // claude-sonnet-4: 500k uncached @ $3/M ($1.50) + 500k cached @ $0.30/M ($0.15) + 100k out @ $15/M ($1.50) = $3.15
    assert.ok(Math.abs(res.usage.costUsd - 3.15) < 1e-9);
    assert.equal(res.usage.costSource, 'catalog');
  });

  it('normalizes APICallError (429 Retry-After, 401 auth) and content-filter finishReason with spent usage into ModelError', async () => {
    const rateLimited = createAiSdkModel({
      defaultModel: 'openai/gpt-4o-mini',
      resolveModel: (provider, modelId) =>
        mockLanguageModel(provider, modelId, async () => {
          throw new APICallError({
            message: 'Too many requests',
            url: 'https://api.openai.com/v1/responses',
            requestBodyValues: {},
            statusCode: 429,
            responseHeaders: { 'retry-after': '7' },
            isRetryable: true,
          });
        }),
    });

    await assert.rejects(
      () => rateLimited.propose({ messages: [{ role: 'user', content: 'hi' }] }, makeCtx()),
      (err: unknown) =>
        isModelError(err) &&
        err.code === 'MODEL_RATE_LIMITED' &&
        err.statusCode === 429 &&
        err.retryable === true &&
        err.retryAfterMs === 7_000 &&
        err.provider === 'openai'
    );

    const filtered = createAiSdkModel({
      defaultModel: 'google/gemini-2.5-flash',
      resolveModel: (provider, modelId) =>
        mockLanguageModel(provider, modelId, async () => ({
          content: [],
          finishReason: { unified: 'content-filter', raw: 'SAFETY' },
          usage: {
            inputTokens: { total: 1000, noCache: 1000, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 100, text: 100, reasoning: 0 },
          },
          response: { modelId: 'gemini-2.5-flash' },
          warnings: [],
        })),
    });

    await assert.rejects(
      () => filtered.propose({ messages: [{ role: 'user', content: 'hi' }] }, makeCtx()),
      (err: unknown) =>
        isModelError(err) &&
        err.code === 'MODEL_CONTENT_FILTERED' &&
        err.retryable === false &&
        err.provider === 'google' &&
        err.usage?.inputTokens === 1000 &&
        (err.usage?.costUsd ?? 0) > 0
    );
  });

  it('omits temperature for reasoning models and reports malformed tool arguments without throwing', async () => {
    let capturedTemp: number | undefined = 999;
    const model = createAiSdkModel({
      defaultModel: 'openai/o3-mini',
      resolveModel: (provider, modelId) =>
        mockLanguageModel(provider, modelId, async (options) => {
          capturedTemp = options.temperature;
          return {
            content: [{ type: 'tool-call', toolCallId: 'tc_bad', toolName: 'search', input: '{not-json' }],
            finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
            usage: {
              inputTokens: { total: 50, noCache: 50, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 10, text: 10, reasoning: 0 },
            },
            warnings: [],
          };
        }),
    });

    const res = await model.propose({ messages: [{ role: 'user', content: 'find' }], temperature: 0.7 }, makeCtx());
    assert.equal(capturedTemp, undefined);
    assert.equal(res.toolCalls.length, 1);
    assert.equal(res.toolCalls[0]!.toolName, 'search');
    assert.ok(res.toolCalls[0]!.argsParseError);
    assert.equal(toV4Prompt([{ role: 'user', content: 'hi' }]).length, 1);
  });

  it('exercises real @ai-sdk provider builders (openai-compatible, anthropic, openai) over stub fetchFn including headers and 429 Retry-After', async () => {
    const requests: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = [];
    const stubFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      requests.push({ url, headers, body });

      if (url.includes('openrouter.local')) {
        return new Response(
          JSON.stringify({
            id: 'or_1',
            model: 'openai/gpt-4o-mini',
            choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: '{"ok":true}' } }],
            usage: { prompt_tokens: 100, completion_tokens: 20 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }

      if (url.includes('anthropic.local')) {
        return new Response(
          JSON.stringify({
            id: 'msg_anth_1',
            type: 'message',
            role: 'assistant',
            model: 'claude-sonnet-4-20250514',
            content: [{ type: 'text', text: 'hello from anthropic' }],
            stop_reason: 'end_turn',
            stop_sequence: null,
            usage: { input_tokens: 50, output_tokens: 15, cache_read_input_tokens: 10 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }

      return new Response(JSON.stringify({ error: { message: 'rate limited' } }), {
        status: 429,
        headers: { 'content-type': 'application/json', 'retry-after': '9' },
      });
    };

    const model = createAiSdkModel({
      defaultModel: 'openrouter/openai/gpt-4o-mini',
      providers: {
        openrouter: { kind: 'openai-compatible', baseUrl: 'https://openrouter.local/v1', apiKeySecret: 'openrouterKey' },
        anthropic: { kind: 'anthropic', baseUrl: 'https://anthropic.local/v1', apiKeySecret: 'anthropicKey' },
        openai: { kind: 'openai', baseUrl: 'https://openai.local/v1', apiKeySecret: 'openaiKey' },
      },
      secrets: {
        openrouterKey: 'sk-or-test',
        anthropicKey: 'sk-ant-test',
        openaiKey: 'sk-oai-test',
      },
      fetchFn: stubFetch,
    });

    // 1. OpenAI-compatible (OpenRouter-style nested provider/model) with strict JSON schema
    const orRes = await model.propose(
      {
        messages: [{ role: 'user', content: 'ping' }],
        responseSchema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false },
        responseSchemaStrict: true,
      },
      makeCtx()
    );
    assert.deepEqual(orRes.structured, { ok: true });
    assert.equal(orRes.provider, 'openrouter');
    assert.equal(requests[0]!.headers.get('authorization'), 'Bearer sk-or-test');
    assert.equal(requests[0]!.headers.get('x-trace-id'), 'tr-1');
    assert.equal(requests[0]!.body.model, 'openai/gpt-4o-mini');

    // 2. Native Anthropic Messages API
    const anthRes = await model.propose(
      { model: 'anthropic/claude-sonnet-4', messages: [{ role: 'user', content: 'hi' }], maxTokens: 128 },
      makeCtx()
    );
    assert.equal(anthRes.text, 'hello from anthropic');
    assert.equal(anthRes.provider, 'anthropic');
    assert.equal(anthRes.usage.cachedInputTokens, 10);
    assert.equal(requests[1]!.headers.get('x-api-key'), 'sk-ant-test');
    assert.equal(requests[1]!.headers.get('x-trace-id'), 'tr-1');

    // 3. Native OpenAI 429 -> ModelError with retryAfterMs
    await assert.rejects(
      () => model.propose({ model: 'openai/gpt-4.1-mini', messages: [{ role: 'user', content: 'hi' }] }, makeCtx()),
      (err: unknown) =>
        isModelError(err) &&
        err.code === 'MODEL_RATE_LIMITED' &&
        err.statusCode === 429 &&
        err.retryable === true &&
        err.retryAfterMs === 9_000 &&
        err.provider === 'openai'
    );
  });

  it('sends rotated API keys from updateSecrets on, and refuses an empty one', async () => {
    const auth: Array<string | null> = [];
    const stubFetch: typeof fetch = async (_input, init) => {
      auth.push(new Headers(init?.headers).get('authorization'));
      return new Response(
        JSON.stringify({
          id: 'or_1',
          model: 'gpt-4o-mini',
          choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    };
    const model = createAiSdkModel({
      defaultModel: 'gw/gpt-4o-mini',
      providers: { gw: { kind: 'openai-compatible', baseUrl: 'https://gw.local/v1', apiKeySecret: 'gwKey' } },
      secrets: { gwKey: 'key-v1' },
      fetchFn: stubFetch,
    });
    const ask = { messages: [{ role: 'user' as const, content: 'hi' }] };
    await model.propose(ask, makeCtx());
    model.updateSecrets({ gwKey: 'key-v2' });
    await model.propose(ask, makeCtx());
    assert.throws(() => model.updateSecrets({ gwKey: '' }), /keeps the current key/);
    assert.throws(() => model.updateSecrets({}), /keeps the current key/);
    await model.propose(ask, makeCtx());
    assert.deepEqual(auth, ['Bearer key-v1', 'Bearer key-v2', 'Bearer key-v2']);

    // A secret name Object.prototype also has is read from the map itself, never inherited.
    const inherited = createAiSdkModel({
      defaultModel: 'gw/gpt-4o-mini',
      providers: { gw: { kind: 'openai-compatible', baseUrl: 'https://gw.local/v1', apiKeySecret: 'toString' } },
      secrets: {},
      fetchFn: stubFetch,
    });
    await inherited.propose(ask, makeCtx());
    assert.equal(auth.at(-1), null, 'a header was made from Object.prototype.toString');
  });

  it('refuses redirects so the key never reaches another host, ends bodies past maxResponseBytes, and wants https off this machine', async () => {
    const listen = (server: Server): Promise<number> =>
      new Promise((r) => server.listen(0, '127.0.0.1', () => r((server.address() as { port: number }).port)));
    const elsewhereKeys: string[] = [];
    const elsewhere = createServer((req, res) => {
      elsewhereKeys.push(String(req.headers['x-api-key'] ?? ''));
      res.writeHead(500);
      res.end();
    });
    const elsewherePort = await listen(elsewhere);
    const front = createServer((req, res) => {
      req.resume();
      if (req.url?.endsWith('/messages')) {
        res.writeHead(307, { location: `http://127.0.0.1:${elsewherePort}/v1/messages` });
        res.end();
        return;
      }
      // A chat completion of about 200 KB, sent in chunks with no Content-Length.
      const body = JSON.stringify({
        id: 'c1',
        model: 'm',
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'y'.repeat(200_000) } }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write(body.slice(0, 1000));
      res.end(body.slice(1000));
    });
    const frontPort = await listen(front);
    try {
      const model = createAiSdkModel({
        defaultModel: 'anthropic/claude-sonnet-4',
        providers: {
          anthropic: { kind: 'anthropic', baseUrl: `http://127.0.0.1:${frontPort}/v1`, apiKeySecret: 'k' },
          gw: { kind: 'openai-compatible', baseUrl: `http://127.0.0.1:${frontPort}/v1`, apiKeySecret: 'k' },
        },
        secrets: { k: 'sk-secret' },
        maxResponseBytes: 65_536,
      });
      const ask = { messages: [{ role: 'user' as const, content: 'hi' }] };
      await assert.rejects(
        () => model.propose(ask, makeCtx()),
        (err: unknown) => isModelError(err) && err.code === 'MODEL_HTTP_CLIENT_ERROR' && err.statusCode === 307
      );
      assert.deepEqual(elsewhereKeys, [], 'the API key went to another host');
      await assert.rejects(
        () => model.propose({ ...ask, model: 'gw/m' }, makeCtx()),
        (err: unknown) => isModelError(err) && err.code === 'MODEL_INVALID_RESPONSE' && /exceeded 65536 byte limit/.test(err.message)
      );

      assert.throws(
        () =>
          createAiSdkModel({
            defaultModel: 'gw/m',
            providers: { gw: { kind: 'openai-compatible', baseUrl: 'http://models.example.com/v1' } },
          }),
        /must use https/
      );
      createAiSdkModel({
        defaultModel: 'gw/m',
        providers: { gw: { kind: 'openai-compatible', baseUrl: 'http://models.example.com/v1', allowInsecureHttp: true } },
      });
    } finally {
      front.closeAllConnections();
      elsewhere.closeAllConnections();
      await new Promise<void>((r) => front.close(() => r()));
      await new Promise<void>((r) => elsewhere.close(() => r()));
    }
  });
});
