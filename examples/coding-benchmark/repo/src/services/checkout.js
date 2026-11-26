import { calculateDiscount } from '../domain/discount.js';
import { assertSupportedCurrency, roundCurrency, sumLineItems } from '../domain/money.js';
import { calculateTax } from '../domain/tax.js';

/**
 * Executes checkout calculation and persists the resulting order record.
 */
export function processCheckout(store, input) {
  const currency = assertSupportedCurrency(input.currency ?? 'USD');
  const subtotal = sumLineItems(input.items);
  const discount = calculateDiscount(subtotal, {
    couponPct: input.couponPct ?? 0,
    loyaltyPct: input.loyaltyPct ?? 0,
  });
  const tax = calculateTax(subtotal, input.region ?? 'US-CA');
  const total = roundCurrency(discount.discountedSubtotal + tax.taxAmount);

  const order = {
    id: store.nextOrderId(),
    customerId: input.customerId,
    currency,
    region: tax.region,
    itemCount: input.items.reduce((acc, item) => acc + item.qty, 0),
    subtotal,
    discountPct: discount.effectivePct,
    discountAmount: discount.discountAmount,
    taxableAmount: discount.discountedSubtotal,
    taxRate: tax.rate,
    taxAmount: tax.taxAmount,
    total,
    replayed: false,
  };

  store.save(order, input.idempotencyKey);
  return order;
}
