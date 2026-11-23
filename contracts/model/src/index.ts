import assert from 'node:assert/strict';
import type { PortContract, RuntimeContext } from '@nsym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const MODEL_PORT = 'model@1' as const;

export const MODEL_CONTRACT: PortContract = {
  port: MODEL_PORT,
  kind: 'engine',
  capabilities: contractJson.capabilities,
  members: contractJson.members,
  readMembers: contractJson.readMembers,
  tenantBinding: contractJson.tenantBinding as PortContract['tenantBinding'],
  description: contractJson.description,
};

export type ModelRole = 'system' | 'user' | 'assistant' | 'tool';

export interface ModelMessageToolCall {
  id: string;
  toolName: string;
  args: Record<string, unknown>;
}

export interface ModelMessage {
  role: ModelRole;
  content: string;
  toolCallId?: string;
  name?: string;
  /**
   * On an `assistant` message: the tool calls that turn proposed. Engines must send them back to the
   * model, because a `tool` message is only valid as the answer to a preceding assistant tool call.
   */
  toolCalls?: readonly ModelMessageToolCall[];
}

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
  maxTokens?: number;
  temperature?: number;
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

export interface ModelUsage {
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

export interface ModelResponse {
  modelId: string;
  text?: string;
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

/**
 * Proposal-only model interface. A model engine NEVER executes tools or mutates state.
 */
export interface ModelEngine {
  readonly id: string;
  propose(request: ModelRequest, ctx: RuntimeContext): Promise<ModelResponse>;
  close?(): Promise<void>;
}

export interface ModelContractFixture {
  model: ModelEngine;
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
          assert.equal(typeof res.usage.inputTokens, 'number');
          assert.equal(typeof res.usage.outputTokens, 'number');
          assert.equal(typeof res.usage.costUsd, 'number');
          assert.ok(['stop', 'tool_calls', 'length'].includes(res.finishReason));
        }),
    },
  ];
}
