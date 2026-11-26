import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { calculateDiscount } from '../src/domain/discount.js';
import { assertSupportedCurrency, roundCurrency, sumLineItems } from '../src/domain/money.js';
import { calculateTax } from '../src/domain/tax.js';

describe('domain/money, discount, tax', () => {
  it('rounds floating-point sums and currency amounts accurately to 2 decimal places', () => {
    assert.equal(roundCurrency(51.059500000000004), 51.06);
    assert.equal(roundCurrency(1.005), 1.01);
    const subtotal = sumLineItems([
      { sku: 'A', unitPrice: 19.99, qty: 3 },
      { sku: 'B', unitPrice: 0.1, qty: 1 },
    ]);
    assert.equal(subtotal, 60.07);
  });

  it('rejects unsupported currencies outside config/billing.json', () => {
    assert.equal(assertSupportedCurrency('usd'), 'USD');
    assert.equal(assertSupportedCurrency('EUR'), 'EUR');
    assert.throws(() => assertSupportedCurrency('JPY'), RangeError);
    assert.throws(() => assertSupportedCurrency('BTC'), RangeError);
  });

  it('validates discount ranges and caps combined coupon + loyalty discount at 50%', () => {
    assert.throws(() => calculateDiscount(100, { couponPct: -5 }), RangeError);
    assert.throws(() => calculateDiscount(100, { loyaltyPct: 120 }), RangeError);
    const stacked = calculateDiscount(200, { couponPct: 40, loyaltyPct: 25 });
    assert.equal(stacked.effectivePct, 50);
    assert.equal(stacked.discountAmount, 100);
    assert.equal(stacked.discountedSubtotal, 100);
  });

  it('calculates regional tax and rejects unknown regions', () => {
    const ca = calculateTax(100, 'US-CA');
    assert.equal(ca.taxAmount, 8.25);
    assert.throws(() => calculateTax(100, 'MARS'), RangeError);
  });
});
