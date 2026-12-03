import { randomUUID } from 'node:crypto';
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
  lookupModelPricing,
  MODEL_CATALOG,
  MODEL_PRICING_CATALOG,
  parseModelIdentifier,
  pricingToPerToken,
  resolveModelPricing,
  type ModelCatalogEntry,
  type ModelPricing,
  type ResolvedModelPricing,
} from '@neusym/lib-model-catalog';
import type { DriverDefinition, DriverManifest, RuntimeContext } from '@neusym/sdk';
import driverJson from '../driver.json' with { type: 'json' };

export {
  buildModelDescriptor,
  estimateTokenCostUsd,
  isRetryableHttpStatus,
  lookupModelCatalog,
  lookupModelPricing,
  MODEL_CATALOG,
  MODEL_PRICING_CATALOG,
  parseModelIdentifier,
  parseRetryAfterMs,
  resolveModelPricing,
  stripJsonCodeFence,
  type ModelCatalogEntry,
  type ModelPricing,
  type ResolvedModelPricing,
};

export const OPENAI_COMPAT_MODEL_MANIFEST: DriverManifest = driverJson as DriverManifest;

export interface OpenAiCompatModelOptions {
  baseUrl: string;
  defaultModel: string;
  apiKey?: string;
  /** Optional provider label for telemetry (e.g. `openrouter`, `ollama`, `litellm`). */
  provider?: string;
  /** Optional fallback pricing in USD per 1M tokens for single-model bindings. */
  inputUsdPerMillion?: number;
  outputUsdPerMillion?: number;
  cachedInputUsdPerMillion?: number;
  /** Per-model pricing overrides (exact or normalized model id; explicit `$0` is honored). */
  modelPricing?: Readonly<Record<string, ModelPricing>>;
  /** Optional extra headers sent on every request (e.g. OpenRouter `HTTP-Referer`/`X-Title`). */
  defaultHeaders?: Readonly<Record<string, string>>;
  /** Injectable fetch for offline contract/unit tests. */
  fetchFn?: typeof fetch;
  /** Aborts a request that has not answered in this time. Default 120 000 ms. */
  timeoutMs?: number;
  /**
   * For a streamed answer, once its headers are in: the longest gap between two chunks (default
   * `timeoutMs`). The stream as a whole is limited by `maxStreamMs` instead of `timeoutMs`.
   */
  streamIdleTimeoutMs?: number;
  /** The longest a streamed answer may run (default 1 800 000 ms). */
  maxStreamMs?: number;
  /** Maximum response body size in bytes before aborting (default 8 MiB). */
  maxResponseBytes?: number;
  /** Allow plaintext `http://` to non-loopback model gateways (default false). */
  allowInsecureHttp?: boolean;
  /**
   * When true, forward run identity headers (`x-neusym-tenant-id`, `x-neusym-task-id`, `x-neusym-run-id`,
   * `x-neusym-claim-epoch`, `x-neusym-budget-scope`) to an upstream model gateway/proxy.
   */
  forwardRunIdentity?: boolean;
}

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_STREAM_MS = 1_800_000;

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]';
}

async function readBoundedText(
  resp: Response,
  maxBytes: number,
  provider: string,
  modelId: string
): Promise<string> {
  const contentLen = resp.headers?.get?.('content-length');
  if (contentLen !== null && contentLen !== undefined && /^\d+$/.test(contentLen.trim())) {
    if (Number(contentLen.trim()) > maxBytes) {
      await resp.body?.cancel().catch(() => undefined);
      throw new ModelError(`OpenAI-compat response exceeded ${maxBytes} byte limit.`, {
        code: 'MODEL_INVALID_RESPONSE',
        statusCode: resp.status,
        retryable: false,
        provider,
        modelId,
      });
    }
  }
  if (!resp.body || typeof resp.body.getReader !== 'function') {
    const text = await resp.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new ModelError(`OpenAI-compat response exceeded ${maxBytes} byte limit.`, {
        code: 'MODEL_INVALID_RESPONSE',
        statusCode: resp.status,
        retryable: false,
        provider,
        modelId,
      });
    }
    return text;
  }
  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new ModelError(`OpenAI-compat response exceeded ${maxBytes} byte limit.`, {
          code: 'MODEL_INVALID_RESPONSE',
          statusCode: resp.status,
          retryable: false,
          provider,
          modelId,
        });
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

/** Parses a tool call's raw arguments; a non-object or invalid JSON is reported, not thrown. */
function parseToolArguments(raw: unknown): {
  args: Record<string, unknown>;
  argsParseError?: string;
} {
  if (raw === undefined || raw === null) return { args: {} };
  // Some compatible servers send the arguments already decoded.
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

/** The name a nameless (malformed) tool call is echoed back under. */
const MALFORMED_TOOL_NAME = 'malformed_tool_call';

/**
 * An id for a tool call the server sent without one. `call_<index>` alone repeats on every step, so
 * tool_call_ids (and the context items keyed by them) would collide across a conversation.
 */
function fallbackCallId(prefix: string, index: number): string {
  return `${prefix}_${index}_${randomUUID().slice(0, 8)}`;
}

interface OpenAiChatResponse {
  id?: string;
  model?: string;
  choices?: Array<{
    finish_reason?: string;
    message?: {
      content?: string | null;
      reasoning?: string | null;
      reasoning_content?: string | null;
      tool_calls?: Array<{
        id: string;
        function: {
          name: string;
          arguments: unknown;
        };
      }>;
    };
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    /** Gateway-reported USD cost (OpenRouter, LiteLLM, Portkey). */
    cost?: number;
    prompt_tokens_details?: {
      cached_tokens?: number;
    };
    completion_tokens_details?: {
      reasoning_tokens?: number;
    };
  };
}

interface OpenAiChatStreamChunk {
  id?: string;
  model?: string;
  choices?: Array<{
    finish_reason?: string | null;
    delta?: {
      content?: string | null;
      reasoning?: string | null;
      reasoning_content?: string | null;
      tool_calls?: Array<{
        index?: number;
        id?: string;
        function?: {
          name?: string;
          arguments?: string;
        };
      }>;
    };
  }>;
  usage?: OpenAiChatResponse['usage'];
  error?: unknown;
}

function serializeMessageContent(
  m: ModelMessage,
  provider: string,
  modelId: string
): string | readonly Record<string, unknown>[] {
  if (m.role !== 'user' || !m.parts || m.parts.length === 0) return m.content;
  const out: Record<string, unknown>[] = [];
  const hasText = m.parts.some((p) => p.type === 'text');
  if (!hasText && m.content.length > 0) {
    out.push({ type: 'text', text: m.content });
  }
  for (const part of m.parts) {
    if (part.type === 'text') {
      out.push({ type: 'text', text: part.text });
    } else if (part.type === 'file') {
      const base64 = typeof part.data === 'string' ? part.data : Buffer.from(part.data).toString('base64');
      const dataUri = `data:${part.mediaType};base64,${base64}`;
      if (part.mediaType.toLowerCase().startsWith('image/')) {
        out.push({ type: 'image_url', image_url: { url: dataUri } });
      } else {
        out.push({
          type: 'file',
          file: {
            ...(part.filename !== undefined ? { filename: part.filename } : {}),
            file_data: dataUri,
          },
        });
      }
    } else {
      throw new ModelError(
        `Unresolved blob content part (sha256: ${part.sha256}); hydrate via blobs@1 before calling model@1.`,
        { code: 'MODEL_HTTP_CLIENT_ERROR', retryable: false, provider, modelId }
      );
    }
  }
  return out.length > 0 ? out : m.content;
}

function classifyHttpErrorCode(status: number): ModelErrorCode {
  if (status === 429) return 'MODEL_RATE_LIMITED';
  if (status === 408) return 'MODEL_TIMEOUT';
  if (status === 401 || status === 403) return 'MODEL_AUTH_ERROR';
  if (status >= 400 && status < 500) return 'MODEL_HTTP_CLIENT_ERROR';
  return 'MODEL_HTTP_SERVER_ERROR';
}

function buildUsage(
  rawUsage: OpenAiChatResponse['usage'],
  pricing: ResolvedModelPricing
): ModelUsage {
  const inputTokens =
    typeof rawUsage?.prompt_tokens === 'number' && Number.isFinite(rawUsage.prompt_tokens) && rawUsage.prompt_tokens >= 0
      ? rawUsage.prompt_tokens
      : 0;
  const outputTokens =
    typeof rawUsage?.completion_tokens === 'number' &&
    Number.isFinite(rawUsage.completion_tokens) &&
    rawUsage.completion_tokens >= 0
      ? rawUsage.completion_tokens
      : 0;
  const cachedRaw = rawUsage?.prompt_tokens_details?.cached_tokens;
  const cachedInputTokens =
    typeof cachedRaw === 'number' && Number.isFinite(cachedRaw) && cachedRaw > 0 ? cachedRaw : undefined;
  const reasoningRaw = rawUsage?.completion_tokens_details?.reasoning_tokens;
  const reasoningTokens =
    typeof reasoningRaw === 'number' && Number.isFinite(reasoningRaw) && reasoningRaw > 0 ? reasoningRaw : undefined;

  const providerCost = rawUsage?.cost;
  const hasProviderCost = typeof providerCost === 'number' && Number.isFinite(providerCost) && providerCost >= 0;
  const costUsd = hasProviderCost
    ? providerCost
    : estimateTokenCostUsd(inputTokens, outputTokens, pricing, cachedInputTokens ?? 0);
  const costSource = hasProviderCost ? 'provider' : pricing.source;

  return {
    inputTokens,
    outputTokens,
    costUsd,
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    costSource,
  };
}

/**
 * Proposal-only OpenAI-compatible HTTP client (`/chat/completions`).
 * Works with OpenAI, OpenRouter, LiteLLM Proxy, Portkey Gateway, Bifrost, Ollama, llama.cpp, and vLLM.
 * Declares `network: true` in `driver.json`.
 */
export class OpenAiCompatModel implements ModelDriver {
  readonly id = 'model-openai-compat';
  private readonly fetchFn: typeof fetch;
  private readonly maxResponseBytes: number;
  /** Sent as the Bearer token; replaced by `updateSecrets` when the key is rotated in the vault. */
  private apiKey: string | undefined;

  constructor(private readonly options: OpenAiCompatModelOptions) {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(options.baseUrl);
    } catch {
      throw new Error(`model-openai-compat baseUrl "${options.baseUrl}" is not a valid URL.`);
    }
    if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
      throw new Error(`model-openai-compat baseUrl "${options.baseUrl}" must be an http(s) URL.`);
    }
    if (
      parsedUrl.protocol === 'http:' &&
      !isLoopbackHost(parsedUrl.hostname) &&
      options.allowInsecureHttp !== true
    ) {
      throw new Error(
        `model-openai-compat baseUrl "${options.baseUrl}" must use https:// for non-loopback hosts (set allowInsecureHttp: true to opt out).`
      );
    }
    this.fetchFn = options.fetchFn ?? fetch;
    this.maxResponseBytes = Math.max(1024, Math.floor(options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES));
    this.apiKey = options.apiKey !== undefined && options.apiKey.length > 0 ? options.apiKey : undefined;
  }

  /**
   * Takes a rotated `apiKey` (the loader calls this when the vault hands out a new one): every request
   * from now on sends it, and a request already sent finishes with the key it went out with. An empty
   * or missing key would turn every later request into an anonymous one, so it is refused and the
   * current key stays (a driver bound without a key has nothing to keep and ignores it).
   */
  updateSecrets(secrets: Readonly<Record<string, string>>): void {
    const next = secrets.apiKey;
    if (typeof next === 'string' && next.length > 0) {
      this.apiKey = next;
      return;
    }
    if (this.apiKey !== undefined) {
      throw new Error('model-openai-compat was given no apiKey to rotate to; it keeps the current key.');
    }
  }

  private providerFor(modelId: string): string {
    const parsed = parseModelIdentifier(modelId);
    const entry = lookupModelCatalog(modelId);
    return parsed.provider ?? this.options.provider ?? entry?.provider ?? 'openai-compatible';
  }

  /**
   * Per-token prices from per-model overrides, else binding rates, else the catalog, the same rates
   * `propose` charges. A model in none of these has no known price (`undefined`), not a free one.
   */
  async pricing(_ctx: RuntimeContext, modelId?: string): Promise<ModelPrices | undefined> {
    const pricing = resolveModelPricing(modelId ?? this.options.defaultModel, this.options);
    return pricingToPerToken(pricing);
  }

  async describeModel(_ctx: RuntimeContext, modelId?: string): Promise<ModelDescriptor | undefined> {
    const target = modelId ?? this.options.defaultModel;
    return buildModelDescriptor(target, this.options, this.options.provider ?? 'openai-compatible');
  }

  async propose(request: ModelRequest, ctx: RuntimeContext): Promise<ModelResponse> {
    const base = this.options.baseUrl.replace(/\/+$/, '');
    const model = request.model ?? this.options.defaultModel;
    const provider = this.providerFor(model);
    const catalog = lookupModelCatalog(model);
    const caps = catalog?.capabilities;

    const headers: Record<string, string> = {
      ...(this.options.defaultHeaders ?? {}),
      'content-type': 'application/json',
      'x-trace-id': ctx.traceId,
    };
    if (this.options.forwardRunIdentity === true) {
      const setSafeHeader = (name: string, value: string | undefined): void => {
        if (typeof value === 'string' && value.length > 0 && !/[\r\n]/.test(value)) {
          headers[name] = value;
        }
      };
      setSafeHeader('x-neusym-tenant-id', ctx.tenantId);
      setSafeHeader('x-neusym-task-id', ctx.taskId);
      setSafeHeader('x-neusym-run-id', ctx.runId);
      setSafeHeader('x-neusym-claim-epoch', request.callerMetadata?.claimEpoch);
      setSafeHeader('x-neusym-budget-scope', request.callerMetadata?.budgetScopeId);
    }
    if (this.apiKey) {
      headers.authorization = `Bearer ${this.apiKey}`;
    }

    const body: Record<string, unknown> = {
      model,
      messages: request.messages.map((m) => ({
        role: m.role,
        content: serializeMessageContent(m, provider, model),
        ...(m.toolCallId ? { tool_call_id: m.toolCallId } : {}),
        ...(m.name ? { name: m.name } : {}),
        // An assistant turn that called tools must be sent back with its calls; the `tool`
        // messages that follow are only valid as answers to them.
        ...(m.toolCalls?.length
          ? {
              tool_calls: m.toolCalls.map((tc) => ({
                id: tc.id,
                type: 'function',
                // A malformed call (no name) is echoed under a placeholder: strict servers reject an
                // empty function name, and the tool answer that follows must still match its id.
                function: { name: tc.toolName || MALFORMED_TOOL_NAME, arguments: JSON.stringify(tc.args ?? {}) },
              })),
            }
          : {}),
      })),
    };
    const wantsStream = request.onStreamChunk !== undefined;
    if (wantsStream) {
      body.stream = true;
      body.stream_options = { include_usage: true };
    }
    if (request.tools?.length) {
      body.tools = request.tools.map((t) => ({
        type: 'function',
        function: {
          name: t.name,
          description: t.description,
          parameters: t.inputSchema,
        },
      }));
    }
    if (request.responseSchema) {
      // Ask the server for JSON matching the schema. The caller still validates the result: a
      // server may ignore or only loosely follow this.
      body.response_format = {
        type: 'json_schema',
        json_schema: {
          name: 'response',
          schema: request.responseSchema,
          ...(request.responseSchemaStrict === true ? { strict: true } : {}),
        },
      };
    }
    if (request.maxTokens !== undefined) {
      if (caps?.usesMaxCompletionTokens === true) {
        body.max_completion_tokens = request.maxTokens;
      } else {
        body.max_tokens = request.maxTokens;
      }
    }
    if (request.temperature !== undefined && caps?.supportsTemperature !== false) {
      body.temperature = request.temperature;
    }
    if (request.reasoningEffort !== undefined && caps?.supportsReasoning !== false) {
      body.reasoning_effort = request.reasoningEffort;
    }

    // The request's own limit: timeoutMs until the answer is read. A streamed answer may run long
    // while it keeps sending, so once its headers are in, the limit becomes the gap between chunks
    // (streamIdleTimeoutMs) and maxStreamMs caps the whole stream.
    const timeoutMs = this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const idleMs = this.options.streamIdleTimeoutMs ?? timeoutMs;
    const maxStreamMs = Math.max(idleMs, this.options.maxStreamMs ?? DEFAULT_MAX_STREAM_MS);
    const limit = new AbortController();
    let stoppedBy: 'timeout' | 'idle' | 'max-stream' | undefined;
    const stop = (why: 'timeout' | 'idle' | 'max-stream'): void => {
      if (stoppedBy !== undefined) return;
      stoppedBy = why;
      limit.abort(new DOMException(`OpenAI-compat request stopped (${why}).`, 'TimeoutError'));
    };
    let limitTimer = setTimeout(() => stop('timeout'), timeoutMs);
    limitTimer.unref?.();
    const signal = request.signal ? AbortSignal.any([request.signal, limit.signal]) : limit.signal;
    /** The ModelError for a body read that failed: one of the limits above, the caller, or the network. */
    const readFailure = (err: unknown, modelId: string): ModelError => {
      if (err instanceof ModelError) return err;
      const detail =
        stoppedBy === 'idle'
          ? `sent nothing for ${idleMs}ms`
          : stoppedBy === 'max-stream'
            ? `ran past maxStreamMs (${maxStreamMs}ms)`
            : stoppedBy === 'timeout'
              ? `timed out after ${timeoutMs}ms`
              : request.signal?.aborted
                ? 'was aborted'
                : `failed while reading: ${err instanceof Error ? err.message : String(err)}`;
      return new ModelError(`OpenAI-compat response for model "${modelId}" ${detail}.`, {
        code: stoppedBy !== undefined || request.signal?.aborted ? 'MODEL_TIMEOUT' : 'MODEL_NETWORK_ERROR',
        retryable: !request.signal?.aborted,
        provider,
        modelId,
        cause: err,
      });
    };
    const readText = async (): Promise<string> => {
      try {
        return await readBoundedText(resp, this.maxResponseBytes, provider, model);
      } catch (err) {
        throw readFailure(err, model);
      }
    };

    let resp: Response;
    try {
      resp = await this.fetchFn(`${base}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        // Never follow redirects automatically so Authorization headers are not forwarded to other hosts.
        redirect: 'manual',
        signal,
      });
    } catch (err) {
      const name = err !== null && typeof err === 'object' ? (err as { name?: unknown }).name : undefined;
      const isTimeout = name === 'TimeoutError' || name === 'AbortError';
      const detail = err instanceof Error ? err.message : String(err);
      throw new ModelError(
        `OpenAI-compat request ${isTimeout ? 'timed out' : 'failed'} for model "${model}": ${detail}`,
        {
          code: isTimeout ? 'MODEL_TIMEOUT' : 'MODEL_NETWORK_ERROR',
          retryable: !request.signal?.aborted,
          provider,
          modelId: model,
          cause: err,
        }
      );
    }

    if (resp.type === 'opaqueredirect' || (resp.status >= 300 && resp.status < 400)) {
      await resp.body?.cancel().catch(() => undefined);
      throw new ModelError(
        `OpenAI-compat request received redirect (${resp.status}), which is refused to protect credentials.`,
        {
          code: 'MODEL_HTTP_CLIENT_ERROR',
          statusCode: resp.status,
          retryable: false,
          provider,
          modelId: model,
        }
      );
    }

    if (!resp.ok) {
      const errText = await readText();
      const retryable = isRetryableHttpStatus(resp.status);
      const code = classifyHttpErrorCode(resp.status);
      const retryAfterMs = parseRetryAfterMs(resp.headers?.get?.('retry-after'), ctx.nowMs());
      throw new ModelError(`OpenAI-compat request failed (${resp.status}): ${errText}`, {
        code,
        statusCode: resp.status,
        retryable,
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
        provider,
        modelId: model,
      });
    }

    const emitChunk = (chunk: ModelStreamChunk): void => {
      if (!request.onStreamChunk) return;
      try {
        request.onStreamChunk(chunk);
      } catch {
        // A failing UI stream listener must not break model execution.
      }
    };

    const contentType = (resp.headers?.get?.('content-type') ?? '').toLowerCase();
    if (wantsStream && contentType.includes('text/event-stream')) {
      const textParts: string[] = [];
      const reasoningParts: string[] = [];
      const streamedTools = new Map<number, { id: string; name: string; arguments: string }>();
      let streamModel: string | undefined;
      let streamId: string | undefined;
      let streamUsage: OpenAiChatResponse['usage'];
      let streamFinishReason: string | undefined;
      let sawChoiceOrUsage = false;

      const processSseLine = (line: string): boolean => {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:')) return false;
        const payload = trimmed.slice(5).trim();
        if (payload.length === 0) return false;
        if (payload === '[DONE]') return true;

        let chunk: OpenAiChatStreamChunk;
        try {
          chunk = JSON.parse(payload) as OpenAiChatStreamChunk;
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err);
          throw new ModelError(`OpenAI-compat stream chunk was not valid JSON: ${detail}`, {
            code: 'MODEL_INVALID_RESPONSE',
            statusCode: resp.status,
            retryable: true,
            provider,
            modelId: streamModel ?? model,
            cause: err,
          });
        }
        if (chunk.error !== undefined && (!chunk.choices || chunk.choices.length === 0)) {
          const detail =
            chunk.error && typeof chunk.error === 'object' && typeof (chunk.error as { message?: unknown }).message === 'string'
              ? (chunk.error as { message: string }).message
              : typeof chunk.error === 'string'
                ? chunk.error
                : 'stream carried an error frame';
          throw new ModelError(`OpenAI-compat stream reported error: ${detail}`, {
            code: 'MODEL_HTTP_SERVER_ERROR',
            statusCode: resp.status,
            retryable: true,
            provider,
            modelId: chunk.model ?? streamModel ?? model,
          });
        }
        if (typeof chunk.model === 'string' && chunk.model.length > 0) streamModel = chunk.model;
        if (typeof chunk.id === 'string' && chunk.id.length > 0) streamId = chunk.id;
        if (chunk.usage !== undefined) {
          streamUsage = chunk.usage;
          sawChoiceOrUsage = true;
        }
        const choice = chunk.choices?.[0];
        if (!choice) return false;
        sawChoiceOrUsage = true;
        if (typeof choice.finish_reason === 'string' && choice.finish_reason.length > 0) {
          streamFinishReason = choice.finish_reason;
        }
        const delta = choice.delta;
        if (!delta) return false;
        if (typeof delta.content === 'string' && delta.content.length > 0) {
          textParts.push(delta.content);
          emitChunk({ type: 'text_delta', delta: delta.content });
        }
        const reasoningDelta = delta.reasoning ?? delta.reasoning_content;
        if (typeof reasoningDelta === 'string' && reasoningDelta.length > 0) {
          reasoningParts.push(reasoningDelta);
          emitChunk({ type: 'reasoning_delta', delta: reasoningDelta });
        }
        for (const tc of delta.tool_calls ?? []) {
          const idx = typeof tc.index === 'number' && Number.isInteger(tc.index) ? tc.index : streamedTools.size;
          const entry = streamedTools.get(idx) ?? { id: '', name: '', arguments: '' };
          if (typeof tc.id === 'string' && tc.id.length > 0) entry.id = tc.id;
          if (typeof tc.function?.name === 'string' && tc.function.name.length > 0) entry.name += tc.function.name;
          if (typeof tc.function?.arguments === 'string' && tc.function.arguments.length > 0) {
            entry.arguments += tc.function.arguments;
            emitChunk({
              type: 'tool_call_delta',
              index: idx,
              ...(entry.id ? { id: entry.id } : {}),
              ...(entry.name ? { toolName: entry.name } : {}),
              argumentsDelta: tc.function.arguments,
            });
          }
          streamedTools.set(idx, entry);
        }
        return false;
      };

      if (!resp.body || typeof resp.body.getReader !== 'function') {
        const fullText = await readText();
        for (const line of fullText.split(/\r?\n/)) {
          if (processSseLine(line)) break;
        }
      } else {
        const reader = resp.body.getReader();
        const decoder = new TextDecoder();
        let totalBytes = 0;
        let buffer = '';
        let doneSignal = false;
        let ended = false;
        clearTimeout(limitTimer);
        limitTimer = setTimeout(() => stop('idle'), idleMs);
        limitTimer.unref?.();
        const maxTimer = setTimeout(() => stop('max-stream'), maxStreamMs);
        maxTimer.unref?.();
        try {
          while (!doneSignal) {
            let next: Awaited<ReturnType<typeof reader.read>>;
            try {
              next = await reader.read();
            } catch (err) {
              throw readFailure(err, streamModel ?? model);
            }
            const { done, value } = next;
            if (done) {
              ended = true;
              break;
            }
            limitTimer.refresh();
            totalBytes += value.byteLength;
            if (totalBytes > this.maxResponseBytes) {
              await reader.cancel().catch(() => undefined);
              throw new ModelError(`OpenAI-compat response exceeded ${this.maxResponseBytes} byte limit.`, {
                code: 'MODEL_INVALID_RESPONSE',
                statusCode: resp.status,
                retryable: false,
                provider,
                modelId: streamModel ?? model,
              });
            }
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split(/\r?\n/);
            buffer = lines.pop() ?? '';
            for (const line of lines) {
              if (processSseLine(line)) {
                doneSignal = true;
                break;
              }
            }
          }
          buffer += decoder.decode();
          if (!doneSignal && buffer.length > 0) {
            processSseLine(buffer);
          }
        } finally {
          clearTimeout(limitTimer);
          clearTimeout(maxTimer);
          // A stream left before its end (a [DONE] frame, an error frame, a failed read) is
          // cancelled, which ends the HTTP response instead of leaving it open and unread.
          if (!ended) await reader.cancel().catch(() => undefined);
          reader.releaseLock();
        }
      }

      if (!sawChoiceOrUsage) {
        throw new ModelError('OpenAI-compat stream (200) carried no completion frames.', {
          code: 'MODEL_HTTP_SERVER_ERROR',
          statusCode: resp.status,
          retryable: true,
          provider,
          modelId: streamModel ?? model,
        });
      }

      const resolvedModelId = streamModel ?? model;
      const resolvedProvider = this.providerFor(resolvedModelId);
      const pricing = resolveModelPricing(resolvedModelId, this.options);
      const usage = buildUsage(streamUsage, pricing);

      if (streamFinishReason === 'content_filter') {
        throw new ModelError(`OpenAI-compat response for model "${resolvedModelId}" was blocked by content_filter.`, {
          code: 'MODEL_CONTENT_FILTERED',
          retryable: false,
          provider: resolvedProvider,
          modelId: resolvedModelId,
          usage,
        });
      }

      const sortedTools = [...streamedTools.entries()].sort((a, b) => a[0] - b[0]);
      const toolCalls: ModelToolCallProposal[] = sortedTools.map(([index, tc]) => {
        if (!tc.name) {
          return {
            id: tc.id || fallbackCallId('malformed', index),
            toolName: '',
            args: {},
            argsParseError: 'Malformed tool call in model response: missing function.name.',
          };
        }
        return {
          id: tc.id || fallbackCallId('call', index),
          toolName: tc.name,
          ...parseToolArguments(tc.arguments),
        };
      });

      const text = textParts.length > 0 ? textParts.join('') : undefined;
      const reasoning = reasoningParts.length > 0 ? reasoningParts.join('') : undefined;
      let structured: unknown;
      if (request.responseSchema && text) {
        try {
          structured = JSON.parse(stripJsonCodeFence(text));
        } catch {
          // Leave structured undefined when content is plain text
        }
      }
      const requestId = resp.headers?.get?.('x-request-id') ?? streamId;
      const finishReason =
        streamFinishReason === 'length'
          ? 'length'
          : toolCalls.length > 0 || streamFinishReason === 'tool_calls'
            ? 'tool_calls'
            : 'stop';

      return {
        modelId: resolvedModelId,
        provider: resolvedProvider,
        ...(typeof requestId === 'string' && requestId.length > 0 ? { requestId } : {}),
        text,
        ...(reasoning !== undefined ? { reasoning } : {}),
        structured,
        toolCalls,
        usage,
        finishReason,
      };
    }

    const rawText = await readText();
    let json: OpenAiChatResponse & { error?: unknown };
    try {
      json = JSON.parse(rawText) as OpenAiChatResponse & { error?: unknown };
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new ModelError(`OpenAI-compat response (${resp.status}) was not valid JSON: ${detail}`, {
        code: 'MODEL_INVALID_RESPONSE',
        statusCode: resp.status,
        retryable: true,
        provider,
        modelId: model,
        cause: err,
      });
    }

    const choice = json.choices?.[0];
    // review #39: some gateways answer 200 with an error body and no choices. That is a failed model
    // call (retryable, like a server error), never an empty "stop" answer that ends the task.
    if (!choice) {
      const detail =
        json.error && typeof json.error === 'object' && typeof (json.error as { message?: unknown }).message === 'string'
          ? (json.error as { message: string }).message
          : typeof json.error === 'string'
            ? json.error
            : 'response had no choices';
      throw new ModelError(`OpenAI-compat response (200) carried no completion: ${detail}`, {
        code: 'MODEL_HTTP_SERVER_ERROR',
        statusCode: resp.status,
        retryable: true,
        provider,
        modelId: json.model ?? model,
      });
    }
    const resolvedModelId = json.model ?? model;
    const resolvedProvider = this.providerFor(resolvedModelId);
    const pricing = resolveModelPricing(resolvedModelId, this.options);
    const usage = buildUsage(json.usage, pricing);

    if (choice.finish_reason === 'content_filter') {
      // The tokens were still spent: the error carries the usage so the caller can charge it.
      throw new ModelError(`OpenAI-compat response for model "${resolvedModelId}" was blocked by content_filter.`, {
        code: 'MODEL_CONTENT_FILTERED',
        retryable: false,
        provider: resolvedProvider,
        modelId: resolvedModelId,
        usage,
      });
    }
    const msg = choice.message;

    const toolCalls: ModelToolCallProposal[] = (msg?.tool_calls ?? []).map((tc, index) => {
      const fn = tc?.function;
      if (!fn || typeof fn.name !== 'string' || fn.name.length === 0) {
        return {
          id: typeof tc?.id === 'string' && tc.id.length > 0 ? tc.id : fallbackCallId('malformed', index),
          toolName: '',
          args: {},
          argsParseError: 'Malformed tool call in model response: missing function.name.',
        };
      }
      return {
        id: typeof tc.id === 'string' && tc.id.length > 0 ? tc.id : fallbackCallId('call', index),
        toolName: fn.name,
        ...parseToolArguments(fn.arguments),
      };
    });

    let structured: unknown;
    const text = msg?.content ?? undefined;
    if (request.responseSchema && text) {
      try {
        structured = JSON.parse(stripJsonCodeFence(text));
      } catch {
        // Leave structured undefined when content is plain text
      }
    }

    const reasoningRaw = msg?.reasoning ?? msg?.reasoning_content;
    const reasoning = typeof reasoningRaw === 'string' && reasoningRaw.length > 0 ? reasoningRaw : undefined;
    const requestId = resp.headers?.get?.('x-request-id') ?? json.id;

    const finishReason =
      choice.finish_reason === 'length'
        ? 'length'
        : toolCalls.length > 0 || choice.finish_reason === 'tool_calls'
          ? 'tool_calls'
          : 'stop';

    if (wantsStream) {
      if (reasoning !== undefined) emitChunk({ type: 'reasoning_delta', delta: reasoning });
      if (text !== undefined && text.length > 0) emitChunk({ type: 'text_delta', delta: text });
      for (let i = 0; i < toolCalls.length; i++) {
        const tc = toolCalls[i]!;
        emitChunk({
          type: 'tool_call_delta',
          index: i,
          id: tc.id,
          toolName: tc.toolName,
          argumentsDelta: JSON.stringify(tc.args),
        });
      }
    }

    return {
      modelId: resolvedModelId,
      provider: resolvedProvider,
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

export function createOpenAiCompatModel(options: OpenAiCompatModelOptions): OpenAiCompatModel {
  return new OpenAiCompatModel(options);
}

export const openAiCompatModelDriver: DriverDefinition<OpenAiCompatModel> = {
  manifest: OPENAI_COMPAT_MODEL_MANIFEST,
  contract: MODEL_CONTRACT,
  create(env, config) {
    return new OpenAiCompatModel({
      baseUrl: config.baseUrl as string,
      defaultModel: config.defaultModel as string,
      apiKey: env.secrets.apiKey,
      provider: config.provider as string | undefined,
      inputUsdPerMillion: config.inputUsdPerMillion as number | undefined,
      outputUsdPerMillion: config.outputUsdPerMillion as number | undefined,
      cachedInputUsdPerMillion: config.cachedInputUsdPerMillion as number | undefined,
      modelPricing: config.modelPricing as Readonly<Record<string, ModelPricing>> | undefined,
      defaultHeaders: config.defaultHeaders as Readonly<Record<string, string>> | undefined,
      timeoutMs: config.timeoutMs as number | undefined,
      ...(typeof config.streamIdleTimeoutMs === 'number' ? { streamIdleTimeoutMs: config.streamIdleTimeoutMs } : {}),
      ...(typeof config.maxStreamMs === 'number' ? { maxStreamMs: config.maxStreamMs } : {}),
      maxResponseBytes: config.maxResponseBytes as number | undefined,
      allowInsecureHttp: config.allowInsecureHttp as boolean | undefined,
      forwardRunIdentity: config.forwardRunIdentity as boolean | undefined,
      fetchFn: env.runtime?.fetchFn as typeof fetch | undefined,
    });
  },
};

export default openAiCompatModelDriver;
