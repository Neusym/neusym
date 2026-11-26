import { BILLING_CONFIG, roundCurrency } from './money.js';

/**
 * Computes effective discount percentage and monetary discount for an order subtotal.
 */
export function calculateDiscount(subtotal, { couponPct = 0, loyaltyPct = 0 } = {}) {
  const effectivePct = couponPct + loyaltyPct;
  const discountAmount = roundCurrency(subtotal * (effectivePct / 100));
  return {
    effectivePct,
    discountAmount,
    discountedSubtotal: roundCurrency(subtotal - discountAmount),
  };
}
