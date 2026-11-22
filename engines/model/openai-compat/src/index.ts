import {
  MODEL_CONTRACT,
  type ModelEngine,
  type ModelRequest,
  type ModelResponse,
  type ModelToolCallProposal,
} from '@nsym/contract-model';
import type { EngineDefinition, EngineManifest, RuntimeContext } from '@nsym/sdk';
import engineJson from '../engine.json' with { type: 'json' };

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
function parseToolArguments(raw: string | undefined): {
  args: Record<string, unknown>;
  argsParseError?: string;
} {
  if (raw === undefined || raw.trim().length === 0) return { args: {} };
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
          arguments: string;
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
                function: { name: tc.toolName, arguments: JSON.stringify(tc.args ?? {}) },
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
      throw new Error(`OpenAI-compat request failed (${resp.status}): ${errText}`);
    }

    const json = (await resp.json()) as OpenAiChatResponse;
    const choice = json.choices?.[0];
    const msg = choice?.message;

    const toolCalls: ModelToolCallProposal[] = (msg?.tool_calls ?? []).map((tc) => ({
      id: tc.id,
      toolName: tc.function.name,
      ...parseToolArguments(tc.function.arguments),
    }));

    const inputTokens = json.usage?.prompt_tokens ?? 0;
    const outputTokens = json.usage?.completion_tokens ?? 0;
    const inRate = this.options.inputUsdPerMillion ?? 0;
    const outRate = this.options.outputUsdPerMillion ?? 0;
    const costUsd = (inputTokens * inRate + outputTokens * outRate) / 1_000_000;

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
