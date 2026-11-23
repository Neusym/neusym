import { randomUUID } from 'node:crypto';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogle } from '@ai-sdk/google';
import { createOpenAI } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import {
  APICallError,
  type LanguageModelV4,
  type LanguageModelV4CallOptions,
  type LanguageModelV4FunctionTool,
  type LanguageModelV4Message,
  type LanguageModelV4Prompt,
  type LanguageModelV4ToolResultPart,
} from '@ai-sdk/provider';
import {
  buildModelDescriptor,
  estimateTokenCostUsd,
  isRetryableHttpStatus,
  lookupModelCatalog,
  MODEL_CONTRACT,
  ModelError,
  parseModelIdentifier,
  parseRetryAfterMs,
  pricingToPerToken,
  resolveModelPricing,
  stripJsonCodeFence,
  type ModelDescriptor,
  type ModelEngine,
  type ModelErrorCode,
  type ModelMessage,
  type ModelPrices,
  type ModelPricing,
  type ModelRequest,
  type ModelResponse,
  type ModelToolCallProposal,
  type ModelUsage,
} from '@nsym/contract-model';
import type { EngineDefinition, EngineManifest, RuntimeContext } from '@nsym/sdk';
import engineJson from '../engine.json' with { type: 'json' };

export const AI_SDK_MODEL_MANIFEST: EngineManifest = engineJson as EngineManifest;

export type AiSdkProviderKind = 'openai' | 'anthropic' | 'google' | 'openai-compatible';

export interface AiSdkProviderConfig {
  readonly kind: AiSdkProviderKind;
  readonly baseUrl?: string;
  /** Secret key name in `env.secrets` when loaded via profile (or pass `apiKey` directly in code). */
  readonly apiKeySecret?: string;
  readonly apiKey?: string;
  readonly headers?: Readonly<Record<string, string>>;
}

export interface AiSdkModelOptions {
  /** Default model id, optionally prefixed (`openai/gpt-4.1-mini`, `anthropic/claude-sonnet-4`, `google/gemini-2.5-flash`). */
  readonly defaultModel: string;
  /** Provider name used when a model id has no prefix and is not in the catalog. Default: `openai`. */
  readonly defaultProvider?: string;
  /** Named provider configurations (e.g. `openai`, `anthropic`, `google`, `ollama`, `openrouter`). */
  readonly providers?: Readonly<Record<string, AiSdkProviderConfig>>;
  /** Secrets map keyed by provider secret name (e.g. `apiKey`, `openaiApiKey`, `anthropicApiKey`, `googleApiKey`). */
  readonly secrets?: Readonly<Record<string, string | undefined>>;
  /** Per-model pricing overrides (exact or normalized model id; explicit `$0` is honored). */
  readonly modelPricing?: Readonly<Record<string, ModelPricing>>;
  /** Aborts a request that has not answered in this time. Default 120 000 ms. */
  readonly timeoutMs?: number;
  /** Injectable fetch forwarded to provider builders for offline tests. */
  readonly fetchFn?: typeof fetch;
  /** Optional custom resolver returning a `LanguageModelV4` directly (useful for tests or custom providers). */
  readonly resolveModel?: (providerName: string, modelId: string) => LanguageModelV4;
}

const DEFAULT_TIMEOUT_MS = 120_000;
const MALFORMED_TOOL_NAME = 'malformed_tool_call';

function fallbackCallId(prefix: string, index: number): string {
  return `${prefix}_${index}_${randomUUID().slice(0, 8)}`;
}

function parseToolArguments(raw: unknown): {
  args: Record<string, unknown>;
  argsParseError?: string;
} {
  if (raw === undefined || raw === null) return { args: {} };
  if (typeof raw === 'object') {
    return Array.isArray(raw)
      ? { args: {}, argsParseError: 'Tool arguments must be a JSON object.' }
      : { args: raw as Record<string, unknown> };
  }
  if (typeof raw !== 'string') {
    return { args: {}, argsParseError: `Tool arguments must be a JSON object, got ${typeof raw}.` };
  }
  if (raw.trim().length === 0) return { args: {} };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { args: {}, argsParseError: 'Tool arguments must be a JSON object.' };
    }
    return { args: parsed as Record<string, unknown> };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return { args: {}, argsParseError: `Tool arguments are not valid JSON: ${detail}` };
  }
}

function classifyHttpErrorCode(status: number | undefined): ModelErrorCode {
  if (status === 429) return 'MODEL_RATE_LIMITED';
  if (status === 408) return 'MODEL_TIMEOUT';
  if (status === 401 || status === 403) return 'MODEL_AUTH_ERROR';
  if (status !== undefined && status >= 400 && status < 500) return 'MODEL_HTTP_CLIENT_ERROR';
  if (status !== undefined && status >= 500) return 'MODEL_HTTP_SERVER_ERROR';
  return 'MODEL_CALL_FAILED';
}

function headerLookup(headers: Record<string, string> | undefined, name: string): string | undefined {
  if (!headers) return undefined;
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) return v;
  }
  return undefined;
}

/**
 * Translates Neusym `ModelMessage[]` into Vercel AI SDK `LanguageModelV4Prompt`.
 * Consecutive `tool` messages are grouped into a single `role: 'tool'` turn (required by Anthropic
 * and Google), and missing tool names are back-filled from the preceding assistant `toolCalls`.
 */
export function toV4Prompt(messages: readonly ModelMessage[]): LanguageModelV4Prompt {
  const prompt: LanguageModelV4Prompt = [];
  const toolNameByCallId = new Map<string, string>();

  for (const m of messages) {
    if (m.role === 'system') {
      prompt.push({ role: 'system', content: m.content });
      continue;
    }
    if (m.role === 'user') {
      prompt.push({ role: 'user', content: [{ type: 'text', text: m.content }] });
      continue;
    }
    if (m.role === 'assistant') {
      const parts: Extract<LanguageModelV4Message, { role: 'assistant' }>['content'] = [];
      if (m.content.length > 0) {
        parts.push({ type: 'text', text: m.content });
      }
      for (const tc of m.toolCalls ?? []) {
        const name = tc.toolName || MALFORMED_TOOL_NAME;
        toolNameByCallId.set(tc.id, name);
        parts.push({
          type: 'tool-call',
          toolCallId: tc.id,
          toolName: name,
          input: tc.args ?? {},
        });
      }
      if (parts.length === 0) {
        parts.push({ type: 'text', text: '' });
      }
      prompt.push({ role: 'assistant', content: parts });
      continue;
    }
    // role === 'tool'
    const callId = m.toolCallId ?? '';
    const toolName = m.name || toolNameByCallId.get(callId) || MALFORMED_TOOL_NAME;
    const part: LanguageModelV4ToolResultPart = {
      type: 'tool-result',
      toolCallId: callId,
      toolName,
      output: { type: 'text', value: m.content },
    };
    const prev = prompt[prompt.length - 1];
    if (prev && prev.role === 'tool') {
      prev.content.push(part);
    } else {
      prompt.push({ role: 'tool', content: [part] });
    }
  }
  return prompt;
}

type ProviderBuilder = (modelId: string) => LanguageModelV4;

/**
 * Proposal-only multi-provider model engine backed by Vercel AI SDK `@ai-sdk/provider` (`LanguageModelV4`).
 * Never executes tools or runs an agent loop: `harness` retains full control of steps, guards, and budgets.
 */
export class AiSdkModel implements ModelEngine {
  readonly id = 'model-ai-sdk';
  private readonly builders = new Map<string, ProviderBuilder>();

  constructor(private readonly options: AiSdkModelOptions) {}

  private resolveTarget(rawModelId?: string): { readonly providerName: string; readonly modelId: string; readonly fullId: string } {
    const fullId = rawModelId ?? this.options.defaultModel;
    const parsed = parseModelIdentifier(fullId);
    const catalog = lookupModelCatalog(fullId);
    const providerName = parsed.provider ?? this.options.defaultProvider ?? catalog?.provider ?? 'openai';
    const normalizedProvider = providerName === 'gemini' ? 'google' : providerName;
    return { providerName: normalizedProvider, modelId: parsed.modelId, fullId };
  }

  private secretFor(providerName: string, cfg?: AiSdkProviderConfig): string | undefined {
    if (cfg?.apiKey !== undefined) return cfg.apiKey;
    const secrets = this.options.secrets;
    if (!secrets) return undefined;
    if (cfg?.apiKeySecret && secrets[cfg.apiKeySecret]) return secrets[cfg.apiKeySecret];
    const candidates = [
      `${providerName}ApiKey`,
      `${providerName}_api_key`,
      'apiKey',
    ];
    for (const key of candidates) {
      if (secrets[key]) return secrets[key];
    }
    return undefined;
  }

  private getLanguageModel(providerName: string, modelId: string): LanguageModelV4 {
    if (this.options.resolveModel) {
      return this.options.resolveModel(providerName, modelId);
    }
    let builder = this.builders.get(providerName);
    if (!builder) {
      const cfg = this.options.providers?.[providerName];
      const kind: AiSdkProviderKind =
        cfg?.kind ??
        (providerName === 'openai' || providerName === 'anthropic' || providerName === 'google'
          ? providerName
          : 'openai-compatible');
      const apiKey = this.secretFor(providerName, cfg);
      const headers = cfg?.headers ? { ...cfg.headers } : undefined;
      const fetchFn = this.options.fetchFn;

      if (kind === 'openai') {
        const provider = createOpenAI({
          ...(apiKey !== undefined ? { apiKey } : {}),
          ...(cfg?.baseUrl !== undefined ? { baseURL: cfg.baseUrl } : {}),
          ...(headers !== undefined ? { headers } : {}),
          ...(fetchFn !== undefined ? { fetch: fetchFn } : {}),
        });
        builder = (id) => provider.languageModel(id);
      } else if (kind === 'anthropic') {
        const provider = createAnthropic({
          ...(apiKey !== undefined ? { apiKey } : {}),
          ...(cfg?.baseUrl !== undefined ? { baseURL: cfg.baseUrl } : {}),
          ...(headers !== undefined ? { headers } : {}),
          ...(fetchFn !== undefined ? { fetch: fetchFn } : {}),
        });
        builder = (id) => provider.languageModel(id);
      } else if (kind === 'google') {
        const provider = createGoogle({
          ...(apiKey !== undefined ? { apiKey } : {}),
          ...(cfg?.baseUrl !== undefined ? { baseURL: cfg.baseUrl } : {}),
          ...(headers !== undefined ? { headers } : {}),
          ...(fetchFn !== undefined ? { fetch: fetchFn } : {}),
        });
        builder = (id) => provider.languageModel(id);
      } else {
        if (!cfg?.baseUrl) {
          throw new ModelError(
            `Provider "${providerName}" uses kind "openai-compatible" and requires a configured baseUrl.`,
            {
              code: 'MODEL_HTTP_CLIENT_ERROR',
              retryable: false,
              provider: providerName,
              modelId,
            }
          );
        }
        const provider = createOpenAICompatible({
          name: providerName,
          baseURL: cfg.baseUrl,
          ...(apiKey !== undefined ? { apiKey } : {}),
          ...(headers !== undefined ? { headers } : {}),
          ...(fetchFn !== undefined ? { fetch: fetchFn } : {}),
        });
        builder = (id) => provider.chatModel(id);
      }
      this.builders.set(providerName, builder);
    }
    return builder(modelId);
  }

  async pricing(_ctx: RuntimeContext, modelId?: string): Promise<ModelPrices | undefined> {
    const target = this.resolveTarget(modelId);
    const resolved = resolveModelPricing(target.fullId, { modelPricing: this.options.modelPricing });
    return pricingToPerToken(resolved);
  }

  async describeModel(_ctx: RuntimeContext, modelId?: string): Promise<ModelDescriptor | undefined> {
    const target = this.resolveTarget(modelId);
    return buildModelDescriptor(target.fullId, { modelPricing: this.options.modelPricing }, target.providerName);
  }

  async propose(request: ModelRequest, ctx: RuntimeContext): Promise<ModelResponse> {
    const target = this.resolveTarget(request.model);
    const languageModel = this.getLanguageModel(target.providerName, target.modelId);
    const catalog = lookupModelCatalog(target.fullId);
    const caps = catalog?.capabilities;

    const tools: LanguageModelV4FunctionTool[] | undefined = request.tools?.length
      ? request.tools.map((t) => ({
          type: 'function',
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema as LanguageModelV4FunctionTool['inputSchema'],
        }))
      : undefined;

    const timeoutSignal = AbortSignal.timeout(this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    const abortSignal = request.signal ? AbortSignal.any([request.signal, timeoutSignal]) : timeoutSignal;

    const providerKind: AiSdkProviderKind =
      this.options.providers?.[target.providerName]?.kind ??
      (target.providerName === 'openai' || target.providerName === 'anthropic' || target.providerName === 'google'
        ? target.providerName
        : 'openai-compatible');

    const callOptions: LanguageModelV4CallOptions = {
      prompt: toV4Prompt(request.messages),
      ...(tools ? { tools } : {}),
      ...(request.responseSchema
        ? {
            responseFormat: {
              type: 'json',
              name: 'response',
              schema: request.responseSchema as NonNullable<
                Extract<NonNullable<LanguageModelV4CallOptions['responseFormat']>, { type: 'json' }>['schema']
              >,
            },
          }
        : {}),
      ...(request.responseSchemaStrict === true && providerKind === 'openai-compatible'
        ? { providerOptions: { [target.providerName]: { strictJsonSchema: true } } }
        : {}),
      ...(request.maxTokens !== undefined ? { maxOutputTokens: request.maxTokens } : {}),
      ...(request.temperature !== undefined && caps?.supportsTemperature !== false
        ? { temperature: request.temperature }
        : {}),
      ...(request.reasoningEffort !== undefined ? { reasoning: request.reasoningEffort } : {}),
      headers: { 'x-trace-id': ctx.traceId },
      abortSignal,
    };

    let result;
    try {
      result = await languageModel.doGenerate(callOptions);
    } catch (err) {
      if (err instanceof ModelError) throw err;
      if (APICallError.isInstance(err)) {
        const status = err.statusCode;
        const code = classifyHttpErrorCode(status);
        const retryable = status !== undefined ? isRetryableHttpStatus(status) : err.isRetryable;
        const retryAfterMs = parseRetryAfterMs(headerLookup(err.responseHeaders, 'retry-after'), ctx.nowMs());
        throw new ModelError(`AI SDK request failed (${status ?? 'network'}): ${err.message}`, {
          code,
          ...(status !== undefined ? { statusCode: status } : {}),
          retryable,
          ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
          provider: target.providerName,
          modelId: target.fullId,
          cause: err,
        });
      }
      const name = err !== null && typeof err === 'object' ? (err as { name?: unknown }).name : undefined;
      const isTimeout = name === 'TimeoutError' || name === 'AbortError';
      const detail = err instanceof Error ? err.message : String(err);
      throw new ModelError(
        `AI SDK request ${isTimeout ? 'timed out' : 'failed'} for model "${target.fullId}": ${detail}`,
        {
          code: isTimeout ? 'MODEL_TIMEOUT' : 'MODEL_NETWORK_ERROR',
          retryable: !request.signal?.aborted,
          provider: target.providerName,
          modelId: target.fullId,
          cause: err,
        }
      );
    }

    const resolvedModelId = result.response?.modelId ?? target.fullId;
    const pricing = resolveModelPricing(resolvedModelId, { modelPricing: this.options.modelPricing });

    const rawInTotal = result.usage.inputTokens.total;
    const cacheRead = result.usage.inputTokens.cacheRead;
    const noCache = result.usage.inputTokens.noCache;
    const inputTokens =
      typeof rawInTotal === 'number' && Number.isFinite(rawInTotal) && rawInTotal >= 0
        ? rawInTotal
        : Math.max(0, (noCache ?? 0) + (cacheRead ?? 0));

    const rawOutTotal = result.usage.outputTokens.total;
    const reasoningTokensRaw = result.usage.outputTokens.reasoning;
    const outputTokens =
      typeof rawOutTotal === 'number' && Number.isFinite(rawOutTotal) && rawOutTotal >= 0
        ? rawOutTotal
        : Math.max(0, (result.usage.outputTokens.text ?? 0) + (reasoningTokensRaw ?? 0));

    const cachedInputTokens =
      typeof cacheRead === 'number' && Number.isFinite(cacheRead) && cacheRead > 0 ? cacheRead : undefined;
    const reasoningTokens =
      typeof reasoningTokensRaw === 'number' && Number.isFinite(reasoningTokensRaw) && reasoningTokensRaw > 0
        ? reasoningTokensRaw
        : undefined;

    const rawCost = (result.usage.raw as { cost?: unknown } | undefined)?.cost;
    const hasProviderCost = typeof rawCost === 'number' && Number.isFinite(rawCost) && rawCost >= 0;
    const costUsd = hasProviderCost
      ? rawCost
      : estimateTokenCostUsd(inputTokens, outputTokens, pricing, cachedInputTokens ?? 0);
    const usage: ModelUsage = {
      inputTokens,
      outputTokens,
      costUsd,
      ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
      ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
      costSource: hasProviderCost ? 'provider' : pricing.source,
    };

    if (result.finishReason.unified === 'content-filter') {
      throw new ModelError(`AI SDK response for model "${resolvedModelId}" was blocked by content_filter.`, {
        code: 'MODEL_CONTENT_FILTERED',
        retryable: false,
        provider: target.providerName,
        modelId: resolvedModelId,
        usage,
      });
    }
    if (result.finishReason.unified === 'error') {
      throw new ModelError(`AI SDK response for model "${resolvedModelId}" terminated with provider error.`, {
        code: 'MODEL_HTTP_SERVER_ERROR',
        retryable: true,
        provider: target.providerName,
        modelId: resolvedModelId,
        usage,
      });
    }

    const textParts: string[] = [];
    const reasoningParts: string[] = [];
    const toolCalls: ModelToolCallProposal[] = [];

    for (const part of result.content) {
      if (part.type === 'text') {
        textParts.push(part.text);
      } else if (part.type === 'reasoning') {
        reasoningParts.push(part.text);
      } else if (part.type === 'tool-call') {
        const index = toolCalls.length;
        if (!part.toolName || part.toolName.length === 0) {
          toolCalls.push({
            id: part.toolCallId || fallbackCallId('malformed', index),
            toolName: '',
            args: {},
            argsParseError: 'Malformed tool call in model response: missing toolName.',
          });
        } else {
          toolCalls.push({
            id: part.toolCallId || fallbackCallId('call', index),
            toolName: part.toolName,
            ...parseToolArguments(part.input),
          });
        }
      }
    }

    const text = textParts.length > 0 ? textParts.join('') : undefined;
    const reasoning = reasoningParts.length > 0 ? reasoningParts.join('\n') : undefined;

    let structured: unknown;
    const structuredCandidate = result.structuredOutputText ?? text;
    if (request.responseSchema && structuredCandidate !== undefined && structuredCandidate.length > 0) {
      try {
        structured = JSON.parse(stripJsonCodeFence(structuredCandidate));
      } catch {
        // Leave structured undefined when content is plain text
      }
    }

    const finishReason =
      result.finishReason.unified === 'length'
        ? 'length'
        : toolCalls.length > 0 || result.finishReason.unified === 'tool-calls'
          ? 'tool_calls'
          : 'stop';

    const requestId = result.response?.id ?? headerLookup(result.response?.headers, 'x-request-id');

    return {
      modelId: resolvedModelId,
      provider: target.providerName,
      ...(typeof requestId === 'string' && requestId.length > 0 ? { requestId } : {}),
      text,
      ...(reasoning !== undefined ? { reasoning } : {}),
      structured,
      toolCalls,
      usage,
      finishReason,
    };
  }
}

export function createAiSdkModel(options: AiSdkModelOptions): AiSdkModel {
  return new AiSdkModel(options);
}

export const aiSdkModelEngine: EngineDefinition<AiSdkModel> = {
  manifest: AI_SDK_MODEL_MANIFEST,
  contract: MODEL_CONTRACT,
  create(env, config) {
    return new AiSdkModel({
      defaultModel: config.defaultModel as string,
      defaultProvider: config.defaultProvider as string | undefined,
      providers: config.providers as Readonly<Record<string, AiSdkProviderConfig>> | undefined,
      secrets: env.secrets,
      modelPricing: config.modelPricing as Readonly<Record<string, ModelPricing>> | undefined,
      timeoutMs: config.timeoutMs as number | undefined,
      fetchFn: env.runtime?.fetchFn as typeof fetch | undefined,
      resolveModel: env.runtime?.resolveModel as ((providerName: string, modelId: string) => LanguageModelV4) | undefined,
    });
  },
};

export default aiSdkModelEngine;
