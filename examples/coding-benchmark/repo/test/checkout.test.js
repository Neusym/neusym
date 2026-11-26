import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { processCheckout } from '../src/services/checkout.js';
import { InMemoryOrderStore } from '../src/storage/memory-store.js';

describe('services/checkout', () => {
  it('applies regional tax AFTER discount (per docs/billing-rules.md)', () => {
    const store = new InMemoryOrderStore();
    const order = processCheckout(store, {
      customerId: 'cust-1',
      currency: 'USD',
      region: 'US-CA', // 8.25%
      items: [{ sku: 'PRO', unitPrice: 100, qty: 2 }], // subtotal = 200
      couponPct: 25, // discount = 50 -> discountedSubtotal = 150 -> tax = 12.38 -> total = 162.38
    });
    assert.equal(order.subtotal, 200);
    assert.equal(order.discountAmount, 50);
    assert.equal(order.taxableAmount, 150);
    assert.equal(order.taxAmount, 12.38);
    assert.equal(order.total, 162.38);
    assert.equal(order.replayed, false);
  });

  it('prevents duplicate orders when the same idempotencyKey is replayed', () => {
    const store = new InMemoryOrderStore();
    const first = processCheckout(store, {
      customerId: 'cust-2',
      currency: 'EUR',
      region: 'EU-DE',
      items: [{ sku: 'STARTER', unitPrice: 50, qty: 1 }],
      idempotencyKey: 'idem-abc-123',
    });
    const second = processCheckout(store, {
      customerId: 'cust-2',
      currency: 'EUR',
      region: 'EU-DE',
      items: [{ sku: 'STARTER', unitPrice: 50, qty: 1 }],
      idempotencyKey: 'idem-abc-123',
    });
    assert.equal(store.count(), 1);
    assert.equal(second.id, first.id);
    assert.equal(second.replayed, true);
  });
});
