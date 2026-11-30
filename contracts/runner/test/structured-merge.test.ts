import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  checkSymbolWriteScope,
  diffExportedSymbols,
  extractExportedSymbols,
  mergeStructured3Way,
  mergeText3Way,
} from '../src/index.js';

describe('@neusym/contract-runner structured 3-way merge & exported symbol extractor', () => {
  it('merges parallel JSON object key additions and disjoint primitive array additions cleanly', () => {
    const base = JSON.stringify(
      {
        supportedCurrencies: ['USD', 'EUR'],
        taxRatesByRegion: {
          'US-NY': 0.08,
        },
        maxDiscountPct: 25,
      },
      null,
      2
    ) + '\n';

    const ours = JSON.stringify(
      {
        supportedCurrencies: ['USD', 'EUR', 'CAD'],
        taxRatesByRegion: {
          'US-NY': 0.08,
          'CA-ON': 0.13,
        },
        maxDiscountPct: 25,
      },
      null,
      2
    ) + '\n';

    const theirs = JSON.stringify(
      {
        supportedCurrencies: ['USD', 'EUR', 'AUD'],
        taxRatesByRegion: {
          'US-NY': 0.08,
          'AU-NSW': 0.1,
        },
        maxDiscountPct: 25,
      },
      null,
      2
    ) + '\n';

    // Line-based merge hits false adjacency conflict
    assert.equal(mergeText3Way(base, ours, theirs).ok, false);

    // Structured JSON 3-way merge succeeds cleanly
    const res = mergeStructured3Way('config/billing.json', base, ours, theirs);
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.strategyUsed, 'json-3way');
    const parsed = JSON.parse(res.merged) as {
      supportedCurrencies: string[];
      taxRatesByRegion: Record<string, number>;
      maxDiscountPct: number;
    };
    assert.deepEqual(parsed.supportedCurrencies, ['USD', 'EUR', 'CAD', 'AUD']);
    assert.deepEqual(parsed.taxRatesByRegion, {
      'US-NY': 0.08,
      'CA-ON': 0.13,
      'AU-NSW': 0.1,
    });
    assert.equal(parsed.maxDiscountPct, 25);
  });

  it('fails closed on conflicting JSON key values with JSON pointer entityId', () => {
    const base = '{\n  "maxDiscountPct": 25\n}\n';
    const ours = '{\n  "maxDiscountPct": 30\n}\n';
    const theirs = '{\n  "maxDiscountPct": 40\n}\n';
    const res = mergeStructured3Way('config/billing.json', base, ours, theirs);
    assert.equal(res.ok, false);
    if (res.ok) return;
    assert.equal(res.conflicts.length, 1);
    assert.equal(res.conflicts[0]?.entityId, '#/maxDiscountPct');
  });

  it('merges parallel JS/TS imports and EOF exported function additions without false adjacency conflicts', () => {
    const base = [
      "import { calculateTax } from './tax.js';",
      '',
      'export function processCheckout(subtotal) {',
      '  return calculateTax(subtotal);',
      '}',
      '',
    ].join('\n');

    const ours = [
      "import { calculateTax, roundMoney } from './tax.js';",
      "import { formatNote } from './notes.js';",
      '',
      'export function processCheckout(subtotal) {',
      '  return calculateTax(subtotal);',
      '}',
      '',
      'export function estimateCheckout(input) {',
      '  return roundMoney(input.subtotal);',
      '}',
      '',
    ].join('\n');

    const theirs = [
      "import { calculateTax, getRate } from './tax.js';",
      "import { auditOrder } from './audit.js';",
      '',
      'export function processCheckout(subtotal) {',
      '  return calculateTax(subtotal);',
      '}',
      '',
      'export function summarizeOrder(order) {',
      '  return auditOrder(order, getRate(order.region));',
      '}',
      '',
    ].join('\n');

    // Plain line-based merge conflicts at both imports and EOF
    assert.equal(mergeText3Way(base, ours, theirs).ok, false);

    // Structured JS entity merge combines imports and both new functions cleanly
    const res = mergeStructured3Way('src/services/checkout.js', base, ours, theirs);
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.strategyUsed, 'ecmascript-entity-3way');
    assert.ok(res.merged.includes("import { calculateTax, getRate, roundMoney } from './tax.js';"));
    assert.ok(res.merged.includes("import { formatNote } from './notes.js';"));
    assert.ok(res.merged.includes("import { auditOrder } from './audit.js';"));
    assert.ok(res.merged.includes('export function estimateCheckout(input)'));
    assert.ok(res.merged.includes('export function summarizeOrder(order)'));
  });

  it('fails closed when both sides edit the same function body incompatibly or add duplicate symbol names', () => {
    const base = [
      'export function compute(x) {',
      '  return x + 1;',
      '}',
      '',
    ].join('\n');
    const ours = [
      'export function compute(x) {',
      '  return x + 2;',
      '}',
      '',
    ].join('\n');
    const theirs = [
      'export function compute(x) {',
      '  return x + 3;',
      '}',
      '',
    ].join('\n');

    const conflict = mergeStructured3Way('src/math.ts', base, ours, theirs);
    assert.equal(conflict.ok, false);
    if (!conflict.ok) {
      assert.equal(conflict.conflicts[0]?.entityId, 'export:compute');
    }

    // Duplicate new entity name with different implementations
    const dupOurs = base + '\nexport function helper() { return 1; }\n';
    const dupTheirs = base + '\nexport function helper() { return 2; }\n';
    const dupConflict = mergeStructured3Way('src/math.ts', base, dupOurs, dupTheirs);
    assert.equal(dupConflict.ok, false);
    if (!dupConflict.ok) {
      assert.equal(dupConflict.conflicts[0]?.entityId, 'export:helper');
    }
  });

  it('extracts exported symbol signatures (including static return object keys) and diffs semantic drift', () => {
    const before = [
      'export function calculateDiscount(subtotal, options) {',
      '  const effectivePct = options.pct ?? 0;',
      '  const discountAmount = subtotal * (effectivePct / 100);',
      '  return { effectivePct, discountAmount };',
      '}',
      '',
      'export const VERSION = 1;',
      '',
    ].join('\n');

    const after = [
      'export function calculateDiscount(subtotal, options) {',
      '  const effectivePct = options.pct ?? 0;',
      '  const discountTotal = subtotal * (effectivePct / 100);',
      '  return { effectivePct, discountTotal };',
      '}',
      '',
      'export const VERSION = 1;',
      '',
      'export function newHelper(a, b) {',
      '  return a + b;',
      '}',
      '',
    ].join('\n');

    const symbolsBefore = extractExportedSymbols('src/domain/discount.js', before);
    assert.equal(symbolsBefore.length, 2);
    const fnBefore = symbolsBefore.find((s) => s.name === 'calculateDiscount');
    assert.equal(fnBefore?.kind, 'function');
    assert.equal(fnBefore?.signature, '(subtotal, options) => {discountAmount,effectivePct}');

    const diffs = diffExportedSymbols('src/domain/discount.js', before, after);
    const changed = diffs.find((d) => d.name === 'calculateDiscount');
    assert.equal(changed?.change, 'signature_changed');
    assert.equal(changed?.beforeSignature, '(subtotal, options) => {discountAmount,effectivePct}');
    assert.equal(changed?.afterSignature, '(subtotal, options) => {discountTotal,effectivePct}');

    const added = diffs.find((d) => d.name === 'newHelper');
    assert.equal(added?.change, 'added');
    assert.equal(added?.afterSignature, '(a, b)');
  });

  it('checkSymbolWriteScope fails closed on non-exported helper edits, file deletions, top-level side effects, and unsupported extensions', () => {
    const base = [
      "import { a } from './dep.js';",
      '',
      'function internalHelper(x) {',
      '  return x + 1;',
      '}',
      '',
      'export function alpha(x) {',
      '  return internalHelper(x);',
      '}',
      '',
      'export function beta(y) {',
      '  return y * 2;',
      '}',
      '',
    ].join('\n');

    // 1. Editing only leased symbol alpha (plus additive import) is allowed
    const cleanAlpha = base
      .replace("import { a } from './dep.js';", "import { a, b } from './dep.js';")
      .replace('return internalHelper(x);', 'return internalHelper(x) + b;');
    assert.deepEqual(checkSymbolWriteScope('src/mod.js', base, cleanAlpha, new Set(['alpha'])), []);

    // 2. Editing non-exported internalHelper MUST violate symbol-write lease on alpha
    const touchedHelper = base.replace('return x + 1;', 'return x + 99;');
    assert.deepEqual(checkSymbolWriteScope('src/mod.js', base, touchedHelper, new Set(['alpha'])), [
      'src/mod.js#internalHelper',
    ]);

    // 3. Adding top-level side-effect statement MUST violate symbol-write lease
    const touchedTopLevel = `${base}console.log('side effect');\n`;
    assert.deepEqual(checkSymbolWriteScope('src/mod.js', base, touchedTopLevel, new Set(['alpha'])), [
      'src/mod.js#<top-level>',
    ]);

    // 4. Deleting a leased file or editing unsupported file extension fails closed
    assert.deepEqual(checkSymbolWriteScope('src/mod.js', base, '', new Set(['alpha']), { deleted: true }), [
      'src/mod.js#<deleted>',
    ]);
    assert.deepEqual(checkSymbolWriteScope('notes.md', 'a', 'b', new Set(['alpha'])), [
      'notes.md#<unsupported-language>',
    ]);
  });
});
