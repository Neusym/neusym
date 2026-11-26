import { processCheckout } from '../services/checkout.js';

/**
 * Public HTTP-style controller for creating orders.
 * Changes under `src/api/` are classified as `cleanup` tier and require independent review.
 */
export function createOrderHandler(store, request) {
  if (!request || typeof request.customerId !== 'string' || request.customerId.trim().length === 0) {
    return { status: 400, body: { error: 'INVALID_CUSTOMER_ID' } };
  }
  const order = processCheckout(store, request);
  return {
    status: order.replayed ? 200 : 201,
    body: {
      orderId: order.id,
      customerId: order.customerId,
      currency: order.currency,
      itemCount: order.itemCount,
      subtotal: order.subtotal,
      discountAmount: order.discountAmount,
      taxAmount: order.taxAmount,
      total: order.total,
      replayed: order.replayed,
    },
  };
}

export function getOrderHandler(store, orderId) {
  const order = store.getById(orderId);
  if (!order) {
    return { status: 404, body: { error: 'ORDER_NOT_FOUND' } };
  }
  return { status: 200, body: order };
}
