import { BILLING_CONFIG, roundCurrency } from './money.js';

/**
 * Calculates regional sales/VAT tax for a taxable amount.
 */
export function calculateTax(taxableAmount, region) {
  if (typeof region !== 'string' || !Object.hasOwn(BILLING_CONFIG.taxRatesByRegion, region)) {
    throw new RangeError(`Unsupported tax region: "${String(region)}"`);
  }
  const rate = BILLING_CONFIG.taxRatesByRegion[region];
  return {
    region,
    rate,
    taxAmount: roundCurrency(taxableAmount * rate),
  };
}
