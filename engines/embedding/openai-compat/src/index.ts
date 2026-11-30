import {
  EMBEDDING_CONTRACT,
  type EmbeddingEngine,
  type EmbeddingRequest,
  type EmbeddingResponse,
} from '@neusym/contract-embedding';
import type { EngineDefinition, EngineManifest, RuntimeContext } from '@neusym/sdk';
import engineJson from '../engine.json' with { type: 'json' };

export const OPENAI_COMPAT_EMBEDDING_MANIFEST: EngineManifest = engineJson as EngineManifest;

export interface OpenAiCompatEmbeddingOptions {
  readonly baseUrl: string;
  readonly defaultModel: string;
  readonly apiKey?: string;
  readonly dimensions?: number;
  readonly maxBatchSize?: number;
  readonly defaultHeaders?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly allowInsecureHttp?: boolean;
  readonly fetchFn?: typeof fetch;
}

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_BATCH_SIZE = 64;
const DEFAULT_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]';
}

async function readBoundedText(resp: Response, maxBytes: number): Promise<string> {
  const contentLen = resp.headers?.get?.('content-length');
  if (contentLen !== null && contentLen !== undefined && /^\d+$/.test(contentLen.trim())) {
    if (Number(contentLen.trim()) > maxBytes) {
      await resp.body?.cancel().catch(() => undefined);
      throw new Error(`EMBEDDING_INVALID_RESPONSE: response exceeded ${maxBytes} byte limit.`);
    }
  }
  if (!resp.body || typeof resp.body.getReader !== 'function') {
    const text = await resp.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new Error(`EMBEDDING_INVALID_RESPONSE: response exceeded ${maxBytes} byte limit.`);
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
        throw new Error(`EMBEDDING_INVALID_RESPONSE: response exceeded ${maxBytes} byte limit.`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

interface OpenAiEmbeddingApiResponse {
  model?: string;
  data?: Array<{
    index?: number;
    embedding?: number[];
  }>;
  usage?: {
    prompt_tokens?: number;
    total_tokens?: number;
  };
}

/**
 * OpenAI/Ollama-compatible HTTP embedding engine (`POST /embeddings`).
 * Enforces HTTPS for non-loopback endpoints, refuses redirects, and bounds response sizes.
 */
export class OpenAiCompatEmbedding implements EmbeddingEngine {
  readonly id = 'embedding-openai-compat';
  private readonly fetchFn: typeof fetch;
  private readonly maxBatchSize: number;
  private readonly maxResponseBytes: number;
  private lastKnownDimensions: number | undefined;

  constructor(private readonly options: OpenAiCompatEmbeddingOptions) {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(options.baseUrl);
    } catch {
      throw new Error(`embedding-openai-compat baseUrl "${options.baseUrl}" is not a valid URL.`);
    }
    if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
      throw new Error(`embedding-openai-compat baseUrl "${options.baseUrl}" must be an http(s) URL.`);
    }
    if (
      parsedUrl.protocol === 'http:' &&
      !isLoopbackHost(parsedUrl.hostname) &&
      options.allowInsecureHttp !== true
    ) {
      throw new Error(
        `embedding-openai-compat baseUrl "${options.baseUrl}" must use https:// for non-loopback hosts (set allowInsecureHttp: true to opt out).`
      );
    }
    this.fetchFn = options.fetchFn ?? fetch;
    this.maxBatchSize = Math.max(1, Math.floor(options.maxBatchSize ?? DEFAULT_MAX_BATCH_SIZE));
    this.maxResponseBytes = Math.max(1024, Math.floor(options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES));
    this.lastKnownDimensions = options.dimensions;
  }

  async dimensions(_ctx: RuntimeContext, _modelId?: string): Promise<number | undefined> {
    return this.lastKnownDimensions;
  }

  async embed(request: EmbeddingRequest, ctx: RuntimeContext): Promise<EmbeddingResponse> {
    const model = request.model ?? this.options.defaultModel;
    const requestedDims = request.dimensions ?? this.options.dimensions;
    if (request.texts.length === 0) {
      return {
        modelId: model,
        vectors: [],
        dimensions: requestedDims ?? this.lastKnownDimensions ?? 0,
        usage: { inputTokens: 0 },
      };
    }

    const base = this.options.baseUrl.replace(/\/+$/, '');
    const headers: Record<string, string> = {
      ...(this.options.defaultHeaders ?? {}),
      'content-type': 'application/json',
      'x-trace-id': ctx.traceId,
    };
    if (this.options.apiKey) {
      headers.authorization = `Bearer ${this.options.apiKey}`;
    }

    const allVectors: number[][] = [];
    let resolvedModel = model;
    let totalInputTokens = 0;
    let detectedDims: number | undefined;

    for (let offset = 0; offset < request.texts.length; offset += this.maxBatchSize) {
      const batch = request.texts.slice(offset, offset + this.maxBatchSize);
      const body: Record<string, unknown> = {
        model,
        input: batch,
        ...(requestedDims !== undefined ? { dimensions: requestedDims } : {}),
      };

      const timeoutSignal = AbortSignal.timeout(this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
      const signal = request.signal ? AbortSignal.any([request.signal, timeoutSignal]) : timeoutSignal;

      const resp = await this.fetchFn(`${base}/embeddings`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        redirect: 'manual',
        signal,
      });

      if (resp.type === 'opaqueredirect' || (resp.status >= 300 && resp.status < 400)) {
        await resp.body?.cancel().catch(() => undefined);
        throw new Error(
          `EMBEDDING_REDIRECT_REFUSED: embedding endpoint returned redirect (${resp.status}), refused to protect credentials.`
        );
      }

      const rawText = await readBoundedText(resp, this.maxResponseBytes);
      if (!resp.ok) {
        throw new Error(`EMBEDDING_HTTP_ERROR (${resp.status}): ${rawText.slice(0, 300)}`);
      }

      let json: OpenAiEmbeddingApiResponse;
      try {
        json = JSON.parse(rawText) as OpenAiEmbeddingApiResponse;
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        throw new Error(`EMBEDDING_INVALID_RESPONSE: response was not valid JSON: ${detail}`);
      }

      if (!Array.isArray(json.data) || json.data.length !== batch.length) {
        throw new Error(
          `EMBEDDING_INVALID_RESPONSE: expected ${batch.length} vectors, got ${Array.isArray(json.data) ? json.data.length : 'none'}.`
        );
      }

      if (typeof json.model === 'string' && json.model.length > 0) {
        resolvedModel = json.model;
      }
      const promptTokens = json.usage?.prompt_tokens ?? json.usage?.total_tokens ?? 0;
      if (typeof promptTokens === 'number' && Number.isFinite(promptTokens) && promptTokens >= 0) {
        totalInputTokens += Math.round(promptTokens);
      }

      const dataItems = json.data as ReadonlyArray<{ index?: number; embedding?: number[] }>;
      const ordered = new Array<number[] | undefined>(batch.length);
      for (let i = 0; i < dataItems.length; i++) {
        const item = dataItems[i];
        if (!item) continue;
        const idx = typeof item.index === 'number' && Number.isInteger(item.index) ? item.index : i;
        if (idx < 0 || idx >= batch.length || ordered[idx] !== undefined) {
          throw new Error(`EMBEDDING_INVALID_RESPONSE: invalid or duplicate embedding index ${idx}.`);
        }
        if (!Array.isArray(item.embedding) || item.embedding.length === 0) {
          throw new Error(`EMBEDDING_INVALID_RESPONSE: empty or non-array embedding at index ${idx}.`);
        }
        for (let k = 0; k < item.embedding.length; k++) {
          const val = item.embedding[k]!;
          if (typeof val !== 'number' || !Number.isFinite(val)) {
            throw new Error(`EMBEDDING_INVALID_RESPONSE: non-finite embedding value at [${idx}][${k}].`);
          }
        }
        if (detectedDims === undefined) {
          detectedDims = item.embedding.length;
        } else if (item.embedding.length !== detectedDims) {
          throw new Error(
            `EMBEDDING_INVALID_RESPONSE: inconsistent vector dimensions (${item.embedding.length} vs ${detectedDims}).`
          );
        }
        ordered[idx] = [...item.embedding];
      }

      for (const vec of ordered) {
        if (!vec) throw new Error('EMBEDDING_INVALID_RESPONSE: missing vector in batch response.');
        allVectors.push(vec);
      }
    }

    const finalDims = detectedDims ?? requestedDims ?? 0;
    if (finalDims > 0) this.lastKnownDimensions = finalDims;

    return {
      modelId: resolvedModel,
      vectors: allVectors,
      dimensions: finalDims,
      usage: { inputTokens: totalInputTokens },
    };
  }
}

export function createOpenAiCompatEmbedding(options: OpenAiCompatEmbeddingOptions): OpenAiCompatEmbedding {
  return new OpenAiCompatEmbedding(options);
}

export const openAiCompatEmbeddingEngine: EngineDefinition<OpenAiCompatEmbedding> = {
  manifest: OPENAI_COMPAT_EMBEDDING_MANIFEST,
  contract: EMBEDDING_CONTRACT,
  create(env, config) {
    return new OpenAiCompatEmbedding({
      baseUrl: config.baseUrl as string,
      defaultModel: config.defaultModel as string,
      apiKey: env.secrets.apiKey,
      dimensions: config.dimensions as number | undefined,
      maxBatchSize: config.maxBatchSize as number | undefined,
      defaultHeaders: config.defaultHeaders as Readonly<Record<string, string>> | undefined,
      timeoutMs: config.timeoutMs as number | undefined,
      maxResponseBytes: config.maxResponseBytes as number | undefined,
      allowInsecureHttp: config.allowInsecureHttp as boolean | undefined,
      fetchFn: env.runtime?.fetchFn as typeof fetch | undefined,
    });
  },
};

export default openAiCompatEmbeddingEngine;
