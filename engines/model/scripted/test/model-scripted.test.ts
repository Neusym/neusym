import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildModelContractCases } from '@neusym/contract-model';
import type { RuntimeContext } from '@neusym/sdk';
import { createScriptedModel } from '../src/index.js';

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

describe('@neusym/engine-model-scripted (contract suite)', () => {
  const cases = buildModelContractCases(() => ({
    model: createScriptedModel({
      turns: [{ text: 'Looks clean', toolCalls: [] }],
    }),
    ctx: makeCtx(),
  }));

  for (const c of cases) {
    it(c.name, () => c.run());
  }

  it('says what its tokens cost only when it is told, for every model or per model', async () => {
    const ctx = makeCtx();
    assert.equal(await createScriptedModel().pricing(ctx), undefined);
    const prices = { inputUsdPerToken: 0.000001, outputUsdPerToken: 0.000004 };
    assert.deepEqual(await createScriptedModel({ prices }).pricing(ctx, 'any-model'), prices);
    const perModel = createScriptedModel({ prices: (modelId) => (modelId === 'priced' ? prices : undefined) });
    assert.deepEqual(await perModel.pricing(ctx, 'priced'), prices);
    assert.equal(await perModel.pricing(ctx), undefined);
  });

  it('replays tool-call proposals deterministically and records call history', async () => {
    const model = createScriptedModel({
      turns: [
        { toolCalls: [{ id: 'tc-1', toolName: 'read_item', args: { id: '42' } }] },
        { text: 'Done', structured: { ok: true } },
      ],
    });
    const ctx = makeCtx();

    const r1 = await model.propose({ messages: [{ role: 'user', content: 'start' }] }, ctx);
    assert.equal(r1.finishReason, 'tool_calls');
    assert.equal(r1.toolCalls[0]!.toolName, 'read_item');

    const r2 = await model.propose({ messages: [{ role: 'tool', content: '{}', toolCallId: 'tc-1' }] }, ctx);
    assert.equal(r2.finishReason, 'stop');
    assert.deepEqual(r2.structured, { ok: true });
    assert.equal(model.getCalls().length, 2);

    await assert.rejects(
      () => model.propose({ messages: [{ role: 'user', content: 'extra' }] }, ctx),
      /exhausted/i
    );
  });

  it('handles non-cloneable AbortSignal on requests and supports describeModel', async () => {
    const ac = new AbortController();
    const model = createScriptedModel({
      turns: [{ text: 'ok' }],
      descriptors: {
        modelId: 'scripted-v1',
        provider: 'scripted',
        contextWindow: 32_000,
        capabilities: { supportsToolsWithJsonSchema: false },
      },
    });
    const ctx = makeCtx();
    const res = await model.propose({ messages: [{ role: 'user', content: 'hi' }], signal: ac.signal }, ctx);
    assert.equal(res.text, 'ok');
    assert.equal(model.getCalls().length, 1);
    const desc = await model.describeModel(ctx);
    assert.equal(desc?.contextWindow, 32_000);
    assert.equal(desc?.capabilities?.supportsToolsWithJsonSchema, false);
  });
});
