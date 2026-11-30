import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildModelDescriptor,
  lookupModelCatalog,
  lookupModelPricing,
  MODEL_CATALOG,
  modelErrorCodeOf,
  pricingToPerToken,
  resolveModelPricing,
} from '../src/index.js';

describe('@neusym/contract-model catalog', () => {
  it('contract review #10: a dated or tagged snapshot resolves to its model, a sibling model does not', () => {
    for (const [id, base] of [
      ['gpt-4o-2024-11-20', 'gpt-4o'],
      ['openai/gpt-4o-2024-11-20', 'gpt-4o'],
      ['gpt-4.1-2025-04-14', 'gpt-4.1'],
      ['claude-sonnet-4-20250514', 'claude-sonnet-4'],
      ['anthropic/claude-sonnet-4-20250514', 'claude-sonnet-4'],
      ['claude-opus-4-5@20251101', 'claude-opus-4-5'],
      ['gpt-4-0613', undefined],
      ['GPT-4O', 'gpt-4o'],
    ] as const) {
      const expected = base === undefined ? undefined : MODEL_CATALOG[base];
      assert.equal(lookupModelCatalog(id), expected, id);
    }

    for (const sibling of ['gpt-5-pro', 'gpt-5.2-pro', 'o3-pro', 'o3-deep-research', 'gpt-4o-audio-preview', 'gpt-4o-realtime-preview', 'gpt-5-codex', 'o3-mini-high', 'claude-opus-4-9']) {
      assert.equal(lookupModelCatalog(sibling), undefined, `${sibling} must not take a relative's price`);
      assert.equal(resolveModelPricing(sibling).source, 'unknown', sibling);
    }
  });

  it('contract review #10: a configured rate covers its snapshots, never a sibling model', () => {
    const cfg = { modelPricing: { 'gpt-5': { inputUsdPerMillion: 1.25, outputUsdPerMillion: 10 } } };
    assert.equal(resolveModelPricing('gpt-5-2025-08-07', cfg).source, 'configured');
    assert.equal(resolveModelPricing('gpt-5-nano', cfg).inputUsdPerMillion, 0.05);
    assert.equal(resolveModelPricing('gpt-5-nano', cfg).source, 'catalog');
    assert.equal(resolveModelPricing('gpt-5-pro', cfg).source, 'unknown');

    const local = { modelPricing: { 'my-local': { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } } };
    assert.equal(resolveModelPricing('my-local', local).source, 'configured');
    assert.equal(resolveModelPricing('my-local-big', local).source, 'unknown');
  });

  it('contract review #11: Claude list prices are current', () => {
    const price = (id: string) => {
      const p = resolveModelPricing(id);
      return [p.source, p.inputUsdPerMillion, p.outputUsdPerMillion, p.cachedInputUsdPerMillion];
    };
    assert.deepEqual(price('claude-haiku-4-5'), ['catalog', 1, 5, 0.1]);
    assert.deepEqual(price('claude-opus-4-6'), ['catalog', 5, 25, 0.5]);
    assert.deepEqual(price('claude-opus-4-8'), ['catalog', 5, 25, 0.5]);
    assert.deepEqual(price('claude-opus-5-5'), ['catalog', 4, 20, 0.2]);
    assert.deepEqual(price('anthropic/claude-sonnet-5-5'), ['catalog', 2, 10, 0.1]);
    assert.deepEqual(price('claude-fable-5-2'), ['catalog', 8, 40, 0.2]);
    assert.deepEqual(price('claude-opus-4'), ['catalog', 15, 75, 1.5]);
    assert.equal(lookupModelCatalog('claude-opus-4-7')?.capabilities.supportsTemperature, false);
    assert.equal(lookupModelCatalog('claude-opus-4-7')?.contextWindow, 1_000_000);
  });

  it('contract review #12: prototype names are no model, and bad configured rates are no price', () => {
    for (const id of ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'valueOf']) {
      assert.equal(lookupModelCatalog(id), undefined, id);
      assert.equal(lookupModelPricing(id), undefined, id);
      const withMap = resolveModelPricing(id, { modelPricing: { 'gpt-4o': { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } } });
      assert.equal(withMap.source, 'unknown', id);
      assert.equal(pricingToPerToken(withMap), undefined, id);
      assert.deepEqual(buildModelDescriptor(id), { modelId: id });
    }

    for (const bad of [
      { inputUsdPerMillion: Number.NaN, outputUsdPerMillion: 1 },
      { inputUsdPerMillion: -1, outputUsdPerMillion: 1 },
      { inputUsdPerMillion: 1, outputUsdPerMillion: Number.POSITIVE_INFINITY },
      { inputUsdPerMillion: 1, outputUsdPerMillion: 1, cachedInputUsdPerMillion: -0.5 },
      { inputUsdPerMillion: '1' as unknown as number, outputUsdPerMillion: 1 },
    ]) {
      const resolved = resolveModelPricing('my-model', { modelPricing: { 'my-model': bad } });
      assert.equal(resolved.source, 'unknown', JSON.stringify(bad));
    }
    assert.equal(resolveModelPricing('gpt-4o', { inputUsdPerMillion: Number.NaN, outputUsdPerMillion: Number.NaN }).source, 'catalog');
  });

  it('contract review #12: catalog entries are frozen', () => {
    const entry = MODEL_CATALOG['gpt-4o']!;
    assert.ok(Object.isFrozen(MODEL_CATALOG));
    assert.ok(Object.isFrozen(entry));
    assert.ok(Object.isFrozen(entry.pricing));
    assert.ok(Object.isFrozen(entry.capabilities));
    assert.throws(() => {
      (entry.pricing as { inputUsdPerMillion: number }).inputUsdPerMillion = 0;
    });
  });

  it('carries the cached-input rate into per-token prices', () => {
    assert.deepEqual(pricingToPerToken(resolveModelPricing('gpt-4o')), {
      inputUsdPerToken: 2.5 / 1_000_000,
      outputUsdPerToken: 10 / 1_000_000,
      cachedInputUsdPerToken: 1.25 / 1_000_000,
    });
  });

  it('contract review #13: error codes outside the MODEL_* vocabulary become MODEL_CALL_FAILED', () => {
    const coded = (code: unknown) => Object.assign(new Error('x'), { code });
    assert.equal(modelErrorCodeOf(coded('MODEL_RATE_LIMITED')), 'MODEL_RATE_LIMITED');
    assert.equal(modelErrorCodeOf(coded('MODEL_SOMETHING_NEW_2')), 'MODEL_SOMETHING_NEW_2');
    assert.equal(modelErrorCodeOf(coded('ECONNRESET')), 'MODEL_CALL_FAILED');
    assert.equal(modelErrorCodeOf(coded('context_length_exceeded')), 'MODEL_CALL_FAILED');
    assert.equal(modelErrorCodeOf(coded('MODEL_')), 'MODEL_CALL_FAILED');
    assert.equal(modelErrorCodeOf(coded(42)), 'MODEL_CALL_FAILED');
    assert.equal(modelErrorCodeOf(Object.assign(new Error('t'), { name: 'TimeoutError' })), 'MODEL_TIMEOUT');
    // A DOMException's numeric `code` is not a MODEL_* code; its name still marks a timeout.
    assert.equal(modelErrorCodeOf(new DOMException('aborted', 'AbortError')), 'MODEL_TIMEOUT');
    assert.equal(modelErrorCodeOf('plain string'), 'MODEL_CALL_FAILED');
  });
});
