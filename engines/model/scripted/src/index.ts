import {
  MODEL_CONTRACT,
  type ModelDescriptor,
  type ModelEngine,
  type ModelPrices,
  type ModelRequest,
  type ModelResponse,
  type ModelUsage,
} from '@neusym/contract-model';
import type { EngineDefinition, EngineManifest, RuntimeContext } from '@neusym/sdk';
import engineJson from '../engine.json' with { type: 'json' };

export const SCRIPTED_MODEL_MANIFEST: EngineManifest = engineJson as EngineManifest;

export type ScriptedTurn =
  | Partial<ModelResponse>
  | ((request: ModelRequest, ctx: RuntimeContext, callIndex: number) => ModelResponse | Promise<ModelResponse>);

/** What the scripted model says its tokens cost: the same for every model, or per model id. */
export type ScriptedPrices = ModelPrices | ((modelId: string | undefined) => ModelPrices | undefined);

/** Optional model metadata returned by `describeModel`. */
export type ScriptedDescriptors = ModelDescriptor | ((modelId: string | undefined) => ModelDescriptor | undefined);

export interface ScriptedModelOptions {
  modelId?: string;
  turns?: readonly ScriptedTurn[];
  defaultUsage?: ModelUsage;
  /** Answers `pricing` (scripted turns still say their own `usage`); without it prices are unknown. */
  prices?: ScriptedPrices;
  /** Answers `describeModel`; without it descriptor is `undefined`. */
  descriptors?: ScriptedDescriptors;
}

const DEFAULT_USAGE: ModelUsage = {
  inputTokens: 100,
  outputTokens: 40,
  costUsd: 0.0005,
};

export interface RecordedModelCall {
  callIndex: number;
  request: ModelRequest;
  tenantId: string;
  traceId: string;
  response: ModelResponse;
}

/**
 * Deterministic scripted model engine for unit, contract, and acceptance tests.
 * Proposal-only: executes no tools and mutates no external state.
 */
export class ScriptedModel implements ModelEngine {
  readonly id = 'model-scripted';
  private readonly modelId: string;
  private readonly defaultUsage: ModelUsage;
  private readonly queue: ScriptedTurn[];
  private readonly history: RecordedModelCall[] = [];
  private readonly prices: ScriptedPrices | undefined;
  private readonly descriptors: ScriptedDescriptors | undefined;
  private calls = 0;

  constructor(options: ScriptedModelOptions = {}) {
    this.modelId = options.modelId ?? 'scripted-v1';
    this.defaultUsage = options.defaultUsage ?? DEFAULT_USAGE;
    this.queue = [...(options.turns ?? [])];
    this.prices = options.prices;
    this.descriptors = options.descriptors;
  }

  async pricing(_ctx: RuntimeContext, modelId?: string): Promise<ModelPrices | undefined> {
    const prices = typeof this.prices === 'function' ? this.prices(modelId) : this.prices;
    return prices === undefined ? undefined : { ...prices };
  }

  async describeModel(_ctx: RuntimeContext, modelId?: string): Promise<ModelDescriptor | undefined> {
    const desc = typeof this.descriptors === 'function' ? this.descriptors(modelId) : this.descriptors;
    return desc === undefined ? undefined : structuredClone(desc);
  }

  enqueue(...turns: ScriptedTurn[]): void {
    this.queue.push(...turns);
  }

  getCalls(): readonly RecordedModelCall[] {
    return this.history;
  }

  async propose(request: ModelRequest, ctx: RuntimeContext): Promise<ModelResponse> {
    const callIndex = ++this.calls;
    const turn = this.queue.shift();
    if (!turn) {
      throw new Error(
        `ScriptedModel exhausted after ${callIndex - 1} call(s); no scripted turn queued for call #${callIndex}.`
      );
    }

    let response: ModelResponse;
    if (typeof turn === 'function') {
      response = await turn(request, ctx, callIndex);
    } else {
      const toolCalls = turn.toolCalls ?? [];
      response = {
        modelId: turn.modelId ?? request.model ?? this.modelId,
        text: turn.text,
        ...(turn.reasoning !== undefined ? { reasoning: turn.reasoning } : {}),
        structured: turn.structured,
        toolCalls,
        usage: turn.usage ?? { ...this.defaultUsage },
        finishReason: turn.finishReason ?? (toolCalls.length > 0 ? 'tool_calls' : 'stop'),
      };
      if (request.onStreamChunk !== undefined) {
        const emit = request.onStreamChunk;
        if (response.reasoning && response.reasoning.length > 0) {
          try {
            emit({ type: 'reasoning_delta', delta: response.reasoning });
          } catch {
            // Listener failure must not break execution.
          }
        }
        if (response.text && response.text.length > 0) {
          const slices =
            response.text.length >= 2
              ? [response.text.slice(0, Math.floor(response.text.length / 2)), response.text.slice(Math.floor(response.text.length / 2))]
              : [response.text];
          for (const delta of slices) {
            try {
              emit({ type: 'text_delta', delta });
            } catch {
              // Listener failure must not break execution.
            }
          }
        }
        for (let i = 0; i < response.toolCalls.length; i++) {
          const tc = response.toolCalls[i]!;
          try {
            emit({
              type: 'tool_call_delta',
              index: i,
              id: tc.id,
              toolName: tc.toolName,
              argumentsDelta: JSON.stringify(tc.args),
            });
          } catch {
            // Listener failure must not break execution.
          }
        }
      }
    }

    // AbortSignal and callbacks are not structured-cloneable; omit them when recording call history.
    const { signal: _signal, onStreamChunk: _onStreamChunk, ...cloneableRequest } = request;
    this.history.push({
      callIndex,
      request: structuredClone(cloneableRequest),
      tenantId: ctx.tenantId,
      traceId: ctx.traceId,
      response: structuredClone(response),
    });

    return structuredClone(response);
  }
}

export function createScriptedModel(options?: ScriptedModelOptions): ScriptedModel {
  return new ScriptedModel(options);
}

export const scriptedModelEngine: EngineDefinition<ScriptedModel> = {
  manifest: SCRIPTED_MODEL_MANIFEST,
  contract: MODEL_CONTRACT,
  create(env, config) {
    return new ScriptedModel({
      modelId: config.modelId as string,
      turns: env.runtime?.turns as readonly ScriptedTurn[] | undefined,
      defaultUsage: env.runtime?.defaultUsage as ModelUsage | undefined,
      prices: env.runtime?.prices as ScriptedPrices | undefined,
      descriptors: env.runtime?.descriptors as ScriptedDescriptors | undefined,
    });
  },
};

export default scriptedModelEngine;
