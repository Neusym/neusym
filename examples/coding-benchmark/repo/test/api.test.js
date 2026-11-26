import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createOrderHandler, getOrderHandler } from '../src/api/orders.js';
import { InMemoryOrderStore } from '../src/storage/memory-store.js';

describe('api/orders', () => {
  it('returns 201 on initial order creation and 200 with replayed=true on idempotent retry', () => {
    const store = new InMemoryOrderStore();
    const req = {
      customerId: 'cust-api-1',
      currency: 'USD',
      region: 'US-OR',
      items: [
        { sku: 'ITEM-1', unitPrice: 19.99, qty: 3 },
        { sku: 'ITEM-2', unitPrice: 0.1, qty: 1 },
      ],
      couponPct: 15,
      idempotencyKey: 'api-key-1',
    };

    const first = createOrderHandler(store, req);
    assert.equal(first.status, 201);
    assert.equal(first.body.subtotal, 60.07);
    assert.equal(first.body.discountAmount, 9.01);
    assert.equal(first.body.total, 51.06);
    assert.equal(first.body.replayed, false);

    const replay = createOrderHandler(store, req);
    assert.equal(replay.status, 200);
    assert.equal(replay.body.orderId, first.body.orderId);
    assert.equal(replay.body.replayed, true);

    const fetched = getOrderHandler(store, first.body.orderId);
    assert.equal(fetched.status, 200);
    assert.equal(fetched.body.total, 51.06);
  });

  it('returns 400 for missing customerId and 404 for unknown orderId', () => {
    const store = new InMemoryOrderStore();
    assert.equal(createOrderHandler(store, { items: [] }).status, 400);
    assert.equal(getOrderHandler(store, 'ord_9999').status, 404);
  });
});
