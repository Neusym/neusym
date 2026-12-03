import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MODEL_CONTRACT,
  stripJsonCodeFence,
  type ModelDescriptor,
  type ModelDriver,
  type ModelMessage,
  type ModelPrices,
  type ModelRequest,
  type ModelResponse,
  type ModelToolCallProposal,
  type ModelToolSpec,
} from '@neusym/contract-model';
import {
  buildModelDescriptor,
  pricingToPerToken,
  resolveModelPricing,
} from '@neusym/lib-model-catalog';
import type { DriverDefinition, DriverManifest, RuntimeContext } from '@neusym/sdk';
import driverJson from '../driver.json' with { type: 'json' };

export const CLAUDE_CLI_MODEL_MANIFEST: DriverManifest = driverJson as DriverManifest;

export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface ClaudeCliModelOptions {
  /** The CLI to run (default `claude`). */
  readonly command?: string;
  /** Model id for `--model` (default `claude-opus-5-5`). */
  readonly defaultModel?: string;
  readonly timeoutMs?: number;
  readonly effort?: Effort;
  readonly maxBudgetUsdPerCall?: number;
  /** Keep `ANTHROPIC_API_KEY` / `ANTHROPIC_AUTH_TOKEN` in the CLI's environment (default false). */
  readonly useApiKey?: boolean;
  /** The environment the CLI starts from (default `process.env`). */
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
}

/** What `claude -p --output-format json` prints. */
interface CliResult {
  readonly type?: string;
  readonly subtype?: string;
  readonly is_error?: boolean;
  readonly result?: string;
  readonly structured_output?: unknown;
  readonly total_cost_usd?: number;
  readonly api_error_status?: number | string | null;
  readonly usage?: {
    readonly input_tokens?: number;
    readonly output_tokens?: number;
    readonly cache_creation_input_tokens?: number;
    readonly cache_read_input_tokens?: number;
  };
  readonly modelUsage?: Readonly<Record<string, unknown>>;
}

interface ActionReply {
  readonly kind?: string;
  readonly text?: string;
  readonly toolCalls?: readonly { readonly toolName?: unknown; readonly args?: unknown }[];
  readonly structured?: unknown;
}

const DEFAULT_MODEL = 'claude-opus-5-5';
const DEFAULT_TIMEOUT_MS = 600_000;
const EFFORT_OF_REASONING: Readonly<Record<string, Effort>> = { low: 'low', medium: 'medium', high: 'high' };

/**
 * `CLAUDE*` variables that configure the CLI itself (where its login lives, the provider it uses,
 * a long-lived login token) and pass through. Every other `CLAUDE*` variable describes a running
 * session (a CLI started from inside another would take itself for a nested one) and is dropped.
 */
const CLI_CONFIG_VARS: ReadonlySet<string> = new Set([
  'CLAUDE_CONFIG_DIR',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_CODE_SKIP_BEDROCK_AUTH',
  'CLAUDE_CODE_SKIP_VERTEX_AUTH',
]);

/**
 * The environment the CLI runs with: no session `CLAUDE*` variables, no auto-memory (it would carry
 * state from call to call), and, unless `useApiKey`, no API credentials, so it answers under its
 * logged-in account.
 */
export function cliEnv(base: Readonly<Record<string, string | undefined>>, useApiKey: boolean): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined || (k.startsWith('CLAUDE') && !CLI_CONFIG_VARS.has(k))) continue;
    if (!useApiKey && (k === 'ANTHROPIC_API_KEY' || k === 'ANTHROPIC_AUTH_TOKEN')) continue;
    out[k] = v;
  }
  out.CLAUDE_CODE_DISABLE_AUTO_MEMORY = '1';
  return out;
}

/** The output schema for one reply: either tool calls (by name) or a final answer. */
export function replySchema(tools: readonly ModelToolSpec[], responseSchema?: Record<string, unknown>): Record<string, unknown> {
  const properties: Record<string, unknown> = {
    kind: { type: 'string', enum: tools.length > 0 ? ['answer', 'tool_calls'] : ['answer'] },
    text: { type: 'string' },
  };
  if (tools.length > 0) {
    properties.toolCalls = {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['toolName', 'args'],
        properties: { toolName: { type: 'string', enum: tools.map((t) => t.name) }, args: { type: 'object' } },
      },
    };
  }
  if (responseSchema !== undefined) properties.structured = responseSchema;
  return { type: 'object', additionalProperties: false, required: ['kind'], properties };
}

/** The system prompt: the request's system messages, then how to answer and the tools on offer. */
export function systemPrompt(request: ModelRequest): string {
  const own = request.messages.filter((m) => m.role === 'system').map((m) => m.content.trim()).filter(Boolean);
  const tools = request.tools ?? [];
  const how = [
    '# How to reply in this session',
    'You have no tools of your own here and cannot call any directly. You reply only through the structured output.',
    ...(tools.length > 0
      ? [
          '- To use one or more of the actions below, reply {"kind":"tool_calls","toolCalls":[{"toolName":"<name>","args":{...}}]}. The host runs them in order and sends you their results in the next message.',
          '- When you are done, reply {"kind":"answer","text":"<your reply>"}.',
        ]
      : ['- Reply {"kind":"answer","text":"<your reply>"}.']),
    ...(request.responseSchema !== undefined ? ['- Put the answer as JSON matching the required schema in "structured".'] : []),
  ];
  const actions = tools.map((t) => `## ${t.name}\n${t.description}\nArguments (JSON Schema): ${JSON.stringify(t.inputSchema)}`);
  return [...own, how.join('\n'), ...(actions.length > 0 ? ['# Actions', ...actions] : [])].join('\n\n');
}

function contentOf(m: ModelMessage): string {
  if (m.content.length > 0) return m.content;
  const texts = (m.parts ?? []).flatMap((p) => ((p as { type?: string; text?: string }).type === 'text' ? [(p as { text: string }).text] : []));
  return texts.length > 0 ? texts.join('\n') : '(empty)';
}

/** The conversation as one prompt: each turn under a heading, tool calls and results by call id. */
export function transcript(request: ModelRequest): string {
  const parts: string[] = [];
  for (const m of request.messages) {
    if (m.role === 'system') continue;
    if (m.role === 'user') parts.push(`### Person\n${contentOf(m)}`);
    else if (m.role === 'assistant') {
      const calls = (m.toolCalls ?? []).map((c) => `- ${c.toolName} (call ${c.id}): ${JSON.stringify(c.args)}`);
      const said = m.content.trim();
      parts.push(`### You\n${said.length > 0 ? said : '(no text)'}${calls.length > 0 ? `\nRequested actions:\n${calls.join('\n')}` : ''}`);
    } else if (m.role === 'tool') parts.push(`### Result of ${m.name ?? 'an action'}${m.toolCallId ? ` (call ${m.toolCallId})` : ''}\n${contentOf(m)}`);
  }
  parts.push('Reply now through the structured output.');
  return parts.join('\n\n');
}

function count(n: unknown): number {
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/**
 * A `model@1` driver over the claude CLI in print mode. Each `propose` is one stateless
 * `claude -p` run: its built-in tools, settings, MCP servers and session saving are off, the system
 * prompt is replaced, and the reply is held to a JSON schema of either tool calls or an answer. The
 * executor runs the tool calls through its own gateway, so every guard still applies.
 */
export class ClaudeCliModel implements ModelDriver {
  readonly id = CLAUDE_CLI_MODEL_MANIFEST.id;
  private readonly o: ClaudeCliModelOptions;
  private workDir: string | undefined;
  private calls = 0;

  constructor(options: ClaudeCliModelOptions = {}) {
    this.o = options;
  }

  private get model(): string {
    return this.o.defaultModel ?? DEFAULT_MODEL;
  }

  /** An empty folder to run in, so no project's instructions or settings are picked up. */
  private dir(): string {
    this.workDir ??= mkdtempSync(join(tmpdir(), 'neusym-claude-cli-'));
    return this.workDir;
  }

  /**
   * The arguments for one call. The system prompt (which grows with trusted context and tool
   * schemas) goes in `systemPromptFile`, not on the command line, whose length the OS limits.
   */
  args(request: ModelRequest, systemPromptFile: string): string[] {
    const tools = request.tools ?? [];
    const effort = this.o.effort ?? (request.reasoningEffort ? EFFORT_OF_REASONING[request.reasoningEffort] : undefined);
    return [
      '-p',
      '--output-format', 'json',
      '--model', request.model ?? this.model,
      '--tools', '',
      '--setting-sources', '',
      '--strict-mcp-config',
      '--no-session-persistence',
      '--system-prompt-file', systemPromptFile,
      '--json-schema', JSON.stringify(replySchema(tools, request.responseSchema)),
      ...(effort !== undefined ? ['--effort', effort] : []),
      ...(this.o.maxBudgetUsdPerCall !== undefined ? ['--max-budget-usd', String(this.o.maxBudgetUsdPerCall)] : []),
    ];
  }

  private run(args: readonly string[], input: string, signal?: AbortSignal): Promise<string> {
    const timeoutMs = this.o.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    return new Promise((resolvePromise, reject) => {
      if (signal?.aborted) {
        reject(new Error('The model call was aborted.'));
        return;
      }
      const child = spawn(this.o.command ?? 'claude', [...args], {
        cwd: this.dir(),
        env: cliEnv(this.o.baseEnv ?? process.env, this.o.useApiKey === true),
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      let settled = false;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        fn();
      };
      const timer = setTimeout(() => {
        child.kill('SIGTERM');
        finish(() => reject(new Error(`The claude CLI did not answer within ${timeoutMs}ms.`)));
      }, timeoutMs);
      const onAbort = () => {
        child.kill('SIGTERM');
        finish(() => reject(new Error('The model call was aborted.')));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      child.stdout.on('data', (d: Buffer) => out.push(d));
      child.stderr.on('data', (d: Buffer) => err.push(d));
      child.on('error', (e) => finish(() => reject(new Error(`Could not start the claude CLI ("${this.o.command ?? 'claude'}"): ${e.message}`))));
      child.on('close', (code) => {
        const stdout = Buffer.concat(out).toString('utf8');
        if (code !== 0 && stdout.trim().length === 0) {
          const stderr = Buffer.concat(err).toString('utf8').trim();
          finish(() => reject(new Error(`The claude CLI exited with code ${code}${stderr ? `: ${stderr.slice(0, 500)}` : '.'}`)));
          return;
        }
        finish(() => resolvePromise(stdout));
      });
      child.stdin.on('error', () => undefined);
      child.stdin.end(input);
    });
  }

  async propose(request: ModelRequest, ctx: RuntimeContext): Promise<ModelResponse> {
    const promptFile = join(this.dir(), `system-${process.pid}-${++this.calls}.txt`);
    writeFileSync(promptFile, systemPrompt(request));
    let stdout: string;
    try {
      stdout = await this.run(this.args(request, promptFile), transcript(request), request.signal);
    } finally {
      rmSync(promptFile, { force: true });
    }
    let result: CliResult;
    try {
      result = JSON.parse(stdout.trim().split('\n').filter(Boolean).at(-1) ?? '') as CliResult;
    } catch {
      throw new Error(`The claude CLI did not print a JSON result: ${stdout.slice(0, 300)}`);
    }
    if (result.is_error === true || (result.subtype !== undefined && result.subtype !== 'success')) {
      const status = result.api_error_status ? `, status ${result.api_error_status}` : '';
      throw new Error(`The claude CLI failed (${result.subtype ?? 'error'}${status}): ${(result.result ?? '').slice(0, 500)}`);
    }
    let reply = result.structured_output as ActionReply | undefined;
    if (reply === undefined && typeof result.result === 'string') {
      try {
        reply = JSON.parse(stripJsonCodeFence(result.result)) as ActionReply;
      } catch {
        reply = { kind: 'answer', text: result.result };
      }
    }
    // A call to a tool that was not offered is passed on: the gateway answers it with UNKNOWN_TOOL,
    // which the model sees and can correct, where dropping it would read as an empty final answer.
    const toolCalls: ModelToolCallProposal[] =
      reply?.kind === 'tool_calls'
        ? (reply.toolCalls ?? [])
            .filter((c) => typeof c.toolName === 'string' && c.toolName.length > 0)
            .map((c) => {
              const ok = c.args !== null && typeof c.args === 'object' && !Array.isArray(c.args);
              return {
                id: ctx.nextId('call'),
                toolName: c.toolName as string,
                args: ok ? (c.args as Record<string, unknown>) : {},
                ...(ok ? {} : { argsParseError: 'Arguments were not a JSON object.' }),
              };
            })
        : [];
    const u = result.usage ?? {};
    const cached = count(u.cache_read_input_tokens);
    const inputTokens = count(u.input_tokens) + count(u.cache_creation_input_tokens) + cached;
    const outputTokens = count(u.output_tokens);
    const modelId = Object.keys(result.modelUsage ?? {})[0] ?? request.model ?? this.model;
    const cost = typeof result.total_cost_usd === 'number' && Number.isFinite(result.total_cost_usd) && result.total_cost_usd >= 0 ? result.total_cost_usd : 0;
    const text = typeof reply?.text === 'string' ? reply.text : '';
    return {
      modelId,
      provider: 'anthropic',
      ...(text.length > 0 || toolCalls.length === 0 ? { text } : {}),
      ...(reply?.structured !== undefined ? { structured: reply.structured } : {}),
      toolCalls,
      usage: { inputTokens, outputTokens, costUsd: cost, ...(cached > 0 ? { cachedInputTokens: cached } : {}) },
      finishReason: toolCalls.length > 0 ? 'tool_calls' : 'stop',
    };
  }

  /** The catalog's list price for the model: what the CLI reports a call as costing. */
  async pricing(_ctx: RuntimeContext, modelId?: string): Promise<ModelPrices | undefined> {
    return pricingToPerToken(resolveModelPricing(modelId ?? this.model));
  }

  async describeModel(_ctx: RuntimeContext, modelId?: string): Promise<ModelDescriptor | undefined> {
    return buildModelDescriptor(modelId ?? this.model, undefined, 'anthropic');
  }

  async close(): Promise<void> {
    if (this.workDir !== undefined) rmSync(this.workDir, { recursive: true, force: true });
    this.workDir = undefined;
  }
}

export function createClaudeCliModel(options: ClaudeCliModelOptions = {}): ClaudeCliModel {
  return new ClaudeCliModel(options);
}

export const claudeCliModelDriver: DriverDefinition<ClaudeCliModel> = {
  manifest: CLAUDE_CLI_MODEL_MANIFEST,
  contract: MODEL_CONTRACT,
  create(env, config) {
    return new ClaudeCliModel({
      command: config.command as string,
      defaultModel: config.defaultModel as string,
      timeoutMs: config.timeoutMs as number,
      useApiKey: config.useApiKey === true,
      ...(typeof config.effort === 'string' ? { effort: config.effort as Effort } : {}),
      ...(typeof config.maxBudgetUsdPerCall === 'number' ? { maxBudgetUsdPerCall: config.maxBudgetUsdPerCall } : {}),
      ...(env.runtime?.baseEnv !== undefined ? { baseEnv: env.runtime.baseEnv as Readonly<Record<string, string | undefined>> } : {}),
    });
  },
};

export default claudeCliModelDriver;
