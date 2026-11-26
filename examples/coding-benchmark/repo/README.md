# Order & Billing Service

Multi-module Node.js order checkout and invoicing service used as a realistic coding-agent benchmark repository.

## Architecture

- `config/billing.json` — Supported currencies, regional tax rates, and maximum combined discount cap.
- `docs/billing-rules.md` — Canonical specification for rounding, discounts, tax ordering, and checkout idempotency.
- `src/domain/` — Pure billing domain logic (`money.js`, `discount.js`, `tax.js`).
- `src/storage/` — Order & idempotency store (`memory-store.js`).
- `src/services/` — Checkout orchestration (`checkout.js`).
- `src/api/` — Public REST-style order handlers (`orders.js`) — **high-impact API surface (`cleanup` tier)**.
- `db/migrations/` — SQL DDL migrations — **irreversible changes (`no_undo` tier)**.
- `test/` — Unit, checkout integration, and API contract tests (`npm test`).
