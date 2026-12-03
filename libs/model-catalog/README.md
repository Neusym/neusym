# @neusym/lib-model-catalog

An offline catalog of models for `model@1` drivers and routers: list prices, context windows, output limits and capabilities (tools, JSON schema, temperature, reasoning, prompt caching, streaming, multimodal input), keyed by model id.

| Export | What it does |
|---|---|
| `MODEL_CATALOG`, `MODEL_PRICING_CATALOG` | The frozen entries, and their list prices alone. |
| `parseModelIdentifier(id)` | Splits `openai/gpt-4o-mini` or `anthropic:claude-sonnet-4` into provider and model id; a tag colon (`llama3.3:8b`) stays in the id. |
| `lookupModelCatalog(id)`, `lookupModelPricing(id)` | The entry for an id or a dated or tagged snapshot of it (`gpt-4o-2024-11-20` finds `gpt-4o`). A sibling model (`gpt-5-pro`, `gpt-4o-audio-preview`) is not found. |
| `resolveModelPricing(id, configured?)` | The price a call is charged at: a per-model configured rate (even `$0`), then a driver-wide rate, then the catalog, else `unknown` at `$0`. A configured rate that is not a finite non-negative number is no rate. |
| `pricingToPerToken`, `estimateTokenCostUsd` | Per-token prices for budget reservations, and the cost of a call from its token counts (cached input tokens at their own rate). |
| `buildModelDescriptor(id, configured?, defaultProvider?)` | The `ModelDescriptor` a driver returns from `describeModel`. |

The `model@1` contract (`@neusym/contract-model`) keeps the port, the request, response and error types, and the helpers every driver reads responses with: `stripJsonCodeFence`, `isRetryableHttpStatus` and `parseRetryAfterMs`. Prices change more often than the port does, so they live here, and a price update is a release of this package, not of the contract.

## Rules

This is a `libs/*` package (see [ARCHITECTURE.md](../../ARCHITECTURE.md)). It does no I/O and reads no clock or randomness. It imports only types from `@neusym/contract-model`.
