import assert from 'node:assert/strict';
import { createServer, type ServerResponse } from 'node:http';
import { describe, it } from 'node:test';
import { isModelError, type ModelStreamChunk } from '@neusym/contract-model';
import type { RuntimeContext } from '@neusym/sdk';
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

function sseResponse(frames: readonly string[], status = 200): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) {
        controller.enqueue(encoder.encode(frame));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status,
    headers: { 'content-type': 'text/event-stream', 'x-request-id': 'req-sse-1' },
  });
}

describe('@neusym/driver-model-openai-compat multimodal and streaming (R1-5A)', () => {
  it('encodes multimodal image and PDF file parts and refuses unresolved blob parts', async () => {
    let sentBody: Record<string, unknown> | undefined;
    const model = createOpenAiCompatModel({
      baseUrl: 'https://api.example.test/v1',
      defaultModel: 'gpt-4.1-mini',
      fetchFn: async (_url, init) => {
        sentBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            model: 'gpt-4.1-mini',
            choices: [{ finish_reason: 'stop', message: { content: 'ok' } }],
            usage: { prompt_tokens: 10, completion_tokens: 2 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      },
    });

    await model.propose(
      {
        messages: [
          {
            role: 'user',
            content: 'Review attachments',
            parts: [
              { type: 'text', text: 'Review attachments' },
              { type: 'file', mediaType: 'image/png', data: new Uint8Array([1, 2, 3]), filename: 'shot.png' },
              { type: 'file', mediaType: 'application/pdf', data: new Uint8Array([0x25, 0x50]), filename: 'doc.pdf' },
            ],
          },
        ],
      },
      makeCtx()
    );

    const msgs = sentBody?.messages as Array<{ role: string; content: unknown[] }>;
    assert.equal(msgs.length, 1);
    assert.deepEqual(msgs[0]!.content, [
      { type: 'text', text: 'Review attachments' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AQID' } },
      { type: 'file', file: { filename: 'doc.pdf', file_data: 'data:application/pdf;base64,JVA=' } },
    ]);

    await assert.rejects(
      () =>
        model.propose(
          {
            messages: [
              {
                role: 'user',
                content: 'bad',
                parts: [{ type: 'blob', sha256: 'b'.repeat(64), mediaType: 'image/png' }],
              },
            ],
          },
          makeCtx()
        ),
      (err: unknown) => isModelError(err) && err.code === 'MODEL_HTTP_CLIENT_ERROR'
    );
  });

  it('parses SSE stream chunks for text, reasoning, tool calls, and usage', async () => {
    let sentBody: Record<string, unknown> | undefined;
    const chunks: ModelStreamChunk[] = [];
    const model = createOpenAiCompatModel({
      baseUrl: 'https://api.example.test/v1',
      defaultModel: 'gpt-4.1-mini',
      fetchFn: async (_url, init) => {
        sentBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return sseResponse([
          'data: {"id":"chatcmpl-1","model":"gpt-4.1-mini","choices":[{"delta":{"reasoning_content":"step 1"}}]}\n\n',
          'data: {"id":"chatcmpl-1","model":"gpt-4.1-mini","choices":[{"delta":{"content":"Hello "}}]}\n\n',
          'data: {"id":"chatcmpl-1","model":"gpt-4.1-mini","choices":[{"delta":{"content":"world"}}]}\n\n',
          'data: {"id":"chatcmpl-1","model":"gpt-4.1-mini","choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"read_doc","arguments":"{\\"id\\":"}}]}}]}\n\n',
          'data: {"id":"chatcmpl-1","model":"gpt-4.1-mini","choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"d1\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n',
          'data: {"id":"chatcmpl-1","model":"gpt-4.1-mini","choices":[],"usage":{"prompt_tokens":80,"completion_tokens":20}}\n\n',
          'data: [DONE]\n\n',
        ]);
      },
    });

    const response = await model.propose(
      {
        messages: [{ role: 'user', content: 'hi' }],
        onStreamChunk: (c) => chunks.push(c),
      },
      makeCtx()
    );

    assert.equal(sentBody?.stream, true);
    assert.deepEqual(sentBody?.stream_options, { include_usage: true });
    assert.equal(response.text, 'Hello world');
    assert.equal(response.reasoning, 'step 1');
    assert.equal(response.finishReason, 'tool_calls');
    assert.deepEqual(response.toolCalls, [{ id: 'call_1', toolName: 'read_doc', args: { id: 'd1' } }]);
    assert.equal(response.usage.inputTokens, 80);
    assert.equal(response.usage.outputTokens, 20);
    assert.equal(response.requestId, 'req-sse-1');
    assert.deepEqual(chunks, [
      { type: 'reasoning_delta', delta: 'step 1' },
      { type: 'text_delta', delta: 'Hello ' },
      { type: 'text_delta', delta: 'world' },
      { type: 'tool_call_delta', index: 0, id: 'call_1', toolName: 'read_doc', argumentsDelta: '{"id":' },
      { type: 'tool_call_delta', index: 0, id: 'call_1', toolName: 'read_doc', argumentsDelta: '"d1"}' },
    ]);
  });

  it('enforces maxResponseBytes on SSE streams', async () => {
    const bigDelta = 'x'.repeat(2048);
    const model = createOpenAiCompatModel({
      baseUrl: 'https://api.example.test/v1',
      defaultModel: 'gpt-4.1-mini',
      maxResponseBytes: 1024,
      fetchFn: async () =>
        sseResponse([
          `data: {"choices":[{"delta":{"content":"${bigDelta}"}}]}\n\n`,
          'data: [DONE]\n\n',
        ]),
    });

    await assert.rejects(
      () =>
        model.propose(
          {
            messages: [{ role: 'user', content: 'hi' }],
            onStreamChunk: () => {},
          },
          makeCtx()
        ),
      (err: unknown) => isModelError(err) && err.code === 'MODEL_INVALID_RESPONSE'
    );
  });

  it('limits a stream by the gaps between chunks, caps it at maxStreamMs, and cancels a stream it leaves early', async () => {
    const frame = (content: string) =>
      `data: ${JSON.stringify({ model: 'm', choices: [{ index: 0, delta: { content } }] })}\n\n`;
    const timers: ReturnType<typeof setInterval>[] = [];
    let earlyLeftClosed = false;
    const trickle = (res: ServerResponse, everyMs: number, count: number, end: string | undefined): void => {
      let sent = 0;
      const timer = setInterval(() => {
        if (sent < count) {
          sent++;
          res.write(frame(`p${sent} `));
          return;
        }
        clearInterval(timer);
        if (end !== undefined) res.end(end);
      }, everyMs);
      timers.push(timer);
    };
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const model = (JSON.parse(Buffer.concat(chunks).toString('utf8')) as { model: string }).model;
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        if (model === 'long') return trickle(res, 250, 12, 'data: [DONE]\n\n'); // over 3 s, never 2 s silent
        if (model === 'stall') return trickle(res, 50, 1, undefined); // one chunk, then silence
        if (model === 'forever') return trickle(res, 50, Number.MAX_SAFE_INTEGER, undefined);
        if (model === 'error-then-more') {
          res.on('close', () => {
            earlyLeftClosed = true;
          });
          res.write(`data: ${JSON.stringify({ error: { message: 'upstream overloaded' } })}\n\n`);
          return trickle(res, 50, Number.MAX_SAFE_INTEGER, undefined);
        }
        res.end('data: [DONE]\n\n');
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as { port: number }).port;
    const within = <T>(p: Promise<T>, ms: number): Promise<T> =>
      Promise.race([p, new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`still pending after ${ms}ms`)), ms).unref())]);
    try {
      const make = (timeoutMs: number, extra: { streamIdleTimeoutMs?: number; maxStreamMs?: number } = {}) =>
        createOpenAiCompatModel({ baseUrl: `http://127.0.0.1:${port}/v1`, defaultModel: 'long', timeoutMs, ...extra });
      const ask = (model: string) => ({ model, messages: [{ role: 'user' as const, content: 'hi' }], onStreamChunk: () => {} });
      const timeout = (pattern: RegExp) => (err: unknown) => isModelError(err) && err.code === 'MODEL_TIMEOUT' && pattern.test(err.message);

      // Timings leave room for a loaded machine: the stream outlasts timeoutMs, its gaps never near it.
      const long = await within(make(2_000).propose(ask('long'), makeCtx()), 8_000);
      assert.equal(long.text, 'p1 p2 p3 p4 p5 p6 p7 p8 p9 p10 p11 p12 ');

      await assert.rejects(
        within(make(5_000, { streamIdleTimeoutMs: 200 }).propose(ask('stall'), makeCtx()), 3_000),
        timeout(/sent nothing for 200ms/)
      );
      await assert.rejects(
        within(make(5_000, { streamIdleTimeoutMs: 1_000, maxStreamMs: 2_500 }).propose(ask('forever'), makeCtx()), 8_000),
        timeout(/ran past maxStreamMs \(2500ms\)/)
      );

      await assert.rejects(
        within(make(5_000).propose(ask('error-then-more'), makeCtx()), 3_000),
        (err: unknown) => isModelError(err) && /upstream overloaded/.test(err.message)
      );
      for (let i = 0; i < 40 && !earlyLeftClosed; i++) await new Promise((r) => setTimeout(r, 25));
      assert.equal(earlyLeftClosed, true, 'the stream left after the error frame was not cancelled');
    } finally {
      for (const timer of timers) clearInterval(timer);
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
