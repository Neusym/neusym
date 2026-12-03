import { randomUUID } from 'node:crypto';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogle } from '@ai-sdk/google';
import { createOpenAI } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import {
  APICallError,
  type LanguageModelV4,
  type LanguageModelV4CallOptions,
  type LanguageModelV4FilePart,
  type LanguageModelV4FinishReason,
  type LanguageModelV4FunctionTool,
  type LanguageModelV4Message,
  type LanguageModelV4Prompt,
  type LanguageModelV4StreamPart,
  type LanguageModelV4ToolResultPart,
  type LanguageModelV4Usage,
} from '@ai-sdk/provider';
import {
  isRetryableHttpStatus,
  MODEL_CONTRACT,
  ModelError,
  parseRetryAfterMs,
  stripJsonCodeFence,
  type ModelDescriptor,
  type ModelDriver,
  type ModelErrorCode,
  type ModelMessage,
  type ModelPrices,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamChunk,
  type ModelToolCallProposal,
  type ModelUsage,
} from '@neusym/contract-model';
import {
  buildModelDescriptor,
  estimateTokenCostUsd,
  lookupModelCatalog,
  parseModelIdentifier,
  pricingToPerToken,
  resolveModelPricing,
  type ModelPricing,
} from '@neusym/lib-model-catalog';
import type { DriverDefinition, DriverManifest, RuntimeContext } from '@neusym/sdk';
import driverJson from '../driver.json' with { type: 'json' };

export const AI_SDK_MODEL_MANIFEST: DriverManifest = driverJson as DriverManifest;

export type AiSdkProviderKind = 'openai' | 'anthropic' | 'google' | 'openai-compatible';

export interface AiSdkProviderConfig {
  readonly kind: AiSdkProviderKind;
  readonly baseUrl?: string;
  /** Secret key name in `env.secrets` when loaded via profile (or pass `apiKey` directly in code). */
  readonly apiKeySecret?: string;
  readonly apiKey?: string;
  readonly headers?: Readonly<Record<string, string>>;
  /** Allow a plaintext `http://` baseUrl to a host other than this machine (default false). */
  readonly allowInsecureHttp?: boolean;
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
  /** Largest response body taken from a provider, streamed bodies included (default 8 MiB). */
  readonly maxResponseBytes?: number;
  /** Injectable fetch forwarded to provider builders for offline tests. */
  readonly fetchFn?: typeof fetch;
  /** Optional custom resolver returning a `LanguageModelV4` directly (useful for tests or custom providers). */
  readonly resolveModel?: (providerName: string, modelId: string) => LanguageModelV4;
}

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const MALFORMED_TOOL_NAME = 'malformed_tool_call';

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]';
}

/** A configured baseUrl must be https, or http to this machine, unless the provider opts out. */
function checkBaseUrl(providerName: string, cfg: AiSdkProviderConfig): void {
  if (cfg.baseUrl === undefined) return;
  let parsed: URL;
  try {
    parsed = new URL(cfg.baseUrl);
  } catch {
    throw new Error(`model-ai-sdk provider "${providerName}" baseUrl "${cfg.baseUrl}" is not a valid URL.`);
  }
  if (parsed.protocol === 'https:') return;
  if (parsed.protocol === 'http:' && (isLoopbackHost(parsed.hostname) || cfg.allowInsecureHttp === true)) return;
  throw new Error(
    `model-ai-sdk provider "${providerName}" baseUrl "${cfg.baseUrl}" must use https:// for hosts other than this machine (set allowInsecureHttp: true to opt out).`
  );
}

/**
 * The fetch the providers get. It never follows a redirect: fetch would send the API key to
 * wherever Location points (it strips Authorization across origins, but not `x-api-key` or
 * `x-goog-api-key`), so a redirect fails the call. And it ends a response body past `maxBytes`,
 * streamed ones included, so a provider cannot fill memory.
 */
function guardedFetch(inner: typeof fetch, providerName: string, maxBytes: number): typeof fetch {
  const tooLarge = (status: number): ModelError =>
    new ModelError(`AI SDK response from provider "${providerName}" exceeded ${maxBytes} byte limit.`, {
      code: 'MODEL_INVALID_RESPONSE',
      statusCode: status,
      retryable: false,
      provider: providerName,
    });
  return async (input, init) => {
    const resp = await inner(input, { ...init, redirect: 'manual' });
    if (resp.type === 'opaqueredirect' || (resp.status >= 300 && resp.status < 400)) {
      await resp.body?.cancel().catch(() => undefined);
      throw new ModelError(
        `AI SDK request to provider "${providerName}" received redirect (${resp.status}), which is refused to protect credentials.`,
        { code: 'MODEL_HTTP_CLIENT_ERROR', statusCode: resp.status, retryable: false, provider: providerName }
      );
    }
    const declared = resp.headers.get('content-length');
    if (declared !== null && /^\d+$/.test(declared.trim()) && Number(declared.trim()) > maxBytes) {
      await resp.body?.cancel().catch(() => undefined);
      throw tooLarge(resp.status);
    }
    if (!resp.body) return resp;
    let total = 0;
    const bounded = resp.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          total += chunk.byteLength;
          if (total > maxBytes) {
            controller.error(tooLarge(resp.status));
            return;
          }
          controller.enqueue(chunk);
        },
      })
    );
    return new Response(bounded, { status: resp.status, statusText: resp.statusText, headers: resp.headers });
  };
}

/** The ModelError behind an error the AI SDK wrapped (as an APICallError's cause, say), if any. */
function modelErrorIn(err: unknown): ModelError | undefined {
  let current: unknown = err;
  for (let depth = 0; depth < 5 && current !== null && typeof current === 'object'; depth++) {
    if (current instanceof ModelError) return current;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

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
      if (m.parts && m.parts.length > 0) {
        const contentParts: Array<{ type: 'text'; text: string } | LanguageModelV4FilePart> = [];
        const hasTextPart = m.parts.some((p) => p.type === 'text');
        if (!hasTextPart && m.content.length > 0) {
          contentParts.push({ type: 'text', text: m.content });
        }
        for (const part of m.parts) {
          if (part.type === 'text') {
            contentParts.push({ type: 'text', text: part.text });
          } else if (part.type === 'file') {
            contentParts.push({
              type: 'file',
              mediaType: part.mediaType,
              data: { type: 'data', data: part.data },
              ...(part.filename !== undefined ? { filename: part.filename } : {}),
            });
          } else {
            throw new ModelError(
              `Unresolved blob content part (sha256: ${part.sha256}); hydrate via blobs@1 before calling model@1.`,
              { code: 'MODEL_HTTP_CLIENT_ERROR', retryable: false }
            );
          }
        }
        prompt.push({
          role: 'user',
          content: contentParts.length > 0 ? contentParts : [{ type: 'text', text: m.content }],
        });
      } else {
        prompt.push({ role: 'user', content: [{ type: 'text', text: m.content }] });
      }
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
 * Proposal-only multi-provider model driver backed by Vercel AI SDK `@ai-sdk/provider` (`LanguageModelV4`).
 * Never executes tools or runs an agent loop: `harness` retains full control of steps, guards, and budgets.
 */
export class AiSdkModel implements ModelDriver {
  readonly id = 'model-ai-sdk';
  private readonly builders = new Map<string, ProviderBuilder>();
  /** The leased API keys; replaced by `updateSecrets` when the vault rotates them. */
  private secrets: Readonly<Record<string, string | undefined>> | undefined;

  constructor(private readonly options: AiSdkModelOptions) {
    this.secrets = options.secrets;
    for (const [providerName, cfg] of Object.entries(options.providers ?? {})) checkBaseUrl(providerName, cfg);
  }

  /**
   * Takes rotated API keys (the loader calls this when the vault hands out new ones). Providers are
   * built again with them for every request from now on; a request already sent finishes with the
   * key it went out with. A key that is set now but missing or empty in `secrets` would turn later
   * requests anonymous, so it is refused and nothing changes.
   */
  updateSecrets(secrets: Readonly<Record<string, string>>): void {
    for (const [name, value] of Object.entries(this.secrets ?? {})) {
      if (typeof value !== 'string' || value.length === 0) continue;
      const next = Object.hasOwn(secrets, name) ? secrets[name] : undefined;
      if (typeof next !== 'string' || next.length === 0) {
        throw new Error(`model-ai-sdk was given no "${name}" to rotate to; it keeps the current key.`);
      }
    }
    this.secrets = Object.freeze({ ...secrets });
    this.builders.clear();
  }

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
    const secrets = this.secrets;
    if (!secrets) return undefined;
    // Own keys only: a name such as "toString" must not pick up Object.prototype's function.
    const read = (key: string): string | undefined => {
      const value = Object.hasOwn(secrets, key) ? secrets[key] : undefined;
      return typeof value === 'string' && value.length > 0 ? value : undefined;
    };
    if (cfg?.apiKeySecret && read(cfg.apiKeySecret)) return read(cfg.apiKeySecret);
    const candidates = [
      `${providerName}ApiKey`,
      `${providerName}_api_key`,
      'apiKey',
    ];
    for (const key of candidates) {
      if (read(key)) return read(key);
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
      const fetchFn = guardedFetch(
        this.options.fetchFn ?? globalThis.fetch,
        providerName,
        Math.max(1024, Math.floor(this.options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES))
      );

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

    const mapProviderError = (err: unknown): never => {
      const own = modelErrorIn(err);
      if (own) throw own;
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
    };

    const buildFinalResponse = (assembled: {
      readonly resolvedModelId: string;
      readonly requestId?: string;
      readonly usage: LanguageModelV4Usage | undefined;
      readonly finishReason: LanguageModelV4FinishReason | undefined;
      readonly textParts: readonly string[];
      readonly reasoningParts: readonly string[];
      readonly toolCalls: readonly ModelToolCallProposal[];
      readonly structuredOutputText?: string;
    }): ModelResponse => {
      const pricing = resolveModelPricing(assembled.resolvedModelId, { modelPricing: this.options.modelPricing });

      const rawInTotal = assembled.usage?.inputTokens.total;
      const cacheRead = assembled.usage?.inputTokens.cacheRead;
      const noCache = assembled.usage?.inputTokens.noCache;
      const inputTokens =
        typeof rawInTotal === 'number' && Number.isFinite(rawInTotal) && rawInTotal >= 0
          ? rawInTotal
          : Math.max(0, (noCache ?? 0) + (cacheRead ?? 0));

      const rawOutTotal = assembled.usage?.outputTokens.total;
      const reasoningTokensRaw = assembled.usage?.outputTokens.reasoning;
      const outputTokens =
        typeof rawOutTotal === 'number' && Number.isFinite(rawOutTotal) && rawOutTotal >= 0
          ? rawOutTotal
          : Math.max(0, (assembled.usage?.outputTokens.text ?? 0) + (reasoningTokensRaw ?? 0));

      const cachedInputTokens =
        typeof cacheRead === 'number' && Number.isFinite(cacheRead) && cacheRead > 0 ? cacheRead : undefined;
      const reasoningTokens =
        typeof reasoningTokensRaw === 'number' && Number.isFinite(reasoningTokensRaw) && reasoningTokensRaw > 0
          ? reasoningTokensRaw
          : undefined;

      const rawCost = (assembled.usage?.raw as { cost?: unknown } | undefined)?.cost;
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

      const unified = assembled.finishReason?.unified ?? 'stop';
      if (unified === 'content-filter') {
        throw new ModelError(`AI SDK response for model "${assembled.resolvedModelId}" was blocked by content_filter.`, {
          code: 'MODEL_CONTENT_FILTERED',
          retryable: false,
          provider: target.providerName,
          modelId: assembled.resolvedModelId,
          usage,
        });
      }
      if (unified === 'error') {
        throw new ModelError(`AI SDK response for model "${assembled.resolvedModelId}" terminated with provider error.`, {
          code: 'MODEL_HTTP_SERVER_ERROR',
          retryable: true,
          provider: target.providerName,
          modelId: assembled.resolvedModelId,
          usage,
        });
      }

      const text = assembled.textParts.length > 0 ? assembled.textParts.join('') : undefined;
      const reasoning = assembled.reasoningParts.length > 0 ? assembled.reasoningParts.join('\n') : undefined;

      let structured: unknown;
      const structuredCandidate = assembled.structuredOutputText ?? text;
      if (request.responseSchema && structuredCandidate !== undefined && structuredCandidate.length > 0) {
        try {
          structured = JSON.parse(stripJsonCodeFence(structuredCandidate));
        } catch {
          // Leave structured undefined when content is plain text
        }
      }

      const finishReason =
        unified === 'length'
          ? 'length'
          : assembled.toolCalls.length > 0 || unified === 'tool-calls'
            ? 'tool_calls'
            : 'stop';

      return {
        modelId: assembled.resolvedModelId,
        provider: target.providerName,
        ...(typeof assembled.requestId === 'string' && assembled.requestId.length > 0
          ? { requestId: assembled.requestId }
          : {}),
        text,
        ...(reasoning !== undefined ? { reasoning } : {}),
        structured,
        toolCalls: assembled.toolCalls,
        usage,
        finishReason,
      };
    };

    if (request.onStreamChunk !== undefined && typeof languageModel.doStream === 'function') {
      const emitChunk = (chunk: ModelStreamChunk): void => {
        try {
          request.onStreamChunk?.(chunk);
        } catch {
          // A failing UI stream listener must not break model execution.
        }
      };

      const textParts: string[] = [];
      const reasoningParts: string[] = [];
      const toolCalls: ModelToolCallProposal[] = [];
      const seenToolCallIds = new Set<string>();
      const streamedToolInputs = new Map<string, { toolName: string; raw: string }>();
      let resolvedModelId = target.fullId;
      let requestId: string | undefined;
      let finishUsage: LanguageModelV4Usage | undefined;
      let finishReason: LanguageModelV4FinishReason | undefined;

      try {
        const streamResult = await languageModel.doStream(callOptions);
        requestId = headerLookup(streamResult.response?.headers, 'x-request-id');
        const reader = streamResult.stream.getReader();
        let drained = false;
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) {
              drained = true;
              break;
            }
            const part: LanguageModelV4StreamPart = value;
            if (part.type === 'response-metadata') {
              if (typeof part.modelId === 'string' && part.modelId.length > 0) resolvedModelId = part.modelId;
              if (typeof part.id === 'string' && part.id.length > 0) requestId = part.id;
            } else if (part.type === 'text-delta') {
              if (part.delta.length > 0) {
                textParts.push(part.delta);
                emitChunk({ type: 'text_delta', delta: part.delta });
              }
            } else if (part.type === 'reasoning-delta') {
              if (part.delta.length > 0) {
                reasoningParts.push(part.delta);
                emitChunk({ type: 'reasoning_delta', delta: part.delta });
              }
            } else if (part.type === 'tool-input-start') {
              streamedToolInputs.set(part.id, { toolName: part.toolName, raw: '' });
            } else if (part.type === 'tool-input-delta') {
              const tracked = streamedToolInputs.get(part.id);
              if (tracked) tracked.raw += part.delta;
              emitChunk({
                type: 'tool_call_delta',
                id: part.id,
                ...(tracked?.toolName ? { toolName: tracked.toolName } : {}),
                argumentsDelta: part.delta,
              });
            } else if (part.type === 'tool-call') {
              const index = toolCalls.length;
              const id = part.toolCallId || fallbackCallId(part.toolName ? 'call' : 'malformed', index);
              seenToolCallIds.add(id);
              if (!part.toolName || part.toolName.length === 0) {
                toolCalls.push({
                  id,
                  toolName: '',
                  args: {},
                  argsParseError: 'Malformed tool call in model response: missing toolName.',
                });
              } else {
                toolCalls.push({
                  id,
                  toolName: part.toolName,
                  ...parseToolArguments(part.input),
                });
              }
            } else if (part.type === 'finish') {
              finishUsage = part.usage;
              finishReason = part.finishReason;
            } else if (part.type === 'error') {
              throw part.error;
            }
          }
        } finally {
          // Leaving early (an error part, a failed read) cancels the stream, which ends the
          // provider's HTTP response instead of leaving it open and unread.
          if (!drained) await reader.cancel().catch(() => undefined);
          reader.releaseLock();
        }
      } catch (err) {
        throw mapProviderError(err);
      }

      for (const [id, entry] of streamedToolInputs) {
        if (seenToolCallIds.has(id)) continue;
        if (!entry.toolName) {
          toolCalls.push({
            id: id || fallbackCallId('malformed', toolCalls.length),
            toolName: '',
            args: {},
            argsParseError: 'Malformed tool call in model response: missing toolName.',
          });
        } else {
          toolCalls.push({
            id: id || fallbackCallId('call', toolCalls.length),
            toolName: entry.toolName,
            ...parseToolArguments(entry.raw),
          });
        }
      }

      return buildFinalResponse({
        resolvedModelId,
        ...(requestId !== undefined ? { requestId } : {}),
        usage: finishUsage,
        finishReason,
        textParts,
        reasoningParts,
        toolCalls,
      });
    }

    let result;
    try {
      result = await languageModel.doGenerate(callOptions);
    } catch (err) {
      throw mapProviderError(err);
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

    return buildFinalResponse({
      resolvedModelId: result.response?.modelId ?? target.fullId,
      requestId: result.response?.id ?? headerLookup(result.response?.headers, 'x-request-id'),
      usage: result.usage,
      finishReason: result.finishReason,
      textParts,
      reasoningParts,
      toolCalls,
      ...(result.structuredOutputText !== undefined ? { structuredOutputText: result.structuredOutputText } : {}),
    });
  }
}

export function createAiSdkModel(options: AiSdkModelOptions): AiSdkModel {
  return new AiSdkModel(options);
}

export const aiSdkModelDriver: DriverDefinition<AiSdkModel> = {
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
      ...(typeof config.maxResponseBytes === 'number' ? { maxResponseBytes: config.maxResponseBytes } : {}),
      fetchFn: env.runtime?.fetchFn as typeof fetch | undefined,
      resolveModel: env.runtime?.resolveModel as ((providerName: string, modelId: string) => LanguageModelV4) | undefined,
    });
  },
};

export default aiSdkModelDriver;
