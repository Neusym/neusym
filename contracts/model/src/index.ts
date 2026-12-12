import assert from 'node:assert/strict';
import type { PortContract, RuntimeContext } from '@neusym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const MODEL_PORT = 'model@1' as const;

export const MODEL_CONTRACT: PortContract = {
  port: MODEL_PORT,
  kind: 'driver',
  capabilities: contractJson.capabilities,
  members: contractJson.members,
  readMembers: contractJson.readMembers,
  tenantBinding: contractJson.tenantBinding as PortContract['tenantBinding'],
  description: contractJson.description,
};

export type ModelRole = 'system' | 'user' | 'assistant' | 'tool';

/**
 * Structured content part carried by a multimodal `ModelMessage`.
 * - `text`: inline text segment.
 * - `blob`: compact content-addressed reference persisted in checkpoints (never raw binary bytes).
 *   Executors hydrate `blob` parts from `blobs@1` into `file` parts before calling `model@1`.
 * - `file`: hydrated attachment bytes (`Uint8Array` or base64 string) sent to multimodal drivers.
 */
export type ModelContentPart =
  | {
      readonly type: 'text';
      readonly text: string;
    }
  | {
      readonly type: 'blob';
      readonly sha256: string;
      readonly mediaType: string;
      readonly filename?: string;
      readonly sizeBytes?: number;
    }
  | {
      readonly type: 'file';
      readonly mediaType: string;
      readonly data: Uint8Array | string;
      readonly filename?: string;
    };

/** Incremental token/argument chunk emitted during a streaming `model@1.propose` call. */
export type ModelStreamChunk =
  | { readonly type: 'text_delta'; readonly delta: string }
  | { readonly type: 'reasoning_delta'; readonly delta: string }
  | {
      readonly type: 'tool_call_delta';
      readonly id?: string;
      readonly index?: number;
      readonly toolName?: string;
      readonly argumentsDelta: string;
    };

export interface ModelMessageToolCall {
  id: string;
  toolName: string;
  args: Record<string, unknown>;
}

export interface ModelMessage {
  role: ModelRole;
  content: string;
  /**
   * Optional multimodal content parts (primarily on `user` messages). When omitted, `content` is
   * the full text payload. Checkpoints persist `blob` references rather than raw file bytes.
   */
  parts?: readonly ModelContentPart[];
  toolCallId?: string;
  name?: string;
  /**
   * On an `assistant` message: the tool calls that turn proposed. Drivers must send them back to the
   * model, because a `tool` message is only valid as the answer to a preceding assistant tool call.
   */
  toolCalls?: readonly ModelMessageToolCall[];
}

/** Returns true if any message carries non-text (`blob` or `file`) multimodal content parts. */
export function hasMultimodalParts(messages: readonly ModelMessage[]): boolean {
  return messages.some((m) => m.parts?.some((p) => p.type === 'blob' || p.type === 'file') === true);
}

/** Extracts the plain text content of a `ModelMessage`, falling back to `msg.content`. */
export function modelMessageText(msg: ModelMessage): string {
  if (!msg.parts?.length) return msg.content;
  const textParts = msg.parts.filter((p): p is Extract<ModelContentPart, { type: 'text' }> => p.type === 'text');
  return textParts.length > 0 ? textParts.map((p) => p.text).join('') : msg.content;
}

/**
 * How hard a model thinks before it answers, lowest first. A driver passes it on as its provider
 * names it (Claude: `output_config.effort`; the Claude CLI: `--effort`; OpenAI-compatible:
 * `reasoning_effort`), and a model that does not take a level refuses the request: a call never runs
 * at an effort other than the one asked for.
 */
export const MODEL_REASONING_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type ModelReasoningEffort = (typeof MODEL_REASONING_EFFORTS)[number];

export interface ModelToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface ModelRequest {
  model?: string;
  messages: readonly ModelMessage[];
  tools?: readonly ModelToolSpec[];
  responseSchema?: Record<string, unknown>;
  /** Ask the provider for strict JSON Schema adherence when supported. */
  responseSchemaStrict?: boolean;
  maxTokens?: number;
  temperature?: number;
  /** How hard the model thinks before it answers (see `MODEL_REASONING_EFFORTS`). */
  reasoningEffort?: ModelReasoningEffort;
  /** Caller cancellation signal (runtime-only; never persisted in checkpoints). */
  signal?: AbortSignal;
  /**
   * Optional streaming callback invoked with incremental deltas as the provider responds
   * (runtime-only; never persisted in checkpoints). The returned `ModelResponse` is still assembled
   * in full for completion and release guards.
   */
  onStreamChunk?: (chunk: ModelStreamChunk) => void;
  /** Optional runtime-only caller identity metadata (for example `claimEpoch`, `budgetScopeId`) forwarded to proxies when opted in. */
  callerMetadata?: Readonly<Record<string, string>>;
}

export interface ModelToolCallProposal {
  id: string;
  toolName: string;
  args: Record<string, unknown>;
  /**
   * Set when the model's raw arguments were not a JSON object. `args` is then `{}` and the caller
   * must answer the call as invalid arguments instead of executing it.
   */
  argsParseError?: string;
}

export type ModelCostSource = 'provider' | 'configured' | 'catalog' | 'unknown';

export interface ModelUsage {
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  /** Input tokens served from provider prompt cache, when reported. */
  cachedInputTokens?: number;
  /** Hidden chain-of-thought / reasoning output tokens, when reported. */
  reasoningTokens?: number;
  /** Where `costUsd` came from (`provider` = gateway-reported, `configured` = binding rate, `catalog` = list price). */
  costSource?: ModelCostSource;
}

export interface ModelResponse {
  modelId: string;
  /** Provider identifier (e.g. `openai`, `anthropic`, `google`, `openai-compatible`). */
  provider?: string;
  /** Upstream provider request id, when returned. */
  requestId?: string;
  text?: string;
  /** Model reasoning summary/trace, when surfaced by a reasoning model. */
  reasoning?: string;
  /**
   * Parsed JSON candidate when `responseSchema` was supplied. Adapters do not schema-validate this
   * value: callers (such as `harness` and `tasks@1` `completeTask`) must validate it against the
   * schema before accepting or persisting it.
   */
  structured?: unknown;
  toolCalls: readonly ModelToolCallProposal[];
  usage: ModelUsage;
  finishReason: 'stop' | 'tool_calls' | 'length';
}

/** What one token of a model costs, in USD. */
export interface ModelPrices {
  readonly inputUsdPerToken: number;
  readonly outputUsdPerToken: number;
  readonly cachedInputUsdPerToken?: number;
}

/** Static/known wire capabilities of a model, used to avoid sending unsupported parameters. */
export interface ModelCapabilities {
  readonly supportsTools?: boolean;
  readonly supportsJsonSchema?: boolean;
  readonly supportsToolsWithJsonSchema?: boolean;
  readonly supportsTemperature?: boolean;
  readonly usesMaxCompletionTokens?: boolean;
  readonly supportsReasoning?: boolean;
  readonly supportsPromptCaching?: boolean;
  readonly supportsStreaming?: boolean;
  readonly supportsMultimodal?: boolean;
}

/** Metadata about a specific model resolved by a `model@1` driver. */
export interface ModelDescriptor {
  readonly modelId: string;
  readonly provider?: string;
  readonly contextWindow?: number;
  readonly maxOutputTokens?: number;
  readonly pricing?: ModelPrices;
  readonly capabilities?: ModelCapabilities;
}

export type ModelErrorCode =
  | 'MODEL_RATE_LIMITED'
  | 'MODEL_TIMEOUT'
  | 'MODEL_HTTP_CLIENT_ERROR'
  | 'MODEL_HTTP_SERVER_ERROR'
  | 'MODEL_CONTENT_FILTERED'
  | 'MODEL_NETWORK_ERROR'
  | 'MODEL_INVALID_RESPONSE'
  | 'MODEL_AUTH_ERROR'
  | 'MODEL_UNAVAILABLE'
  | 'MODEL_CALL_FAILED';

export interface ModelErrorOptions {
  readonly code: ModelErrorCode;
  readonly retryable: boolean;
  readonly statusCode?: number;
  readonly retryAfterMs?: number;
  readonly provider?: string;
  readonly modelId?: string;
  readonly usage?: ModelUsage;
  readonly cause?: unknown;
}

/**
 * Structured error thrown by `model@1` drivers so callers (`harness`, `worker-pool`, `proposals`,
 * `evals`, `model-router`) classify retryability, cooldowns, telemetry codes and spent usage uniformly.
 */
export class ModelError extends Error {
  readonly code: ModelErrorCode;
  readonly retryable: boolean;
  readonly statusCode?: number;
  readonly retryAfterMs?: number;
  readonly provider?: string;
  readonly modelId?: string;
  readonly usage?: ModelUsage;

  constructor(message: string, options: ModelErrorOptions) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'ModelError';
    this.code = options.code;
    this.retryable = options.retryable;
    if (options.statusCode !== undefined) this.statusCode = options.statusCode;
    if (options.retryAfterMs !== undefined) this.retryAfterMs = options.retryAfterMs;
    if (options.provider !== undefined) this.provider = options.provider;
    if (options.modelId !== undefined) this.modelId = options.modelId;
    if (options.usage !== undefined) this.usage = options.usage;
  }
}

export function isModelError(err: unknown): err is ModelError {
  return err instanceof ModelError;
}

/** A `MODEL_*` code a driver may report: `MODEL_` then upper-case letters, digits and underscores. */
const MODEL_ERROR_CODE = /^MODEL_[A-Z0-9_]{1,64}$/;

/**
 * Extracts a stable `MODEL_*` error code from any thrown error, preserving driver-provided `MODEL_*`
 * codes (`MODEL_RATE_LIMITED`, `MODEL_CONTENT_FILTERED`, ...) and recognizing standard timeout/abort
 * errors. Any other code (a socket's `ECONNRESET`, a provider's own `context_length_exceeded`) is
 * `MODEL_CALL_FAILED`, so the codes on `model.called`, route fallbacks and health records stay one
 * closed vocabulary (contract review #13).
 */
export function modelErrorCodeOf(err: unknown): string {
  if (err !== null && typeof err === 'object') {
    const code = (err as { code?: unknown }).code;
    if (typeof code === 'string' && MODEL_ERROR_CODE.test(code)) return code;
    const name = (err as { name?: unknown }).name;
    if (name === 'TimeoutError' || name === 'AbortError') return 'MODEL_TIMEOUT';
  }
  return 'MODEL_CALL_FAILED';
}

/** Extracts finite non-negative usage spent before a model call failed (e.g. `content_filter`). */
export function spentModelUsageOf(err: unknown): ModelUsage | undefined {
  if (err === null || typeof err !== 'object') return undefined;
  const usage = (err as { usage?: unknown }).usage as Record<string, unknown> | undefined;
  if (usage === null || typeof usage !== 'object') return undefined;
  const read = (key: string): number | undefined => {
    const v = usage[key];
    return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
  };
  const inputTokens = read('inputTokens') ?? 0;
  const outputTokens = read('outputTokens') ?? 0;
  const costUsd = read('costUsd') ?? 0;
  if (inputTokens + outputTokens + costUsd <= 0) return undefined;
  const cachedInputTokens = read('cachedInputTokens');
  const reasoningTokens = read('reasoningTokens');
  return {
    inputTokens,
    outputTokens,
    costUsd,
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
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

/**
 * Proposal-only model interface. A model driver NEVER executes tools or mutates state.
 */
export interface ModelDriver {
  readonly id: string;
  propose(request: ModelRequest, ctx: RuntimeContext): Promise<ModelResponse>;
  /**
   * What `modelId` (the driver's default model when absent) costs per token, or `undefined` when the
   * driver does not know. A budget uses it to reserve a call's cost before the call (§7 #13), so it
   * must be the same rate the driver charges in `usage.costUsd`.
   */
  pricing?(ctx: RuntimeContext, modelId?: string): Promise<ModelPrices | undefined>;
  /**
   * Optional metadata lookup for `modelId` (default model when absent): provider, context window,
   * token limits, wire capabilities and pricing.
   */
  describeModel?(ctx: RuntimeContext, modelId?: string): Promise<ModelDescriptor | undefined>;
  /**
   * Optional provider/tokenizer input token count for `request` before calling `propose`.
   * Executors fall back to deterministic heuristic estimation when omitted or returning `undefined`.
   */
  countTokens?(
    request: Pick<ModelRequest, 'model' | 'messages' | 'tools' | 'responseSchema'>,
    ctx: RuntimeContext
  ): Promise<number | undefined>;
  close?(): Promise<void>;
}

export interface ModelContractFixture {
  model: ModelDriver;
  ctx: RuntimeContext;
  cleanup?: () => Promise<void> | void;
}

export type ModelContractFixtureBuilder = () => Promise<ModelContractFixture> | ModelContractFixture;

export interface ModelContractCase {
  name: string;
  run(): Promise<void>;
}

export function buildModelContractCases(createFixture: ModelContractFixtureBuilder): readonly ModelContractCase[] {
  const withFixture = async (body: (f: ModelContractFixture) => Promise<void>): Promise<void> => {
    const fixture = await createFixture();
    try {
      await body(fixture);
    } finally {
      await fixture.model.close?.();
      await fixture.cleanup?.();
    }
  };

  return [
    {
      name: 'returns a well-formed ModelResponse with usage metrics and toolCalls array',
      run: () =>
        withFixture(async ({ model, ctx }) => {
          const res = await model.propose(
            {
              messages: [{ role: 'user', content: 'Inspect item 1' }],
              tools: [{ name: 'read_item', description: 'Reads item', inputSchema: { type: 'object' } }],
            },
            ctx
          );
          assert.equal(typeof res.modelId, 'string');
          assert.ok(Array.isArray(res.toolCalls));
          // contract review #2: budgets count usage, so it is whole non-negative tokens and a
          // finite non-negative cost, never NaN or a negative figure.
          for (const [field, value] of [
            ['inputTokens', res.usage.inputTokens],
            ['outputTokens', res.usage.outputTokens],
          ] as const) {
            assert.ok(Number.isInteger(value) && value >= 0, `usage.${field} ${value} is not a whole non-negative number`);
          }
          assert.ok(
            typeof res.usage.costUsd === 'number' && Number.isFinite(res.usage.costUsd) && res.usage.costUsd >= 0,
            `usage.costUsd ${res.usage.costUsd} is not a finite non-negative number`
          );
          for (const field of ['cachedInputTokens', 'reasoningTokens'] as const) {
            const value = res.usage[field];
            if (value !== undefined) assert.ok(Number.isInteger(value) && value >= 0, `usage.${field} ${value}`);
          }
          assert.ok(['stop', 'tool_calls', 'length'].includes(res.finishReason));
        }),
    },
    {
      name: 'reports per-token prices as finite non-negative numbers, or none',
      run: () =>
        withFixture(async ({ model, ctx }) => {
          if (model.pricing === undefined) return;
          for (const modelId of [undefined, 'contract-suite-unlisted-model']) {
            const prices: ModelPrices | undefined = await model.pricing(ctx, modelId);
            if (prices === undefined) continue;
            const rates: readonly (number | undefined)[] = [prices.inputUsdPerToken, prices.outputUsdPerToken];
            for (const rate of rates) {
              assert.ok(typeof rate === 'number' && Number.isFinite(rate) && rate >= 0, `price ${rate} for ${modelId ?? 'the default model'}`);
            }
            const cachedRate: number | undefined = prices.cachedInputUsdPerToken;
            if (cachedRate !== undefined) {
              assert.ok(Number.isFinite(cachedRate) && cachedRate >= 0, `cached price ${cachedRate} for ${modelId ?? 'the default model'}`);
            }
          }
        }),
    },
    {
      name: 'describes model metadata with valid bounds when describeModel is implemented',
      run: () =>
        withFixture(async ({ model, ctx }) => {
          if (model.describeModel === undefined) return;
          for (const modelId of [undefined, 'contract-suite-unlisted-model']) {
            const desc = await model.describeModel(ctx, modelId);
            if (desc === undefined) continue;
            assert.equal(typeof desc.modelId, 'string');
            assert.ok(desc.modelId.length > 0);
            if (desc.contextWindow !== undefined) {
              assert.ok(Number.isInteger(desc.contextWindow) && desc.contextWindow > 0);
            }
            if (desc.maxOutputTokens !== undefined) {
              assert.ok(Number.isInteger(desc.maxOutputTokens) && desc.maxOutputTokens > 0);
            }
            if (desc.pricing !== undefined) {
              assert.ok(Number.isFinite(desc.pricing.inputUsdPerToken) && desc.pricing.inputUsdPerToken >= 0);
              assert.ok(Number.isFinite(desc.pricing.outputUsdPerToken) && desc.pricing.outputUsdPerToken >= 0);
            }
          }
        }),
    },
  ];
}
