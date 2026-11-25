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
  supportsStreaming: true,
  supportsMultimodal: true,
});

const OPENAI_REASONING_CAPS: ModelCapabilities = Object.freeze({
  supportsTools: true,
  supportsJsonSchema: true,
  supportsToolsWithJsonSchema: true,
  supportsTemperature: false,
  usesMaxCompletionTokens: true,
  supportsReasoning: true,
  supportsPromptCaching: true,
  supportsStreaming: true,
  supportsMultimodal: true,
});

const OPENAI_GPT5_CAPS: ModelCapabilities = Object.freeze({
  supportsTools: true,
  supportsJsonSchema: true,
  supportsToolsWithJsonSchema: true,
  supportsTemperature: false,
  usesMaxCompletionTokens: true,
  supportsReasoning: true,
  supportsPromptCaching: true,
  supportsStreaming: true,
  supportsMultimodal: true,
});

const ANTHROPIC_CAPS: ModelCapabilities = Object.freeze({
  supportsTools: true,
  supportsJsonSchema: true,
  supportsToolsWithJsonSchema: true,
  supportsTemperature: true,
  usesMaxCompletionTokens: false,
  supportsReasoning: true,
  supportsPromptCaching: true,
  supportsStreaming: true,
  supportsMultimodal: true,
});

const GOOGLE_CAPS: ModelCapabilities = Object.freeze({
  supportsTools: true,
  supportsJsonSchema: true,
  supportsToolsWithJsonSchema: true,
  supportsTemperature: true,
  usesMaxCompletionTokens: false,
  supportsReasoning: true,
  supportsPromptCaching: true,
  supportsStreaming: true,
  supportsMultimodal: true,
});

const DEEPSEEK_CHAT_CAPS: ModelCapabilities = Object.freeze({
  supportsTools: true,
  supportsJsonSchema: true,
  supportsToolsWithJsonSchema: false,
  supportsTemperature: true,
  usesMaxCompletionTokens: false,
  supportsReasoning: false,
  supportsPromptCaching: true,
  supportsStreaming: true,
  supportsMultimodal: false,
});

const DEEPSEEK_REASONER_CAPS: ModelCapabilities = Object.freeze({
  supportsTools: true,
  supportsJsonSchema: false,
  supportsToolsWithJsonSchema: false,
  supportsTemperature: false,
  usesMaxCompletionTokens: false,
  supportsReasoning: true,
  supportsPromptCaching: true,
  supportsStreaming: true,
  supportsMultimodal: false,
});

/** Claude models that refuse sampling parameters (`temperature`, `top_p`, `top_k`). */
const ANTHROPIC_NO_SAMPLING_CAPS: ModelCapabilities = Object.freeze({ ...ANTHROPIC_CAPS, supportsTemperature: false });

/** A frozen copy of a catalog entry, so no caller can change a price or capability for everyone else. */
function frozenEntry(entry: ModelCatalogEntry): ModelCatalogEntry {
  return Object.freeze({
    ...entry,
    pricing: Object.freeze({ ...entry.pricing }),
    capabilities: Object.freeze({ ...entry.capabilities }),
  });
}

/** `entries` with every entry frozen, in an object with no prototype (so `constructor` names no model). */
function frozenCatalog(entries: Record<string, ModelCatalogEntry>): Readonly<Record<string, ModelCatalogEntry>> {
  const catalog: Record<string, ModelCatalogEntry> = Object.create(null) as Record<string, ModelCatalogEntry>;
  for (const [id, entry] of Object.entries(entries)) catalog[id] = frozenEntry(entry);
  return Object.freeze(catalog);
}

/**
 * Offline reference catalog of model list prices (USD per 1M tokens), context windows, and wire
 * capabilities. Used as a deterministic fallback when an engine or gateway does not report them.
 * Entries are frozen; a model it does not list resolves to no price rather than a relative's.
 */
export const MODEL_CATALOG: Readonly<Record<string, ModelCatalogEntry>> = frozenCatalog({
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
    pricing: { inputUsdPerMillion: 0.1, outputUsdPerMillion: 0.4, cachedInputUsdPerMillion: 0.01 },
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
  // Anthropic Claude family (list prices as of 2026-11; cached = prompt-cache read rate)
  'claude-fable-5-2': {
    provider: 'anthropic',
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    pricing: { inputUsdPerMillion: 8.0, outputUsdPerMillion: 40.0, cachedInputUsdPerMillion: 0.2 },
    capabilities: ANTHROPIC_NO_SAMPLING_CAPS,
  },
  'claude-fable-5-1': {
    provider: 'anthropic',
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    pricing: { inputUsdPerMillion: 10.0, outputUsdPerMillion: 50.0, cachedInputUsdPerMillion: 1.0 },
    capabilities: ANTHROPIC_NO_SAMPLING_CAPS,
  },
  'claude-fable-5': {
    provider: 'anthropic',
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    pricing: { inputUsdPerMillion: 10.0, outputUsdPerMillion: 50.0, cachedInputUsdPerMillion: 1.0 },
    capabilities: ANTHROPIC_NO_SAMPLING_CAPS,
  },
  'claude-mythos-5-2': {
    provider: 'anthropic',
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    pricing: { inputUsdPerMillion: 8.0, outputUsdPerMillion: 40.0, cachedInputUsdPerMillion: 0.2 },
    capabilities: ANTHROPIC_NO_SAMPLING_CAPS,
  },
  'claude-mythos-5-1': {
    provider: 'anthropic',
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    pricing: { inputUsdPerMillion: 10.0, outputUsdPerMillion: 50.0, cachedInputUsdPerMillion: 1.0 },
    capabilities: ANTHROPIC_NO_SAMPLING_CAPS,
  },
  'claude-opus-5-5': {
    provider: 'anthropic',
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    pricing: { inputUsdPerMillion: 4.0, outputUsdPerMillion: 20.0, cachedInputUsdPerMillion: 0.2 },
    capabilities: ANTHROPIC_NO_SAMPLING_CAPS,
  },
  'claude-opus-5': {
    provider: 'anthropic',
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    pricing: { inputUsdPerMillion: 5.0, outputUsdPerMillion: 25.0, cachedInputUsdPerMillion: 0.5 },
    capabilities: ANTHROPIC_NO_SAMPLING_CAPS,
  },
  'claude-sonnet-5-5': {
    provider: 'anthropic',
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    pricing: { inputUsdPerMillion: 2.0, outputUsdPerMillion: 10.0, cachedInputUsdPerMillion: 0.1 },
    capabilities: ANTHROPIC_NO_SAMPLING_CAPS,
  },
  'claude-sonnet-5': {
    provider: 'anthropic',
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    pricing: { inputUsdPerMillion: 2.0, outputUsdPerMillion: 10.0, cachedInputUsdPerMillion: 0.2 },
    capabilities: ANTHROPIC_NO_SAMPLING_CAPS,
  },
  'claude-haiku-5-5': {
    provider: 'anthropic',
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    // The rate for prompts up to 100K tokens; longer prompts cost $0.50 / $2.50.
    pricing: { inputUsdPerMillion: 0.1, outputUsdPerMillion: 0.5, cachedInputUsdPerMillion: 0.01 },
    capabilities: ANTHROPIC_NO_SAMPLING_CAPS,
  },
  'claude-opus-4-8': {
    provider: 'anthropic',
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    pricing: { inputUsdPerMillion: 5.0, outputUsdPerMillion: 25.0, cachedInputUsdPerMillion: 0.5 },
    capabilities: ANTHROPIC_NO_SAMPLING_CAPS,
  },
  'claude-opus-4-7': {
    provider: 'anthropic',
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    pricing: { inputUsdPerMillion: 5.0, outputUsdPerMillion: 25.0, cachedInputUsdPerMillion: 0.5 },
    capabilities: ANTHROPIC_NO_SAMPLING_CAPS,
  },
  'claude-opus-4-6': {
    provider: 'anthropic',
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    pricing: { inputUsdPerMillion: 5.0, outputUsdPerMillion: 25.0, cachedInputUsdPerMillion: 0.5 },
    capabilities: ANTHROPIC_CAPS,
  },
  'claude-sonnet-4-6': {
    provider: 'anthropic',
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    pricing: { inputUsdPerMillion: 3.0, outputUsdPerMillion: 15.0, cachedInputUsdPerMillion: 0.3 },
    capabilities: ANTHROPIC_CAPS,
  },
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
    // contract review #11: Haiku 4.5 lists at $1 / $5, not Haiku 3.5's $0.80 / $4.
    pricing: { inputUsdPerMillion: 1.0, outputUsdPerMillion: 5.0, cachedInputUsdPerMillion: 0.1 },
    capabilities: ANTHROPIC_CAPS,
  },
  'claude-3-5-haiku': {
    provider: 'anthropic',
    contextWindow: 200_000,
    maxOutputTokens: 8_192,
    pricing: { inputUsdPerMillion: 0.8, outputUsdPerMillion: 4.0, cachedInputUsdPerMillion: 0.08 },
    capabilities: { ...ANTHROPIC_CAPS, supportsReasoning: false },
  },
  // Google Gemini family (standard paid tier, text, as of 2026-11; Google routes gemini-2.5-flash to a
  // newer model from 2026-12-01, but a caller naming it is still billed at its own rate until then)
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
    pricing: { inputUsdPerMillion: 0.3, outputUsdPerMillion: 2.5, cachedInputUsdPerMillion: 0.03 },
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

/** Backwards-compatible map of list prices keyed by canonical model id. */
export const MODEL_PRICING_CATALOG: Readonly<Record<string, ModelPricing>> = (() => {
  const map: Record<string, ModelPricing> = Object.create(null) as Record<string, ModelPricing>;
  for (const [k, v] of Object.entries(MODEL_CATALOG)) {
    map[k] = Object.freeze({ inputUsdPerMillion: v.pricing.inputUsdPerMillion, outputUsdPerMillion: v.pricing.outputUsdPerMillion });
  }
  return Object.freeze(map);
})();

const SORTED_CATALOG_KEYS = Object.keys(MODEL_CATALOG).sort((a, b) => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0));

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

/**
 * What may follow a model id and still name a snapshot of that same model: a date (`-2024-11-20`,
 * `-20250514`), a numeric revision (`-0613`, `-001`), `-latest`, or an `@`/`:` tag
 * (`claude-opus-4-5@20251101`). Anything else names another model: `gpt-5-pro` is not `gpt-5`, and
 * `claude-opus-4-6` is not `claude-opus-4` (contract review #10).
 */
const SNAPSHOT_SUFFIX = /^(?:-(?:\d{4}-\d{2}-\d{2}|\d{8}|\d{3,4}|latest)|[@:][a-z0-9][a-z0-9._-]*)$/;

/** Whether `normalized` is `key` or a dated or tagged snapshot of it. */
function isSnapshotOf(normalized: string, key: string): boolean {
  if (normalized === key) return true;
  return key.length > 0 && normalized.startsWith(key) && SNAPSHOT_SUFFIX.test(normalized.slice(key.length));
}

/**
 * Looks up catalog metadata by exact id or a dated/tagged snapshot of one
 * (`openai/gpt-4o-2024-11-20` -> `gpt-4o`). A sibling model (`gpt-5-pro`, `o3-pro`,
 * `gpt-4o-audio-preview`) is not its base model: it is not found.
 */
export function lookupModelCatalog(modelId: string): ModelCatalogEntry | undefined {
  if (typeof modelId !== 'string') return undefined;
  const normalized = normalizeModelId(modelId);
  if (normalized.length === 0) return undefined;
  if (Object.hasOwn(MODEL_CATALOG, normalized)) return MODEL_CATALOG[normalized];
  for (const key of SORTED_CATALOG_KEYS) {
    if (isSnapshotOf(normalized, key)) return MODEL_CATALOG[key];
  }
  return undefined;
}

/** Looks up list pricing by exact id or snapshot (`gpt-4o-2024-11-20` -> `gpt-4o`). */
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

/** A finite non-negative rate, or `undefined`. */
function validRate(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
}

/**
 * A configured price usable as is: finite non-negative input and output rates (and cached rate, when
 * set). Anything else is no price at all, so a typo can never make a model free or cost NaN
 * (contract review #12).
 */
function usablePricing(p: unknown): ModelPricing | undefined {
  if (p === null || typeof p !== 'object') return undefined;
  const r = p as Partial<Record<keyof ModelPricing, unknown>>;
  const input = validRate(r.inputUsdPerMillion);
  const output = validRate(r.outputUsdPerMillion);
  if (input === undefined || output === undefined) return undefined;
  const cached = validRate(r.cachedInputUsdPerMillion);
  if (r.cachedInputUsdPerMillion !== undefined && cached === undefined) return undefined;
  return {
    inputUsdPerMillion: input,
    outputUsdPerMillion: output,
    ...(cached !== undefined ? { cachedInputUsdPerMillion: cached } : {}),
  };
}

function lookupConfiguredModelPricing(
  modelId: string,
  map?: Readonly<Record<string, ModelPricing>>
): ModelPricing | undefined {
  if (!map || typeof map !== 'object') return undefined;
  // Own entries only: `toString` or `constructor` as a model id must not find Object.prototype's.
  const entries = Object.entries(map).filter(([, v]) => usablePricing(v) !== undefined);
  const own = (key: string): ModelPricing | undefined => {
    for (const [k, v] of entries) if (k === key) return usablePricing(v);
    return undefined;
  };
  const exact = own(modelId) ?? own(modelId.trim());
  if (exact) return exact;
  const lower = modelId.trim().toLowerCase();
  const normalized = normalizeModelId(modelId);
  for (const [k, v] of entries) {
    if (k.trim().toLowerCase() === lower || normalizeModelId(k) === normalized) return usablePricing(v);
  }
  // A configured rate for `gpt-4o` also covers its dated snapshots (`gpt-4o-2024-11-20`), and never
  // a sibling model (`gpt-4o-mini`, `gpt-4o-audio-preview`). Longest key first, then by name.
  const bySpecificity = entries
    .map(([k, v]) => [normalizeModelId(k), v] as const)
    .filter(([nk]) => nk.length > 0)
    .sort((a, b) => b[0].length - a[0].length || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  for (const [nk, v] of bySpecificity) {
    if (isSnapshotOf(normalized, nk)) return usablePricing(v);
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
  const inRate = validRate(configured?.inputUsdPerMillion) ?? 0;
  const outRate = validRate(configured?.outputUsdPerMillion) ?? 0;
  if (inRate > 0 || outRate > 0) {
    const cachedRate = validRate(configured?.cachedInputUsdPerMillion);
    return {
      inputUsdPerMillion: inRate,
      outputUsdPerMillion: outRate,
      ...(cachedRate !== undefined ? { cachedInputUsdPerMillion: cachedRate } : {}),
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
  const input = validRate(pricing.inputUsdPerMillion);
  const output = validRate(pricing.outputUsdPerMillion);
  if (input === undefined || output === undefined) return undefined;
  const cached = validRate(pricing.cachedInputUsdPerMillion);
  return {
    inputUsdPerToken: input / 1_000_000,
    outputUsdPerToken: output / 1_000_000,
    ...(cached !== undefined ? { cachedInputUsdPerToken: cached / 1_000_000 } : {}),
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
