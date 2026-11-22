/** USD pricing per 1,000,000 tokens for a model. */
export interface ModelPricing {
  readonly inputUsdPerMillion: number;
  readonly outputUsdPerMillion: number;
}

export interface ResolvedModelPricing extends ModelPricing {
  readonly source: 'configured' | 'catalog' | 'unknown';
}

/**
 * Reference list prices (USD per 1M tokens) used for cost estimation when an engine binding does
 * not specify explicit rates. Sorted longest-prefix-first for unambiguous versioned-name matching.
 */
export const MODEL_PRICING_CATALOG: Readonly<Record<string, ModelPricing>> = Object.freeze({
  'gpt-4.1-mini': { inputUsdPerMillion: 0.4, outputUsdPerMillion: 1.6 },
  'gpt-4.1-nano': { inputUsdPerMillion: 0.1, outputUsdPerMillion: 0.4 },
  'gpt-4.1': { inputUsdPerMillion: 2.0, outputUsdPerMillion: 8.0 },
  'gpt-4o-mini': { inputUsdPerMillion: 0.15, outputUsdPerMillion: 0.6 },
  'gpt-4o': { inputUsdPerMillion: 2.5, outputUsdPerMillion: 10.0 },
  'o3-mini': { inputUsdPerMillion: 1.1, outputUsdPerMillion: 4.4 },
  'o4-mini': { inputUsdPerMillion: 1.1, outputUsdPerMillion: 4.4 },
  'claude-opus-4': { inputUsdPerMillion: 15.0, outputUsdPerMillion: 75.0 },
  'claude-sonnet-4': { inputUsdPerMillion: 3.0, outputUsdPerMillion: 15.0 },
  'claude-haiku-4-5': { inputUsdPerMillion: 0.8, outputUsdPerMillion: 4.0 },
  'claude-3-5-haiku': { inputUsdPerMillion: 0.8, outputUsdPerMillion: 4.0 },
  'gemini-2.5-pro': { inputUsdPerMillion: 1.25, outputUsdPerMillion: 10.0 },
  'gemini-2.5-flash': { inputUsdPerMillion: 0.15, outputUsdPerMillion: 0.6 },
  'deepseek-reasoner': { inputUsdPerMillion: 0.55, outputUsdPerMillion: 2.19 },
  'deepseek-chat': { inputUsdPerMillion: 0.27, outputUsdPerMillion: 1.1 },
});

const SORTED_CATALOG_KEYS = Object.keys(MODEL_PRICING_CATALOG).sort((a, b) => b.length - a.length);

/** Strips provider prefixes such as `openai/` or `anthropic/` and normalizes case. */
function normalizeModelId(modelId: string): string {
  const trimmed = modelId.trim().toLowerCase();
  const slash = trimmed.lastIndexOf('/');
  return slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
}

/** Looks up list pricing by exact match or versioned prefix (`gpt-4o-2024-11-20` -> `gpt-4o`). */
export function lookupModelPricing(modelId: string): ModelPricing | undefined {
  const normalized = normalizeModelId(modelId);
  if (normalized.length === 0) return undefined;
  if (MODEL_PRICING_CATALOG[normalized] !== undefined) {
    return MODEL_PRICING_CATALOG[normalized];
  }
  for (const key of SORTED_CATALOG_KEYS) {
    if (normalized === key || normalized.startsWith(`${key}-`) || normalized.startsWith(`${key}:`)) {
      return MODEL_PRICING_CATALOG[key];
    }
  }
  return undefined;
}

/**
 * Resolves effective token pricing: explicit positive rates always win; otherwise falls back to
 * `MODEL_PRICING_CATALOG`, or zero for unknown/local models.
 */
export function resolveModelPricing(
  modelId: string,
  configured?: { inputUsdPerMillion?: number; outputUsdPerMillion?: number }
): ResolvedModelPricing {
  const inRate = configured?.inputUsdPerMillion ?? 0;
  const outRate = configured?.outputUsdPerMillion ?? 0;
  if (inRate > 0 || outRate > 0) {
    return { inputUsdPerMillion: inRate, outputUsdPerMillion: outRate, source: 'configured' };
  }
  const fromCatalog = lookupModelPricing(modelId);
  if (fromCatalog) {
    return { ...fromCatalog, source: 'catalog' };
  }
  return { inputUsdPerMillion: 0, outputUsdPerMillion: 0, source: 'unknown' };
}

/** Computes estimated USD cost from token counts and per-million rates. */
export function estimateTokenCostUsd(
  inputTokens: number,
  outputTokens: number,
  pricing: ModelPricing
): number {
  return (inputTokens * pricing.inputUsdPerMillion + outputTokens * pricing.outputUsdPerMillion) / 1_000_000;
}

/**
 * HTTP status classification for model calls: 4xx responses (except 408 Request Timeout and 429 Too
 * Many Requests) are provider decisions, not transient faults, and must not be retried blindly.
 */
export function isRetryableHttpStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}
