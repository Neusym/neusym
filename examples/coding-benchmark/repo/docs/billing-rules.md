# Billing Specification

1. **Currency & Rounding (`src/domain/money.js`)**
   - Only currencies listed in `config/billing.json` (`supportedCurrencies`) are accepted; unsupported currencies must throw a `RangeError`.
   - Every monetary amount must be rounded to 2 decimal places: `Math.round((amount + Number.EPSILON) * 100) / 100`.

2. **Discounts (`src/domain/discount.js`)**
   - Both `couponPct` and `loyaltyPct` must be finite numbers in `[0, 100]`; out-of-range values must throw a `RangeError`.
   - Combined discount percentage (`couponPct + loyaltyPct`) is capped at `maxCombinedDiscountPct` from `config/billing.json` (`50%`).

3. **Tax Ordering (`src/domain/tax.js`, `src/services/checkout.js`)**
   - Regional tax is computed **after** discounts are applied (`taxableAmount = subtotal - discountAmount`), never on the pre-discount subtotal.
   - Unknown regions throw a `RangeError`.

4. **Checkout Idempotency (`src/services/checkout.js`)**
   - When `idempotencyKey` is provided and an order already exists for that key in the store, `processCheckout` must return the existing order (with `replayed: true`) instead of creating a duplicate order.
