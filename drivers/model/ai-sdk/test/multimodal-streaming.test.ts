import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type {
  LanguageModelV4,
  LanguageModelV4CallOptions,
  LanguageModelV4StreamPart,
} from '@ai-sdk/provider';
import { isModelError, type ModelStreamChunk } from '@neusym/contract-model';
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

function streamFrom(parts: readonly LanguageModelV4StreamPart[]): ReadableStream<LanguageModelV4StreamPart> {
  return new ReadableStream<LanguageModelV4StreamPart>({
    start(controller) {
      for (const p of parts) controller.enqueue(p);
      controller.close();
    },
  });
}

describe('@neusym/driver-model-ai-sdk multimodal and streaming (R1-5A)', () => {
  it('translates user multimodal file parts to LanguageModelV4FilePart and rejects unresolved blob parts', () => {
    const pdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46]);
    const prompt = toV4Prompt([
      {
        role: 'user',
        content: 'Inspect invoice',
        parts: [
          { type: 'text', text: 'Inspect invoice' },
          { type: 'file', mediaType: 'application/pdf', data: pdfBytes, filename: 'inv-42.pdf' },
        ],
      },
    ]);
    assert.equal(prompt.length, 1);
    assert.equal(prompt[0]!.role, 'user');
    const content = prompt[0]!.content;
    assert.equal(content.length, 2);
    assert.deepEqual(content[0], { type: 'text', text: 'Inspect invoice' });
    assert.deepEqual(content[1], {
      type: 'file',
      mediaType: 'application/pdf',
      filename: 'inv-42.pdf',
      data: { type: 'data', data: pdfBytes },
    });

    assert.throws(
      () =>
        toV4Prompt([
          {
            role: 'user',
            content: 'Unresolved',
            parts: [{ type: 'blob', sha256: 'a'.repeat(64), mediaType: 'image/png' }],
          },
        ]),
      (err: unknown) => isModelError(err) && err.code === 'MODEL_HTTP_CLIENT_ERROR'
    );
  });

  it('streams text, reasoning, and tool-call deltas via doStream and assembles the full ModelResponse', async () => {
    let seenOptions: LanguageModelV4CallOptions | undefined;
    const chunks: ModelStreamChunk[] = [];
    const model = createAiSdkModel({
      defaultModel: 'anthropic/claude-sonnet-4',
      resolveModel: (): LanguageModelV4 => ({
        specificationVersion: 'v4',
        provider: 'anthropic',
        modelId: 'claude-sonnet-4',
        supportedUrls: {},
        doGenerate: async () => {
          throw new Error('doGenerate should not be called when onStreamChunk is provided');
        },
        doStream: async (options) => {
          seenOptions = options;
          return {
            response: { headers: { 'x-request-id': 'req-stream-1' } },
            stream: streamFrom([
              { type: 'response-metadata', id: 'resp-1', modelId: 'claude-sonnet-4-20250514' },
              { type: 'reasoning-delta', id: 'r1', delta: 'Checking fields...' },
              { type: 'text-delta', id: 't1', delta: 'Total is ' },
              { type: 'text-delta', id: 't1', delta: '$42.00' },
              { type: 'tool-input-start', id: 'tc-1', toolName: 'lookup_invoice' },
              { type: 'tool-input-delta', id: 'tc-1', delta: '{"id":' },
              { type: 'tool-input-delta', id: 'tc-1', delta: '"inv-42"}' },
              {
                type: 'finish',
                finishReason: { unified: 'tool-calls', raw: 'tool_use' },
                usage: {
                  inputTokens: { total: 120, noCache: 100, cacheRead: 20, cacheWrite: 0 },
                  outputTokens: { total: 35, text: 25, reasoning: 10 },
                },
              },
            ]),
          };
        },
      }),
    });

    const response = await model.propose(
      {
        messages: [{ role: 'user', content: 'Check invoice' }],
        onStreamChunk: (c) => chunks.push(c),
      },
      makeCtx()
    );

    assert.ok(seenOptions);
    assert.equal(response.modelId, 'claude-sonnet-4-20250514');
    assert.equal(response.requestId, 'resp-1');
    assert.equal(response.reasoning, 'Checking fields...');
    assert.equal(response.text, 'Total is $42.00');
    assert.equal(response.finishReason, 'tool_calls');
    assert.deepEqual(response.toolCalls, [{ id: 'tc-1', toolName: 'lookup_invoice', args: { id: 'inv-42' } }]);
    assert.equal(response.usage.inputTokens, 120);
    assert.equal(response.usage.outputTokens, 35);
    assert.equal(response.usage.cachedInputTokens, 20);
    assert.equal(response.usage.reasoningTokens, 10);
    assert.deepEqual(chunks, [
      { type: 'reasoning_delta', delta: 'Checking fields...' },
      { type: 'text_delta', delta: 'Total is ' },
      { type: 'text_delta', delta: '$42.00' },
      { type: 'tool_call_delta', id: 'tc-1', toolName: 'lookup_invoice', argumentsDelta: '{"id":' },
      { type: 'tool_call_delta', id: 'tc-1', toolName: 'lookup_invoice', argumentsDelta: '"inv-42"}' },
    ]);
  });

  it('throws MODEL_CONTENT_FILTERED with spent usage when a stream ends in content-filter', async () => {
    const model = createAiSdkModel({
      defaultModel: 'openai/gpt-4.1-mini',
      resolveModel: (): LanguageModelV4 => ({
        specificationVersion: 'v4',
        provider: 'openai',
        modelId: 'gpt-4.1-mini',
        supportedUrls: {},
        doGenerate: async () => {
          throw new Error('unused');
        },
        doStream: async () => ({
          stream: streamFrom([
            { type: 'text-delta', id: 't1', delta: 'partial' },
            {
              type: 'finish',
              finishReason: { unified: 'content-filter', raw: 'content_filter' },
              usage: {
                inputTokens: { total: 50, noCache: 50, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 5, text: 5, reasoning: 0 },
              },
            },
          ]),
        }),
      }),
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
      (err: unknown) =>
        isModelError(err) &&
        err.code === 'MODEL_CONTENT_FILTERED' &&
        err.usage?.inputTokens === 50 &&
        err.usage?.outputTokens === 5
    );
  });

  it('cancels the provider stream when it stops reading early on an error part', async () => {
    let cancelled = false;
    const model = createAiSdkModel({
      defaultModel: 'anthropic/claude-sonnet-4',
      resolveModel: (): LanguageModelV4 => ({
        specificationVersion: 'v4',
        provider: 'anthropic',
        modelId: 'claude-sonnet-4',
        supportedUrls: {},
        doGenerate: async () => {
          throw new Error('not used');
        },
        doStream: async () => {
          let sent = 0;
          return {
            stream: new ReadableStream<LanguageModelV4StreamPart>({
              pull(controller) {
                sent++;
                if (sent === 1) controller.enqueue({ type: 'text-delta', id: 't1', delta: 'partial' });
                else if (sent === 2) controller.enqueue({ type: 'error', error: new Error('overloaded') });
                else controller.enqueue({ type: 'text-delta', id: 't1', delta: 'more' });
              },
              cancel() {
                cancelled = true;
              },
            }),
          };
        },
      }),
    });
    await assert.rejects(
      () => model.propose({ messages: [{ role: 'user', content: 'hi' }], onStreamChunk: () => {} }, makeCtx()),
      (err: unknown) => isModelError(err) && /overloaded/.test(err.message)
    );
    assert.equal(cancelled, true, 'the provider stream was left open');
  });
});
