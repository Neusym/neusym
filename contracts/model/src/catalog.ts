import type { ModelCapabilities, ModelDescriptor, ModelPrices } from './index.js';

/** USD pricing per 1,000,000 tokens for a model. */
export interface ModelPricing {
  readonly inputUsdPerMillion: number;
  readonly outputUsdPerMillion: number;
  /** Optional discounted rate for provider-cached input tokens (USD per 1M tokens). */
  readonly cachedInputUsdPerMillion?: number;
}

export interface ResolvedModelPricing extends ModelPricing {
  readonly source: 'configured' | 'catalog' | 'unknown';
}

export interface ModelCatalogEntry {
  readonly provider: string;
  readonly contextWindow: number;
  readonly maxOutputTokens: number;
  readonly pricing: ModelPricing;
  readonly capabilities: ModelCapabilities;
}

const KNOWN_PROVIDER_PREFIXES = new Set([
  'openai',
  'anthropic',
  'google',
  'gemini',
  'deepseek',
  'xai',
  'mistral',
  'meta',
  'ollama',
  'openrouter',
  'openai-compatible',
  'bedrock',
  'vertex',
  'azure',
  'groq',
  'together',
  'fireworks',
]);

const OPENAI_STANDARD_CAPS: ModelCapabilities = Object.freeze({
  supportsTools: true,
  supportsJsonSchema: true,
  supportsToolsWithJsonSchema: true,
  supportsTemperature: true,
  usesMaxCompletionTokens: false,
  supportsReasoning: false,
  supportsPromptCaching: true,
});

const OPENAI_REASONING_CAPS: ModelCapabilities = Object.freeze({
  supportsTools: true,
  supportsJsonSchema: true,
  supportsToolsWithJsonSchema: true,
  supportsTemperature: false,
  usesMaxCompletionTokens: true,
  supportsReasoning: true,
  supportsPromptCaching: true,
});

const OPENAI_GPT5_CAPS: ModelCapabilities = Object.freeze({
  supportsTools: true,
  supportsJsonSchema: true,
  supportsToolsWithJsonSchema: true,
  supportsTemperature: false,
  usesMaxCompletionTokens: true,
  supportsReasoning: true,
  supportsPromptCaching: true,
});

const ANTHROPIC_CAPS: ModelCapabilities = Object.freeze({
  supportsTools: true,
  supportsJsonSchema: true,
  supportsToolsWithJsonSchema: true,
  supportsTemperature: true,
  usesMaxCompletionTokens: false,
  supportsReasoning: true,
  supportsPromptCaching: true,
});

const GOOGLE_CAPS: ModelCapabilities = Object.freeze({
  supportsTools: true,
  supportsJsonSchema: true,
  supportsToolsWithJsonSchema: true,
  supportsTemperature: true,
  usesMaxCompletionTokens: false,
  supportsReasoning: true,
  supportsPromptCaching: true,
});

const DEEPSEEK_CHAT_CAPS: ModelCapabilities = Object.freeze({
  supportsTools: true,
  supportsJsonSchema: true,
  supportsToolsWithJsonSchema: false,
  supportsTemperature: true,
  usesMaxCompletionTokens: false,
  supportsReasoning: false,
  supportsPromptCaching: true,
});

const DEEPSEEK_REASONER_CAPS: ModelCapabilities = Object.freeze({
  supportsTools: true,
  supportsJsonSchema: false,
  supportsToolsWithJsonSchema: false,
  supportsTemperature: false,
  usesMaxCompletionTokens: false,
  supportsReasoning: true,
  supportsPromptCaching: true,
});

/**
 * Offline reference catalog of model list prices (USD per 1M tokens), context windows, and wire
 * capabilities. Used as a deterministic fallback when an engine or gateway does not report them.
 */
export const MODEL_CATALOG: Readonly<Record<string, ModelCatalogEntry>> = Object.freeze({
  // OpenAI GPT-5 & GPT-4 families
  'gpt-5.2': {
    provider: 'openai',
    contextWindow: 400_000,
    maxOutputTokens: 128_000,
    pricing: { inputUsdPerMillion: 1.75, outputUsdPerMillion: 14.0, cachedInputUsdPerMillion: 0.175 },
    capabilities: OPENAI_GPT5_CAPS,
  },
  'gpt-5.1': {
    provider: 'openai',
    contextWindow: 400_000,
    maxOutputTokens: 128_000,
    pricing: { inputUsdPerMillion: 1.25, outputUsdPerMillion: 10.0, cachedInputUsdPerMillion: 0.125 },
    capabilities: OPENAI_GPT5_CAPS,
  },
  'gpt-5-mini': {
    provider: 'openai',
    contextWindow: 400_000,
    maxOutputTokens: 128_000,
    pricing: { inputUsdPerMillion: 0.25, outputUsdPerMillion: 2.0, cachedInputUsdPerMillion: 0.025 },
    capabilities: OPENAI_GPT5_CAPS,
  },
  'gpt-5-nano': {
    provider: 'openai',
    contextWindow: 400_000,
    maxOutputTokens: 128_000,
    pricing: { inputUsdPerMillion: 0.05, outputUsdPerMillion: 0.4, cachedInputUsdPerMillion: 0.005 },
    capabilities: OPENAI_GPT5_CAPS,
  },
  'gpt-5': {
    provider: 'openai',
    contextWindow: 400_000,
    maxOutputTokens: 128_000,
    pricing: { inputUsdPerMillion: 1.25, outputUsdPerMillion: 10.0, cachedInputUsdPerMillion: 0.125 },
    capabilities: OPENAI_GPT5_CAPS,
  },
  'gpt-4.1-mini': {
    provider: 'openai',
    contextWindow: 1_047_576,
    maxOutputTokens: 32_768,
    pricing: { inputUsdPerMillion: 0.4, outputUsdPerMillion: 1.6, cachedInputUsdPerMillion: 0.1 },
    capabilities: OPENAI_STANDARD_CAPS,
  },
  'gpt-4.1-nano': {
    provider: 'openai',
    contextWindow: 1_047_576,
    maxOutputTokens: 32_768,
    pricing: { inputUsdPerMillion: 0.1, outputUsdPerMillion: 0.4, cachedInputUsdPerMillion: 0.025 },
    capabilities: OPENAI_STANDARD_CAPS,
  },
  'gpt-4.1': {
    provider: 'openai',
    contextWindow: 1_047_576,
    maxOutputTokens: 32_768,
    pricing: { inputUsdPerMillion: 2.0, outputUsdPerMillion: 8.0, cachedInputUsdPerMillion: 0.5 },
    capabilities: OPENAI_STANDARD_CAPS,
  },
  'gpt-4o-mini': {
    provider: 'openai',
    contextWindow: 128_000,
    maxOutputTokens: 16_384,
    pricing: { inputUsdPerMillion: 0.15, outputUsdPerMillion: 0.6, cachedInputUsdPerMillion: 0.075 },
    capabilities: OPENAI_STANDARD_CAPS,
  },
  'gpt-4o': {
    provider: 'openai',
    contextWindow: 128_000,
    maxOutputTokens: 16_384,
    pricing: { inputUsdPerMillion: 2.5, outputUsdPerMillion: 10.0, cachedInputUsdPerMillion: 1.25 },
    capabilities: OPENAI_STANDARD_CAPS,
  },
  'o3-mini': {
    provider: 'openai',
    contextWindow: 200_000,
    maxOutputTokens: 100_000,
    pricing: { inputUsdPerMillion: 1.1, outputUsdPerMillion: 4.4, cachedInputUsdPerMillion: 0.55 },
    capabilities: OPENAI_REASONING_CAPS,
  },
  'o4-mini': {
    provider: 'openai',
    contextWindow: 200_000,
    maxOutputTokens: 100_000,
    pricing: { inputUsdPerMillion: 1.1, outputUsdPerMillion: 4.4, cachedInputUsdPerMillion: 0.275 },
    capabilities: OPENAI_REASONING_CAPS,
  },
  'o3': {
    provider: 'openai',
    contextWindow: 200_000,
    maxOutputTokens: 100_000,
    pricing: { inputUsdPerMillion: 2.0, outputUsdPerMillion: 8.0, cachedInputUsdPerMillion: 0.5 },
    capabilities: OPENAI_REASONING_CAPS,
  },
  // Anthropic Claude family
  'claude-opus-4-5': {
    provider: 'anthropic',
    contextWindow: 200_000,
    maxOutputTokens: 64_000,
    pricing: { inputUsdPerMillion: 5.0, outputUsdPerMillion: 25.0, cachedInputUsdPerMillion: 0.5 },
    capabilities: ANTHROPIC_CAPS,
  },
  'claude-opus-4-1': {
    provider: 'anthropic',
    contextWindow: 200_000,
    maxOutputTokens: 32_000,
    pricing: { inputUsdPerMillion: 15.0, outputUsdPerMillion: 75.0, cachedInputUsdPerMillion: 1.5 },
    capabilities: ANTHROPIC_CAPS,
  },
  'claude-opus-4': {
    provider: 'anthropic',
    contextWindow: 200_000,
    maxOutputTokens: 32_000,
    pricing: { inputUsdPerMillion: 15.0, outputUsdPerMillion: 75.0, cachedInputUsdPerMillion: 1.5 },
    capabilities: ANTHROPIC_CAPS,
  },
  'claude-sonnet-4-5': {
    provider: 'anthropic',
    contextWindow: 200_000,
    maxOutputTokens: 64_000,
    pricing: { inputUsdPerMillion: 3.0, outputUsdPerMillion: 15.0, cachedInputUsdPerMillion: 0.3 },
    capabilities: ANTHROPIC_CAPS,
  },
  'claude-sonnet-4': {
    provider: 'anthropic',
    contextWindow: 200_000,
    maxOutputTokens: 64_000,
    pricing: { inputUsdPerMillion: 3.0, outputUsdPerMillion: 15.0, cachedInputUsdPerMillion: 0.3 },
    capabilities: ANTHROPIC_CAPS,
  },
  'claude-haiku-4-5': {
    provider: 'anthropic',
    contextWindow: 200_000,
    maxOutputTokens: 64_000,
    pricing: { inputUsdPerMillion: 0.8, outputUsdPerMillion: 4.0, cachedInputUsdPerMillion: 0.08 },
    capabilities: ANTHROPIC_CAPS,
  },
  'claude-3-5-haiku': {
    provider: 'anthropic',
    contextWindow: 200_000,
    maxOutputTokens: 8_192,
    pricing: { inputUsdPerMillion: 0.8, outputUsdPerMillion: 4.0, cachedInputUsdPerMillion: 0.08 },
    capabilities: { ...ANTHROPIC_CAPS, supportsReasoning: false },
  },
  // Google Gemini family
  'gemini-2.5-pro': {
    provider: 'google',
    contextWindow: 1_048_576,
    maxOutputTokens: 65_536,
    pricing: { inputUsdPerMillion: 1.25, outputUsdPerMillion: 10.0, cachedInputUsdPerMillion: 0.3125 },
    capabilities: GOOGLE_CAPS,
  },
  'gemini-2.5-flash-lite': {
    provider: 'google',
    contextWindow: 1_048_576,
    maxOutputTokens: 65_536,
    pricing: { inputUsdPerMillion: 0.1, outputUsdPerMillion: 0.4, cachedInputUsdPerMillion: 0.025 },
    capabilities: GOOGLE_CAPS,
  },
  'gemini-2.5-flash': {
    provider: 'google',
    contextWindow: 1_048_576,
    maxOutputTokens: 65_536,
    pricing: { inputUsdPerMillion: 0.15, outputUsdPerMillion: 0.6, cachedInputUsdPerMillion: 0.0375 },
    capabilities: GOOGLE_CAPS,
  },
  'gemini-2.0-flash': {
    provider: 'google',
    contextWindow: 1_048_576,
    maxOutputTokens: 8_192,
    pricing: { inputUsdPerMillion: 0.1, outputUsdPerMillion: 0.4, cachedInputUsdPerMillion: 0.025 },
    capabilities: { ...GOOGLE_CAPS, supportsReasoning: false },
  },
  // DeepSeek family
  'deepseek-reasoner': {
    provider: 'deepseek',
    contextWindow: 128_000,
    maxOutputTokens: 64_000,
    pricing: { inputUsdPerMillion: 0.55, outputUsdPerMillion: 2.19, cachedInputUsdPerMillion: 0.14 },
    capabilities: DEEPSEEK_REASONER_CAPS,
  },
  'deepseek-chat': {
    provider: 'deepseek',
    contextWindow: 128_000,
    maxOutputTokens: 8_192,
    pricing: { inputUsdPerMillion: 0.27, outputUsdPerMillion: 1.1, cachedInputUsdPerMillion: 0.07 },
    capabilities: DEEPSEEK_CHAT_CAPS,
  },
});

/** Backwards-compatible map of list prices keyed by canonical model prefix. */
export const MODEL_PRICING_CATALOG: Readonly<Record<string, ModelPricing>> = Object.freeze(
  Object.fromEntries(
    Object.entries(MODEL_CATALOG).map(([k, v]) => [
      k,
      { inputUsdPerMillion: v.pricing.inputUsdPerMillion, outputUsdPerMillion: v.pricing.outputUsdPerMillion },
    ])
  )
);

const SORTED_CATALOG_KEYS = Object.keys(MODEL_CATALOG).sort((a, b) => b.length - a.length);

/**
 * Splits a model identifier into optional provider prefix and bare model id:
 * - `openai/gpt-4o-mini` -> `{ provider: 'openai', modelId: 'gpt-4o-mini' }`
 * - `anthropic:claude-sonnet-4` -> `{ provider: 'anthropic', modelId: 'claude-sonnet-4' }`
 * - `llama3.3:8b` -> `{ modelId: 'llama3.3:8b' }` (tag colon is preserved when prefix is not a known provider)
 */
export function parseModelIdentifier(raw: string): { readonly provider?: string; readonly modelId: string } {
  const trimmed = raw.trim();
  const slash = trimmed.indexOf('/');
  if (slash > 0) {
    const prefix = trimmed.slice(0, slash).toLowerCase();
    const rest = trimmed.slice(slash + 1);
    if (rest.length > 0) {
      return { provider: prefix, modelId: rest };
    }
  }
  const colon = trimmed.indexOf(':');
  if (colon > 0) {
    const prefix = trimmed.slice(0, colon).toLowerCase();
    const rest = trimmed.slice(colon + 1);
    if (KNOWN_PROVIDER_PREFIXES.has(prefix) && rest.length > 0) {
      return { provider: prefix, modelId: rest };
    }
  }
  return { modelId: trimmed };
}

function normalizeModelId(modelId: string): string {
  const trimmed = modelId.trim().toLowerCase();
  const parsed = parseModelIdentifier(trimmed);
  const slash = parsed.modelId.lastIndexOf('/');
  return slash >= 0 ? parsed.modelId.slice(slash + 1) : parsed.modelId;
}

function matchesPrefix(normalized: string, key: string): boolean {
  return (
    normalized === key ||
    normalized.startsWith(`${key}-`) ||
    normalized.startsWith(`${key}:`) ||
    normalized.startsWith(`${key}@`)
  );
}

/** Looks up catalog metadata by exact match or versioned prefix (`openai/gpt-4o-2024-11-20` -> `gpt-4o`). */
export function lookupModelCatalog(modelId: string): ModelCatalogEntry | undefined {
  const normalized = normalizeModelId(modelId);
  if (normalized.length === 0) return undefined;
  if (MODEL_CATALOG[normalized] !== undefined) {
    return MODEL_CATALOG[normalized];
  }
  for (const key of SORTED_CATALOG_KEYS) {
    if (matchesPrefix(normalized, key)) {
      return MODEL_CATALOG[key];
    }
  }
  return undefined;
}

/** Looks up list pricing by exact match or versioned prefix (`gpt-4o-2024-11-20` -> `gpt-4o`). */
export function lookupModelPricing(modelId: string): ModelPricing | undefined {
  const entry = lookupModelCatalog(modelId);
  if (!entry) return undefined;
  return {
    inputUsdPerMillion: entry.pricing.inputUsdPerMillion,
    outputUsdPerMillion: entry.pricing.outputUsdPerMillion,
  };
}

export interface PricingResolutionConfig {
  readonly inputUsdPerMillion?: number;
  readonly outputUsdPerMillion?: number;
  readonly cachedInputUsdPerMillion?: number;
  /** Per-model pricing overrides (exact or normalized model id). An entry here always wins, including explicit `$0`. */
  readonly modelPricing?: Readonly<Record<string, ModelPricing>>;
}

function lookupConfiguredModelPricing(
  modelId: string,
  map?: Readonly<Record<string, ModelPricing>>
): ModelPricing | undefined {
  if (!map) return undefined;
  if (map[modelId] !== undefined) return map[modelId];
  const trimmed = modelId.trim();
  if (map[trimmed] !== undefined) return map[trimmed];
  const lower = trimmed.toLowerCase();
  const normalized = normalizeModelId(trimmed);
  for (const [k, v] of Object.entries(map)) {
    const kl = k.trim().toLowerCase();
    if (kl === lower || normalizeModelId(k) === normalized) return v;
  }
  // Longest-prefix match so a configured rate for `gpt-4o` also matches versioned responses like `gpt-4o-2024-11-20`.
  const byLongest = Object.entries(map)
    .map(([k, v]) => [normalizeModelId(k), v] as const)
    .filter(([nk]) => nk.length > 0)
    .sort((a, b) => b[0].length - a[0].length);
  for (const [nk, v] of byLongest) {
    if (matchesPrefix(normalized, nk)) return v;
  }
  return undefined;
}

/**
 * Resolves effective token pricing:
 * 1. Explicit per-model `modelPricing[modelId]` (even when `$0`, supporting free/local overrides),
 * 2. Engine-wide positive `inputUsdPerMillion` / `outputUsdPerMillion`,
 * 3. Offline `MODEL_CATALOG` list prices,
 * 4. Otherwise `unknown` ($0).
 */
export function resolveModelPricing(
  modelId: string,
  configured?: PricingResolutionConfig
): ResolvedModelPricing {
  const perModel = lookupConfiguredModelPricing(modelId, configured?.modelPricing);
  if (perModel !== undefined) {
    return {
      inputUsdPerMillion: perModel.inputUsdPerMillion,
      outputUsdPerMillion: perModel.outputUsdPerMillion,
      ...(perModel.cachedInputUsdPerMillion !== undefined
        ? { cachedInputUsdPerMillion: perModel.cachedInputUsdPerMillion }
        : {}),
      source: 'configured',
    };
  }
  const inRate = configured?.inputUsdPerMillion ?? 0;
  const outRate = configured?.outputUsdPerMillion ?? 0;
  if (inRate > 0 || outRate > 0) {
    return {
      inputUsdPerMillion: inRate,
      outputUsdPerMillion: outRate,
      ...(configured?.cachedInputUsdPerMillion !== undefined
        ? { cachedInputUsdPerMillion: configured.cachedInputUsdPerMillion }
        : {}),
      source: 'configured',
    };
  }
  const fromCatalog = lookupModelCatalog(modelId)?.pricing;
  if (fromCatalog) {
    return { ...fromCatalog, source: 'catalog' };
  }
  return { inputUsdPerMillion: 0, outputUsdPerMillion: 0, source: 'unknown' };
}

/** Converts per-million rates to per-token `ModelPrices` (for upfront budget reservation). */
export function pricingToPerToken(pricing: ResolvedModelPricing): ModelPrices | undefined {
  if (pricing.source === 'unknown') return undefined;
  return {
    inputUsdPerToken: pricing.inputUsdPerMillion / 1_000_000,
    outputUsdPerToken: pricing.outputUsdPerMillion / 1_000_000,
  };
}

/** Computes estimated USD cost from token counts (accounting for cached input tokens when present). */
export function estimateTokenCostUsd(
  inputTokens: number,
  outputTokens: number,
  pricing: ModelPricing,
  cachedInputTokens = 0
): number {
  if (cachedInputTokens > 0 && pricing.cachedInputUsdPerMillion !== undefined) {
    const cached = Math.min(inputTokens, cachedInputTokens);
    const uncached = Math.max(0, inputTokens - cached);
    return (
      (uncached * pricing.inputUsdPerMillion +
        cached * pricing.cachedInputUsdPerMillion +
        outputTokens * pricing.outputUsdPerMillion) /
      1_000_000
    );
  }
  return (inputTokens * pricing.inputUsdPerMillion + outputTokens * pricing.outputUsdPerMillion) / 1_000_000;
}

/** Builds a `ModelDescriptor` from the catalog and any engine-configured pricing overrides. */
export function buildModelDescriptor(
  modelId: string,
  configured?: PricingResolutionConfig,
  defaultProvider?: string
): ModelDescriptor {
  const parsed = parseModelIdentifier(modelId);
  const entry = lookupModelCatalog(modelId);
  const resolved = resolveModelPricing(modelId, configured);
  const pricing = pricingToPerToken(resolved);
  const provider = parsed.provider ?? entry?.provider ?? defaultProvider;
  return {
    modelId,
    ...(provider !== undefined ? { provider } : {}),
    ...(entry?.contextWindow !== undefined ? { contextWindow: entry.contextWindow } : {}),
    ...(entry?.maxOutputTokens !== undefined ? { maxOutputTokens: entry.maxOutputTokens } : {}),
    ...(pricing !== undefined ? { pricing } : {}),
    ...(entry?.capabilities !== undefined ? { capabilities: { ...entry.capabilities } } : {}),
  };
}

/**
 * HTTP status classification for model calls: 4xx responses (except 408 Request Timeout and 429 Too
 * Many Requests) are provider decisions, not transient faults, and must not be retried blindly.
 */
export function isRetryableHttpStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

/**
 * Parses an HTTP `Retry-After` header (delta seconds or HTTP-date) into milliseconds relative to `nowMs`.
 * Returns `undefined` when absent or invalid. Deterministic (takes `nowMs` explicitly).
 */
export function parseRetryAfterMs(headerValue: string | null | undefined, nowMs: number): number | undefined {
  if (typeof headerValue !== 'string') return undefined;
  const trimmed = headerValue.trim();
  if (trimmed.length === 0) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const secs = Number(trimmed);
    return Number.isFinite(secs) && secs >= 0 ? Math.round(secs * 1_000) : undefined;
  }
  const targetMs = Date.parse(trimmed);
  if (!Number.isFinite(targetMs)) return undefined;
  return Math.max(0, targetMs - nowMs);
}

/**
 * Strips leading/trailing markdown code fences (````json ... ```` or ```` ... ````) so structured
 * JSON returned by non-strict providers still parses cleanly.
 */
export function stripJsonCodeFence(text: string): string {
  const trimmed = text.trim();
  const match = /^```(?:json)?\s*\n?([\s\S]*?)\n?\s*```$/i.exec(trimmed);
  return match ? match[1]!.trim() : trimmed;
}
