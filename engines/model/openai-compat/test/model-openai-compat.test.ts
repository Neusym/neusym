import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildModelContractCases } from '@nsym/contract-model';
import type { RuntimeContext } from '@nsym/sdk';
import { createOpenAiCompatModel } from '../src/index.js';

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

describe('@nsym/engine-model-openai-compat (contract suite with stub fetch)', () => {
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
});
