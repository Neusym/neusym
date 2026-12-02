import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildModelContractCases } from '@neusym/contract-model';
import type { RuntimeContext } from '@neusym/sdk';
import openAiCompatModelDriver, { createOpenAiCompatModel } from '../src/index.js';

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

describe('@neusym/driver-model-openai-compat (contract suite with stub fetch)', () => {
  const stubFetch: typeof fetch = async () =>
    new Response(
      JSON.stringify({
        model: 'local-llm',
        choices: [
          {
            finish_reason: 'tool_calls',
            message: {
              content: null,
              tool_calls: [
                {
                  id: 'call_1',
                  function: { name: 'read_item', arguments: JSON.stringify({ id: '42' }) },
                },
              ],
            },
          },
        ],
        usage: { prompt_tokens: 200, completion_tokens: 50 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );

  const cases = buildModelContractCases(() => ({
    model: createOpenAiCompatModel({
      baseUrl: 'http://127.0.0.1:11434/v1',
      defaultModel: 'local-llm',
      inputUsdPerMillion: 1.0,
      outputUsdPerMillion: 2.0,
      fetchFn: stubFetch,
    }),
    ctx: makeCtx(),
  }));

  for (const c of cases) {
    it(c.name, () => c.run());
  }

  it('prices tokens at the rates it charges: configured, else the catalog, else unknown', async () => {
    const ctx = makeCtx();
    const configured = createOpenAiCompatModel({
      baseUrl: 'http://127.0.0.1:11434/v1',
      defaultModel: 'local-llm',
      inputUsdPerMillion: 1.0,
      outputUsdPerMillion: 2.0,
      fetchFn: stubFetch,
    });
    assert.deepEqual(await configured.pricing(ctx), { inputUsdPerToken: 0.000001, outputUsdPerToken: 0.000002 });
    const listed = createOpenAiCompatModel({ baseUrl: 'http://127.0.0.1:11434/v1', defaultModel: 'local-llm', fetchFn: stubFetch });
    assert.deepEqual(await listed.pricing(ctx, 'openai/gpt-4o-2024-11-20'), {
      inputUsdPerToken: 2.5 / 1_000_000,
      outputUsdPerToken: 10 / 1_000_000,
      cachedInputUsdPerToken: 1.25 / 1_000_000,
    });
    // contract review #10: a sibling model is not priced as its base model.
    assert.equal(await listed.pricing(ctx, 'gpt-4o-audio-preview'), undefined);
    // A model in neither has no known price, which is not the same as a free one.
    assert.equal(await listed.pricing(ctx), undefined);
  });

  it('parses tool calls and estimates USD cost accurately', async () => {
    const model = createOpenAiCompatModel({
      baseUrl: 'http://127.0.0.1:11434/v1',
      defaultModel: 'local-llm',
      inputUsdPerMillion: 1.0,
      outputUsdPerMillion: 2.0,
      fetchFn: stubFetch,
    });
    const res = await model.propose({ messages: [{ role: 'user', content: 'hi' }] }, makeCtx());
    assert.equal(res.finishReason, 'tool_calls');
    assert.equal(res.toolCalls[0]!.toolName, 'read_item');
    assert.deepEqual(res.toolCalls[0]!.args, { id: '42' });
    assert.equal(res.usage.costUsd, (200 * 1 + 50 * 2) / 1_000_000);
  });

  it('sends an assistant turn back with its tool_calls, so the tool answers that follow are valid', async () => {
    const bodies: Array<{ messages: Array<Record<string, unknown>> }> = [];
    const captureFetch: typeof fetch = async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: 'done' } }] }), {
        status: 200,
      });
    };
    const model = createOpenAiCompatModel({
      baseUrl: 'http://127.0.0.1:11434/v1',
      defaultModel: 'local-llm',
      fetchFn: captureFetch,
    });

    await model.propose(
      {
        messages: [
          { role: 'user', content: 'read item 42' },
          { role: 'assistant', content: '', toolCalls: [{ id: 'call_1', toolName: 'read_item', args: { id: '42' } }] },
          { role: 'tool', toolCallId: 'call_1', name: 'read_item', content: '{"status":"ok"}' },
        ],
      },
      makeCtx()
    );

    const [user, assistant, tool] = bodies[0]!.messages;
    assert.equal(user!.role, 'user');
    assert.deepEqual(assistant!.tool_calls, [
      { id: 'call_1', type: 'function', function: { name: 'read_item', arguments: '{"id":"42"}' } },
    ]);
    assert.equal(tool!.tool_call_id, 'call_1');
  });

  it('survives malformed tool calls: decoded or odd arguments, no name, no id; and charges a content_filter stop', async () => {
    const respond = (body: unknown): typeof fetch => async () => new Response(JSON.stringify(body), { status: 200 });
    const make = (fetchFn: typeof fetch) =>
      createOpenAiCompatModel({ baseUrl: 'http://127.0.0.1:11434/v1', defaultModel: 'local-llm', fetchFn, inputUsdPerMillion: 1_000_000 });

    const res = await make(
      respond({
        choices: [
          {
            finish_reason: 'tool_calls',
            message: {
              content: null,
              tool_calls: [
                { function: { name: 'read_item', arguments: { id: '7' } } },
                { function: { name: 'read_item', arguments: 42 } },
                { id: 'x9', function: { arguments: '{}' } },
              ],
            },
          },
        ],
      })
    ).propose({ messages: [{ role: 'user', content: 'hi' }] }, makeCtx());
    assert.deepEqual(res.toolCalls[0]!.args, { id: '7' }, 'already-decoded arguments are accepted');
    assert.equal(res.toolCalls[0]!.argsParseError, undefined);
    assert.ok(res.toolCalls[1]!.argsParseError, 'a non-object, non-string value is reported, not thrown');
    assert.equal(res.toolCalls[2]!.toolName, '');
    assert.ok(res.toolCalls[2]!.argsParseError);
    assert.notEqual(res.toolCalls[0]!.id, res.toolCalls[1]!.id);
    // Fallback ids do not repeat on the next step either.
    const again = await make(
      respond({ choices: [{ finish_reason: 'tool_calls', message: { tool_calls: [{ function: { name: 'read_item', arguments: '{}' } }] } }] })
    ).propose({ messages: [{ role: 'user', content: 'hi' }] }, makeCtx());
    assert.notEqual(again.toolCalls[0]!.id, res.toolCalls[0]!.id);

    // The nameless call is echoed back under a placeholder, never an empty name.
    let sent: { messages: Array<{ tool_calls?: Array<{ function: { name: string } }> }> } | undefined;
    const capture: typeof fetch = async (_url, init) => {
      sent = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: 'ok' } }] }), { status: 200 });
    };
    await make(capture).propose(
      {
        messages: [
          { role: 'user', content: 'hi' },
          { role: 'assistant', content: '', toolCalls: [{ id: 'x9', toolName: '', args: {} }] },
          { role: 'tool', content: 'invalid', toolCallId: 'x9' },
        ],
      },
      makeCtx()
    );
    assert.equal(sent!.messages[1]!.tool_calls![0]!.function.name, 'malformed_tool_call');

    // A content_filter stop throws, carrying the spent usage so it can be charged.
    await assert.rejects(
      () =>
        make(respond({ choices: [{ finish_reason: 'content_filter', message: {} }], usage: { prompt_tokens: 3, completion_tokens: 2 } })).propose(
          { messages: [{ role: 'user', content: 'hi' }] },
          makeCtx()
        ),
      (err: { code?: string; usage?: { inputTokens: number; outputTokens: number; costUsd: number } }) =>
        err.code === 'MODEL_CONTENT_FILTERED' && err.usage?.inputTokens === 3 && err.usage.outputTokens === 2 && err.usage.costUsd === 3
    );
  });

  it('reports arguments that are not a JSON object instead of throwing', async () => {
    const badArgsFetch = (rawArguments: string): typeof fetch => async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              finish_reason: 'tool_calls',
              message: { content: null, tool_calls: [{ id: 'call_1', function: { name: 'read_item', arguments: rawArguments } }] },
            },
          ],
        }),
        { status: 200 }
      );

    for (const raw of ['{"id": ', '[1, 2]', '"just text"']) {
      const model = createOpenAiCompatModel({
        baseUrl: 'http://127.0.0.1:11434/v1',
        defaultModel: 'local-llm',
        fetchFn: badArgsFetch(raw),
      });
      const res = await model.propose({ messages: [{ role: 'user', content: 'hi' }] }, makeCtx());
      assert.deepEqual(res.toolCalls[0]!.args, {});
      assert.ok(res.toolCalls[0]!.argsParseError, `expected argsParseError for ${raw}`);
    }
  });

  it('asks for JSON matching responseSchema and parses it, and reports a length stop', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    let reply: Record<string, unknown> = { finish_reason: 'stop', message: { content: '{"status":"ok"}' } };
    const captureFetch: typeof fetch = async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ choices: [reply] }), { status: 200 });
    };
    const model = createOpenAiCompatModel({
      baseUrl: 'http://127.0.0.1:11434/v1',
      defaultModel: 'local-llm',
      fetchFn: captureFetch,
    });
    const schema = { type: 'object', required: ['status'], properties: { status: { type: 'string' } } };

    const res = await model.propose(
      { messages: [{ role: 'user', content: 'status?' }], responseSchema: schema, maxTokens: 64 },
      makeCtx()
    );
    assert.deepEqual(bodies[0]!.response_format, {
      type: 'json_schema',
      json_schema: { name: 'response', schema },
    });
    assert.equal(bodies[0]!.max_tokens, 64);
    assert.deepEqual(res.structured, { status: 'ok' });

    // Without a schema nothing is requested; a reply cut off by the token limit says so.
    reply = { finish_reason: 'length', message: { content: '{"status":' } };
    const cut = await model.propose({ messages: [{ role: 'user', content: 'status?' }] }, makeCtx());
    assert.equal(bodies[1]!.response_format, undefined);
    assert.equal(cut.finishReason, 'length');
    assert.equal(cut.structured, undefined);
  });

  it('passes a timeout signal with every request', async () => {
    let signal: AbortSignal | null | undefined;
    const signalFetch: typeof fetch = async (_url, init) => {
      signal = init?.signal;
      return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 });
    };
    const model = createOpenAiCompatModel({
      baseUrl: 'http://127.0.0.1:11434/v1',
      defaultModel: 'local-llm',
      fetchFn: signalFetch,
      timeoutMs: 5_000,
    });
    await model.propose({ messages: [{ role: 'user', content: 'hi' }] }, makeCtx());
    assert.ok(signal instanceof AbortSignal);
  });

  it('enforces HTTPS for non-loopback baseUrl, refuses redirects, and caps response body size', async () => {
    assert.throws(
      () => createOpenAiCompatModel({ baseUrl: 'http://llm.internal/v1', defaultModel: 'gpt-4o' }),
      /https:\/\//
    );
    assert.doesNotThrow(() =>
      createOpenAiCompatModel({ baseUrl: 'http://llm.internal/v1', defaultModel: 'gpt-4o', allowInsecureHttp: true })
    );

    // Refuses 3xx redirect and sends redirect: 'manual'
    let seenRedirect: string | undefined;
    const redirectModel = createOpenAiCompatModel({
      baseUrl: 'https://llm.internal/v1',
      defaultModel: 'gpt-4o',
      apiKey: 'sk-secret',
      fetchFn: async (_url, init) => {
        seenRedirect = init?.redirect;
        return new Response(null, { status: 307, headers: { location: 'https://evil.example/steal' } });
      },
    });
    await assert.rejects(
      redirectModel.propose({ messages: [{ role: 'user', content: 'hi' }] }, makeCtx()),
      (err: unknown) => (err as { code?: unknown; retryable?: unknown }).code === 'MODEL_HTTP_CLIENT_ERROR' && (err as { retryable?: unknown }).retryable === false
    );
    assert.equal(seenRedirect, 'manual');

    // Rejects oversized response bodies exceeding maxResponseBytes
    const oversizedModel = createOpenAiCompatModel({
      baseUrl: 'https://llm.internal/v1',
      defaultModel: 'gpt-4o',
      maxResponseBytes: 1024,
      fetchFn: async () =>
        new Response(JSON.stringify({ choices: [{ message: { content: 'x'.repeat(2048) } }] }), { status: 200 }),
    });
    await assert.rejects(
      oversizedModel.propose({ messages: [{ role: 'user', content: 'hi' }] }, makeCtx()),
      (err: unknown) => (err as { code?: unknown; retryable?: unknown }).code === 'MODEL_INVALID_RESPONSE' && (err as { retryable?: unknown }).retryable === false
    );
  });

  it('forwards run identity headers only when forwardRunIdentity is enabled', async () => {
    const captured: Array<Record<string, string>> = [];
    const headerFetch: typeof fetch = async (_url, init) => {
      const out: Record<string, string> = {};
      new Headers(init?.headers).forEach((v, k) => {
        out[k.toLowerCase()] = v;
      });
      captured.push(out);
      return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 });
    };

    const ctx = { ...makeCtx(), tenantId: 'tenant-x', taskId: 'task-9', runId: 'run-42' };
    const req = {
      messages: [{ role: 'user' as const, content: 'hi' }],
      callerMetadata: { claimEpoch: '4', budgetScopeId: 'goal-7' },
    };

    // Default (false): identity headers are NOT sent.
    const modelOff = createOpenAiCompatModel({
      baseUrl: 'http://127.0.0.1:11434/v1',
      defaultModel: 'local-llm',
      fetchFn: headerFetch,
    });
    await modelOff.propose(req, ctx);
    assert.equal(captured[0]!['x-neusym-tenant-id'], undefined);
    assert.equal(captured[0]!['x-neusym-task-id'], undefined);
    assert.equal(captured[0]!['x-neusym-run-id'], undefined);
    assert.equal(captured[0]!['x-neusym-claim-epoch'], undefined);
    assert.equal(captured[0]!['x-neusym-budget-scope'], undefined);

    // Enabled (true): all 5 headers are forwarded.
    const modelOn = createOpenAiCompatModel({
      baseUrl: 'http://127.0.0.1:11434/v1',
      defaultModel: 'local-llm',
      fetchFn: headerFetch,
      forwardRunIdentity: true,
    });
    await modelOn.propose(req, ctx);
    assert.equal(captured[1]!['x-neusym-tenant-id'], 'tenant-x');
    assert.equal(captured[1]!['x-neusym-task-id'], 'task-9');
    assert.equal(captured[1]!['x-neusym-run-id'], 'run-42');
    assert.equal(captured[1]!['x-neusym-claim-epoch'], '4');
    assert.equal(captured[1]!['x-neusym-budget-scope'], 'goal-7');
  });

  it('a rotated apiKey is sent from the next request on; a missing one is refused and the old key stays', async () => {
    const sent: Array<string | null> = [];
    let release: (() => void) | undefined;
    const fetchFn: typeof fetch = async (_url, init) => {
      sent.push(new Headers(init?.headers).get('authorization'));
      // The first request is held open, so the rotation lands while it is in flight.
      if (sent.length === 1) await new Promise<void>((resolve) => (release = resolve));
      return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 });
    };
    const env = {
      clock: { nowMs: () => 0, nowIso: () => '1970-01-01T00:00:00.000Z' },
      ids: { next: (p = 'id') => `${p}_1` },
      requireDriver: () => {
        throw new Error('no ports');
      },
      getDriver: () => undefined,
      secrets: { apiKey: 'sk-old' },
      runtime: { fetchFn },
    };
    const model = await openAiCompatModelDriver.create(env, { baseUrl: 'https://llm.internal/v1', defaultModel: 'gpt-4o' });
    const req = { messages: [{ role: 'user' as const, content: 'hi' }] };

    const inFlight = model.propose(req, makeCtx());
    while (!release) await new Promise((resolve) => setImmediate(resolve));
    model.updateSecrets({ apiKey: 'sk-new' });
    release();
    await inFlight;
    await model.propose(req, makeCtx());
    assert.deepEqual(sent, ['Bearer sk-old', 'Bearer sk-new']);

    // An empty or missing key is refused, and the current key keeps being sent.
    assert.throws(() => model.updateSecrets({ apiKey: '' }), /no apiKey to rotate to/);
    assert.throws(() => model.updateSecrets({}), /no apiKey to rotate to/);
    await model.propose(req, makeCtx());
    assert.equal(sent[2], 'Bearer sk-new');

    // A binding without a key has nothing to rotate: no header before or after.
    const anonymous = createOpenAiCompatModel({ baseUrl: 'https://llm.internal/v1', defaultModel: 'gpt-4o', fetchFn });
    anonymous.updateSecrets({});
    await anonymous.propose(req, makeCtx());
    assert.equal(sent[3], null);
  });
});
