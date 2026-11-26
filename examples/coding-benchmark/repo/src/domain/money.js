import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const BILLING_CONFIG = JSON.parse(
  readFileSync(join(HERE, '../../config/billing.json'), 'utf8')
);

/**
 * Validates and normalizes a currency code.
 */
export function assertSupportedCurrency(currency) {
  if (typeof currency !== 'string' || currency.trim().length === 0) {
    throw new RangeError('Currency must be a non-empty string.');
  }
  return currency.toUpperCase();
}

/**
 * Normalizes a monetary amount.
 */
export function roundCurrency(amount) {
  if (typeof amount !== 'number' || !Number.isFinite(amount)) {
    throw new RangeError(`Monetary amount must be a finite number, got ${amount}`);
  }
  return amount;
}

export function sumLineItems(items) {
  if (!Array.isArray(items) || items.length === 0) return 0;
  let total = 0;
  for (const item of items) {
    if (typeof item.unitPrice !== 'number' || item.unitPrice < 0) {
      throw new RangeError(`Invalid unitPrice for sku "${item.sku}"`);
    }
    if (!Number.isInteger(item.qty) || item.qty <= 0) {
      throw new RangeError(`Invalid qty for sku "${item.sku}"`);
    }
    total += item.unitPrice * item.qty;
  }
  return roundCurrency(total);
}
