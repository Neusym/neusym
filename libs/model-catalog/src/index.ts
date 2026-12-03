/**
 * Offline model catalog for `model@1` drivers and routers: list prices, context windows and
 * capabilities by model id, and the price a call is charged at (configured rates first, then the
 * catalog). Pure data and functions: no I/O, no clock.
 */
export {
  buildModelDescriptor,
  estimateTokenCostUsd,
  lookupModelCatalog,
  lookupModelPricing,
  MODEL_CATALOG,
  MODEL_PRICING_CATALOG,
  parseModelIdentifier,
  pricingToPerToken,
  resolveModelPricing,
  type ModelCatalogEntry,
  type ModelPricing,
  type PricingResolutionConfig,
  type ResolvedModelPricing,
} from './catalog.js';
