import { randomUUID } from 'node:crypto';
import {
  MODEL_CONTRACT,
  type ModelEngine,
  type ModelPrices,
  type ModelRequest,
  type ModelResponse,
  type ModelToolCallProposal,
} from '@nsym/contract-model';
import type { EngineDefinition, EngineManifest, RuntimeContext } from '@nsym/sdk';
import engineJson from '../engine.json' with { type: 'json' };
import {
  estimateTokenCostUsd,
  isRetryableHttpStatus,
  lookupModelPricing,
  MODEL_PRICING_CATALOG,
  resolveModelPricing,
  type ModelPricing,
  type ResolvedModelPricing,
} from './pricing.js';

export {
  estimateTokenCostUsd,
  isRetryableHttpStatus,
  lookupModelPricing,
  MODEL_PRICING_CATALOG,
  resolveModelPricing,
  type ModelPricing,
  type ResolvedModelPricing,
};

export const OPENAI_COMPAT_MODEL_MANIFEST: EngineManifest = engineJson as EngineManifest;

export interface OpenAiCompatModelOptions {
  baseUrl: string;
  defaultModel: string;
  apiKey?: string;
  /** Optional pricing in USD per 1M tokens for local cost estimation. */
  inputUsdPerMillion?: number;
  outputUsdPerMillion?: number;
  /** Injectable fetch for offline contract/unit tests. */
  fetchFn?: typeof fetch;
  /** Aborts a request that has not answered in this time. Default 120 000 ms. */
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 120_000;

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
  model?: string;
  choices?: Array<{
    finish_reason?: string;
    message?: {
      content?: string | null;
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
  };
}

/**
 * Proposal-only OpenAI-compatible HTTP client (`/chat/completions`).
 * Declares `network: true` in `engine.json`.
 */
export class OpenAiCompatModel implements ModelEngine {
  readonly id = 'model-openai-compat';
  private readonly fetchFn: typeof fetch;

  constructor(private readonly options: OpenAiCompatModelOptions) {
    this.fetchFn = options.fetchFn ?? fetch;
  }

  /**
   * Per-token prices from the binding's configured rates, else the catalog, the same rates
   * `propose` charges. A model in neither has no known price (`undefined`), not a free one.
   */
  async pricing(_ctx: RuntimeContext, modelId?: string): Promise<ModelPrices | undefined> {
    const pricing = resolveModelPricing(modelId ?? this.options.defaultModel, this.options);
    if (pricing.source === 'unknown') return undefined;
    return {
      inputUsdPerToken: pricing.inputUsdPerMillion / 1_000_000,
      outputUsdPerToken: pricing.outputUsdPerMillion / 1_000_000,
    };
  }

  async propose(request: ModelRequest, ctx: RuntimeContext): Promise<ModelResponse> {
    const base = this.options.baseUrl.replace(/\/+$/, '');
    const model = request.model ?? this.options.defaultModel;

    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'x-trace-id': ctx.traceId,
    };
    if (this.options.apiKey) {
      headers.authorization = `Bearer ${this.options.apiKey}`;
    }

    const body: Record<string, unknown> = {
      model,
      messages: request.messages.map((m) => ({
        role: m.role,
        content: m.content,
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
        json_schema: { name: 'response', schema: request.responseSchema },
      };
    }
    if (request.maxTokens !== undefined) body.max_tokens = request.maxTokens;
    if (request.temperature !== undefined) body.temperature = request.temperature;

    const resp = await this.fetchFn(`${base}/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    });

    if (!resp.ok) {
      const errText = await resp.text();
      const retryable = isRetryableHttpStatus(resp.status);
      const code =
        resp.status === 429
          ? 'MODEL_RATE_LIMITED'
          : resp.status === 408
            ? 'MODEL_TIMEOUT'
            : resp.status >= 400 && resp.status < 500
              ? 'MODEL_HTTP_CLIENT_ERROR'
              : 'MODEL_HTTP_SERVER_ERROR';
      throw Object.assign(new Error(`OpenAI-compat request failed (${resp.status}): ${errText}`), {
        code,
        statusCode: resp.status,
        retryable,
      });
    }

    const json = (await resp.json()) as OpenAiChatResponse & { error?: unknown };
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
      throw Object.assign(new Error(`OpenAI-compat response (200) carried no completion: ${detail}`), {
        code: 'MODEL_HTTP_SERVER_ERROR',
        statusCode: resp.status,
        retryable: true,
      });
    }
    const resolvedModelId = json.model ?? model;
    const pricing = resolveModelPricing(resolvedModelId, this.options);
    if (choice?.finish_reason === 'content_filter') {
      // The tokens were still spent: the error carries the usage so the caller can charge it.
      const inTok = json.usage?.prompt_tokens ?? 0;
      const outTok = json.usage?.completion_tokens ?? 0;
      throw Object.assign(
        new Error(`OpenAI-compat response for model "${resolvedModelId}" was blocked by content_filter.`),
        {
          code: 'MODEL_CONTENT_FILTERED',
          retryable: false,
          modelId: resolvedModelId,
          usage: {
            inputTokens: inTok,
            outputTokens: outTok,
            costUsd: estimateTokenCostUsd(inTok, outTok, pricing),
          },
        }
      );
    }
    const msg = choice?.message;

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

    const inputTokens = json.usage?.prompt_tokens ?? 0;
    const outputTokens = json.usage?.completion_tokens ?? 0;
    const costUsd = estimateTokenCostUsd(inputTokens, outputTokens, pricing);

    let structured: unknown;
    const text = msg?.content ?? undefined;
    if (request.responseSchema && text) {
      try {
        structured = JSON.parse(text);
      } catch {
        // Leave structured undefined when content is plain text
      }
    }

    const finishReason =
      choice?.finish_reason === 'length'
        ? 'length'
        : toolCalls.length > 0 || choice?.finish_reason === 'tool_calls'
          ? 'tool_calls'
          : 'stop';

    return {
      modelId: json.model ?? model,
      text,
      structured,
      toolCalls,
      usage: { inputTokens, outputTokens, costUsd },
      finishReason,
    };
  }
}

export function createOpenAiCompatModel(options: OpenAiCompatModelOptions): OpenAiCompatModel {
  return new OpenAiCompatModel(options);
}

export const openAiCompatModelEngine: EngineDefinition<OpenAiCompatModel> = {
  manifest: OPENAI_COMPAT_MODEL_MANIFEST,
  contract: MODEL_CONTRACT,
  create(env, config) {
    return new OpenAiCompatModel({
      baseUrl: config.baseUrl as string,
      defaultModel: config.defaultModel as string,
      apiKey: env.secrets.apiKey,
      inputUsdPerMillion: config.inputUsdPerMillion as number,
      outputUsdPerMillion: config.outputUsdPerMillion as number,
      timeoutMs: config.timeoutMs as number,
      fetchFn: env.runtime?.fetchFn as typeof fetch | undefined,
    });
  },
};

export default openAiCompatModelEngine;
