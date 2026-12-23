import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MODEL_CONTRACT,
  ModelError,
  stripJsonCodeFence,
  type ModelDescriptor,
  type ModelDriver,
  type ModelErrorCode,
  type ModelMessage,
  type ModelPrices,
  type ModelReasoningEffort,
  type ModelRequest,
  type ModelResponse,
  type ModelToolCallProposal,
  type ModelToolSpec,
  type ModelUsage,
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
  /** The most a call may print before it is stopped (default 16 MiB): its messages as JSON lines, then the result with the answer. */
  readonly maxOutputBytes?: number;
  readonly effort?: Effort;
  readonly maxBudgetUsdPerCall?: number;
  /** Keep `ANTHROPIC_API_KEY` / `ANTHROPIC_AUTH_TOKEN` in the CLI's environment (default false). */
  readonly useApiKey?: boolean;
  /** The environment the CLI starts from (default `process.env`). Only the variables `cliEnv` lets through reach it. */
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
  /** More variables of `baseEnv` to pass to the CLI: exact names, or a prefix ending in `*` (`MY_PROXY_*`). */
  readonly passEnv?: readonly string[];
}

/** The last line `claude -p --output-format stream-json` prints. */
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

/** One line of the CLI's output before the result: here only what the model said matters. */
interface CliMessageEvent {
  readonly type?: string;
  readonly message?: {
    readonly id?: string;
    readonly content?: readonly { readonly type?: string; readonly name?: unknown; readonly input?: unknown }[];
  };
}

const DEFAULT_MODEL = 'claude-opus-5-5';
const DEFAULT_TIMEOUT_MS = 600_000;
const DEFAULT_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
/** Of stderr only the start is kept, for the error message of a failed call. */
const MAX_STDERR_BYTES = 64 * 1024;
/** How long a stopped CLI gets to exit on SIGTERM before SIGKILL. */
const KILL_GRACE_MS = 2_000;
/** POSIX: the CLI starts its own process group, so stopping it also stops what it started. */
const GROUP_KILL = process.platform !== 'win32';
const EFFORT_OF_REASONING: Readonly<Record<ModelReasoningEffort, Effort>> = {
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'xhigh',
  max: 'max',
};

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
  'CLAUDE_CODE_USE_MANTLE',
  'CLAUDE_CODE_USE_ANTHROPIC_AWS',
  'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD',
  'CLAUDE_CODE_SKIP_BEDROCK_AUTH',
  'CLAUDE_CODE_SKIP_VERTEX_AUTH',
  'CLAUDE_CODE_SKIP_FOUNDRY_AUTH',
  'CLAUDE_CODE_SKIP_MANTLE_AUTH',
  'CLAUDE_CODE_SKIP_ANTHROPIC_AWS_AUTH',
  'CLAUDE_CODE_SKIP_ANTHROPIC_GOOGLE_CLOUD_AUTH',
  // Client certificates (mTLS) and the CA store the CLI trusts.
  'CLAUDE_CODE_CLIENT_CERT',
  'CLAUDE_CODE_CLIENT_KEY',
  'CLAUDE_CODE_CLIENT_KEY_PASSPHRASE',
  'CLAUDE_CODE_CERT_STORE',
  'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC',
]);

/**
 * What the CLI needs from the host to run at all: where its login lives (HOME, and on Windows the
 * profile folders), the binaries it starts (PATH), temp folders, locale, and how it reaches the API
 * (proxies and extra CA certificates). Everything else on the host (database URLs, cloud keys,
 * NODE_OPTIONS, tokens of other tools) stays out unless `passEnv` names it.
 */
const HOST_VARS: ReadonlySet<string> = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TMPDIR',
  'TMP',
  'TEMP',
  'LANG',
  'LANGUAGE',
  'TZ',
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
  'HTTPS_PROXY',
  'HTTP_PROXY',
  'NO_PROXY',
  'https_proxy',
  'http_proxy',
  'no_proxy',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  // Opting out of telemetry, error reports and updates is the operator's choice, so it passes.
  'DISABLE_TELEMETRY',
  'DISABLE_ERROR_REPORTING',
  'DISABLE_AUTOUPDATER',
  'DO_NOT_TRACK',
  'API_TIMEOUT_MS',
]);
const HOST_PREFIXES: readonly string[] = ['LC_', 'XDG_'];

/**
 * A cloud provider's own credentials, passed only while the CLI is switched to that provider:
 * with no switch on, AWS, Google or Azure keys the host holds for other work stay out.
 */
const PROVIDER_VARS: readonly { readonly switches: readonly string[]; readonly names: readonly string[]; readonly prefixes: readonly string[] }[] = [
  { switches: ['CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_MANTLE', 'CLAUDE_CODE_USE_ANTHROPIC_AWS'], names: [], prefixes: ['AWS_'] },
  {
    switches: ['CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD'],
    names: ['CLOUD_ML_REGION', 'GOOGLE_APPLICATION_CREDENTIALS', 'GOOGLE_CLOUD_PROJECT', 'GCLOUD_PROJECT', 'CLOUDSDK_CONFIG'],
    prefixes: ['VERTEX_REGION_'],
  },
  { switches: ['CLAUDE_CODE_USE_FOUNDRY'], names: [], prefixes: ['AZURE_'] },
];

function switchedOn(value: string | undefined): boolean {
  return value !== undefined && value !== '' && value !== '0' && value.toLowerCase() !== 'false';
}

/**
 * The environment the CLI runs with, built from an allowlist: the host basics above, the CLI's own
 * `ANTHROPIC_*` settings and the `CLAUDE*` variables that configure it, the selected provider's
 * credentials, and whatever `passEnv` names (which wins over every rule here). No session `CLAUDE*`
 * variables, no auto-memory (it would carry state from call to call), and, unless `useApiKey`, no
 * API credentials, so it answers under its logged-in account.
 */
export function cliEnv(
  base: Readonly<Record<string, string | undefined>>,
  useApiKey: boolean,
  passEnv: readonly string[] = []
): Record<string, string> {
  const listed = (k: string, names: ReadonlySet<string>, prefixes: readonly string[]): boolean =>
    names.has(k) || prefixes.some((prefix) => k.startsWith(prefix));
  const extraNames = new Set(passEnv.filter((entry) => entry.length > 0 && !entry.endsWith('*')));
  const extraPrefixes = passEnv.filter((entry) => entry.length > 1 && entry.endsWith('*')).map((entry) => entry.slice(0, -1));
  const providerNames = new Set<string>();
  const providerPrefixes: string[] = [];
  for (const provider of PROVIDER_VARS) {
    if (!provider.switches.some((name) => switchedOn(base[name]))) continue;
    for (const name of provider.names) providerNames.add(name);
    providerPrefixes.push(...provider.prefixes);
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined) continue;
    if (!useApiKey && (k === 'ANTHROPIC_API_KEY' || k === 'ANTHROPIC_AUTH_TOKEN')) continue;
    const allowed =
      listed(k, extraNames, extraPrefixes) ||
      (k.startsWith('CLAUDE')
        ? CLI_CONFIG_VARS.has(k)
        : k.startsWith('ANTHROPIC_') || listed(k, HOST_VARS, HOST_PREFIXES) || listed(k, providerNames, providerPrefixes));
    if (allowed) out[k] = v;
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
    ...(tools.length > 0
      ? [
          // Say which tool is callable and what the error means. A prompt that only said the host tools are available
          // had Sonnet call them directly in 17 of 18 first calls, and give up on the error in 6; with this, in none.
          'StructuredOutput is the only tool you can call directly, and every reply goes through it. The host tools listed under "# Available tools" are available too, but the host runs them: request them inside a StructuredOutput reply, as below. Calling one directly by its name fails with "No such tool available"; that only means the call had the wrong form, so send the same call through StructuredOutput.',
          '- To call one or more listed tools, reply {"kind":"tool_calls","toolCalls":[{"toolName":"<name>","args":{...}}]}. The host runs them in order and sends you their results in the next message. Never claim a listed tool is unavailable.',
          request.responseSchema !== undefined
            ? '- Only after calling any needed tools and when ready to give the final answer, reply {"kind":"answer","text":"<your reply>","structured":<JSON matching the required schema>}.'
            : '- When you are done, reply {"kind":"answer","text":"<your reply>"}.',
        ]
      : [
          'There are no tools in this session. Reply only through the structured output:',
          request.responseSchema !== undefined
            ? '- Reply {"kind":"answer","text":"<your reply>","structured":<JSON matching the required schema>}.'
            : '- Reply {"kind":"answer","text":"<your reply>"}.',
        ]),
  ];
  const actions = tools.map((t) => `## ${t.name}\n${t.description}\nArguments (JSON Schema): ${JSON.stringify(t.inputSchema)}`);
  return [...own, how.join('\n'), ...(actions.length > 0 ? ['# Available tools', ...actions] : [])].join('\n\n');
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

function parseLine(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

function outputLines(stdout: string): string[] {
  return stdout.split('\n').filter((line) => line.trim().length > 0);
}

/** The result a finished call prints last; undefined when the CLI stopped before it. */
function cliResult(stdout: string): CliResult | undefined {
  const last = parseLine(outputLines(stdout).at(-1) ?? '');
  if (last === null || typeof last !== 'object') return undefined;
  const type = (last as CliResult).type;
  return type === undefined || type === 'result' ? (last as CliResult) : undefined;
}

/**
 * The offered host tools the model called directly, as if they were the CLI's own, in the first
 * message where it did. The CLI answers such a call with "No such tool available" and runs nothing.
 *
 * Only that first message counts: whatever the model said after it, it said believing the error.
 */
export function directHostCalls(stdout: string, tools: readonly ModelToolSpec[]): { readonly toolName: string; readonly args: unknown }[] {
  const offered = new Set(tools.map((t) => t.name));
  const calls: { readonly toolName: string; readonly args: unknown }[] = [];
  let messageId: string | undefined;
  for (const line of outputLines(stdout)) {
    const event = parseLine(line) as CliMessageEvent | null | undefined;
    if (event?.type !== 'assistant' || !Array.isArray(event.message?.content)) continue;
    // One message comes as several lines, one per block, with the same id.
    if (calls.length > 0 && (messageId === undefined || event.message.id !== messageId)) break;
    for (const block of event.message.content) {
      if (block.type === 'tool_use' && typeof block.name === 'string' && offered.has(block.name)) {
        calls.push({ toolName: block.name, args: block.input });
      }
    }
    if (calls.length > 0) messageId = event.message.id;
  }
  return calls;
}

function count(n: unknown): number {
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/** Tokens and cost of a call as the CLI reports them, cache reads and writes counted as input. */
function usageOf(result: CliResult): ModelUsage {
  const u = result.usage ?? {};
  const cached = count(u.cache_read_input_tokens);
  const inputTokens = count(u.input_tokens) + count(u.cache_creation_input_tokens) + cached;
  const outputTokens = count(u.output_tokens);
  const cost = typeof result.total_cost_usd === 'number' && Number.isFinite(result.total_cost_usd) && result.total_cost_usd >= 0 ? result.total_cost_usd : 0;
  return { inputTokens, outputTokens, costUsd: cost, ...(cached > 0 ? { cachedInputTokens: cached } : {}) };
}

/** The `model@1` error code and retryability of an HTTP status the CLI reports from the API. */
function classifyApiStatus(status: number | undefined): { readonly code: ModelErrorCode; readonly retryable: boolean } {
  if (status === undefined) return { code: 'MODEL_CALL_FAILED', retryable: false };
  if (status === 429) return { code: 'MODEL_RATE_LIMITED', retryable: true };
  if (status === 408) return { code: 'MODEL_TIMEOUT', retryable: true };
  if (status === 401 || status === 403) return { code: 'MODEL_AUTH_ERROR', retryable: false };
  if (status >= 400 && status < 500) return { code: 'MODEL_HTTP_CLIENT_ERROR', retryable: false };
  if (status >= 500) return { code: 'MODEL_HTTP_SERVER_ERROR', retryable: true };
  return { code: 'MODEL_CALL_FAILED', retryable: false };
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
  /** Calls whose CLI is running: close() stops each one and waits for it to exit. */
  private readonly active = new Set<{ readonly cancel: (err: Error) => void; readonly exited: Promise<void> }>();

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
    // The request's effort (an agent definition's, per role) wins; the driver's is the default.
    const effort = (request.reasoningEffort ? EFFORT_OF_REASONING[request.reasoningEffort] : undefined) ?? this.o.effort;
    return [
      '-p',
      // The messages too, not only the result: a host tool called directly shows up nowhere else.
      '--output-format', 'stream-json',
      '--verbose',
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

  /**
   * Stops a CLI: SIGTERM, then SIGKILL after KILL_GRACE_MS unless every process holding its output
   * is gone by then. On POSIX both go to its process group, so the processes it started stop too.
   */
  private stop(child: ChildProcess, isClosed: () => boolean): void {
    const send = (sig: NodeJS.Signals): void => {
      if (GROUP_KILL && child.pid !== undefined) {
        try {
          process.kill(-child.pid, sig);
          return;
        } catch {
          // the group is gone; fall back to the process itself
        }
      }
      try {
        child.kill(sig);
      } catch {
        // already exited
      }
    };
    send('SIGTERM');
    const force = setTimeout(() => {
      if (!isClosed()) send('SIGKILL');
    }, KILL_GRACE_MS);
    force.unref();
  }

  private run(args: readonly string[], input: string, modelId: string, signal?: AbortSignal): Promise<string> {
    const timeoutMs = this.o.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const maxOutputBytes = Math.max(1024, this.o.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES);
    const fail = (message: string, code: ModelErrorCode, retryable: boolean, cause?: unknown): ModelError =>
      new ModelError(message, { code, retryable, provider: 'anthropic', modelId, ...(cause !== undefined ? { cause } : {}) });
    return new Promise((resolvePromise, reject) => {
      if (signal?.aborted) {
        reject(fail('The model call was aborted.', 'MODEL_TIMEOUT', false));
        return;
      }
      const child = spawn(this.o.command ?? 'claude', [...args], {
        cwd: this.dir(),
        env: cliEnv(this.o.baseEnv ?? process.env, this.o.useApiKey === true, this.o.passEnv ?? []),
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: GROUP_KILL,
      });
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      let outBytes = 0;
      let errBytes = 0;
      let settled = false;
      let closed = false;
      let markExited!: () => void;
      const entry = {
        cancel: (e: Error) => {
          this.stop(child, () => closed);
          finish(() => reject(e));
        },
        exited: new Promise<void>((r) => {
          markExited = r;
        }),
      };
      this.active.add(entry);
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        fn();
      };
      const timer = setTimeout(() => {
        entry.cancel(fail(`The claude CLI did not answer within ${timeoutMs}ms.`, 'MODEL_TIMEOUT', true));
      }, timeoutMs);
      const onAbort = () => {
        entry.cancel(fail('The model call was aborted.', 'MODEL_TIMEOUT', false));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      child.stdout.on('data', (d: Buffer) => {
        outBytes += d.length;
        if (outBytes > maxOutputBytes) {
          entry.cancel(
            fail(`The claude CLI printed more than ${maxOutputBytes} bytes; the call was stopped.`, 'MODEL_INVALID_RESPONSE', false)
          );
          return;
        }
        out.push(d);
      });
      child.stderr.on('data', (d: Buffer) => {
        if (errBytes >= MAX_STDERR_BYTES) return;
        const kept = d.subarray(0, MAX_STDERR_BYTES - errBytes);
        err.push(kept);
        errBytes += kept.length;
      });
      child.on('error', (e) => {
        closed = true;
        this.active.delete(entry);
        markExited();
        finish(() =>
          reject(fail(`Could not start the claude CLI ("${this.o.command ?? 'claude'}"): ${e.message}`, 'MODEL_UNAVAILABLE', false, e))
        );
      });
      child.on('close', (code) => {
        closed = true;
        this.active.delete(entry);
        markExited();
        const stdout = Buffer.concat(out).toString('utf8');
        if (code !== 0 && cliResult(stdout) === undefined) {
          const stderr = Buffer.concat(err).toString('utf8').trim();
          finish(() =>
            reject(fail(`The claude CLI exited with code ${code}${stderr ? `: ${stderr.slice(0, 500)}` : '.'}`, 'MODEL_CALL_FAILED', false))
          );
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
      stdout = await this.run(this.args(request, promptFile), transcript(request), request.model ?? this.model, request.signal);
    } finally {
      rmSync(promptFile, { force: true });
    }
    const result = cliResult(stdout);
    if (result === undefined) {
      throw new ModelError(`The claude CLI did not print a JSON result: ${(outputLines(stdout).at(-1) ?? '').slice(0, 300)}`, {
        code: 'MODEL_INVALID_RESPONSE',
        retryable: true,
        provider: 'anthropic',
        modelId: request.model ?? this.model,
      });
    }
    if (result.is_error === true || (result.subtype !== undefined && result.subtype !== 'success')) {
      const status = result.api_error_status ? `, status ${result.api_error_status}` : '';
      const numericStatus = Number(result.api_error_status);
      const { code, retryable } = classifyApiStatus(
        result.api_error_status !== null && result.api_error_status !== undefined && Number.isInteger(numericStatus) ? numericStatus : undefined
      );
      // The tokens a failed call spent travel with the error, so the caller can still charge them.
      const spent = usageOf(result);
      throw new ModelError(`The claude CLI failed (${result.subtype ?? 'error'}${status}): ${(result.result ?? '').slice(0, 500)}`, {
        code,
        retryable,
        ...(Number.isInteger(numericStatus) && numericStatus > 0 ? { statusCode: numericStatus } : {}),
        provider: 'anthropic',
        modelId: Object.keys(result.modelUsage ?? {})[0] ?? request.model ?? this.model,
        ...(spent.inputTokens + spent.outputTokens + spent.costUsd > 0 ? { usage: spent } : {}),
      });
    }
    let reply = result.structured_output as ActionReply | undefined;
    if (reply === undefined && typeof result.result === 'string') {
      try {
        reply = JSON.parse(stripJsonCodeFence(result.result)) as ActionReply;
      } catch {
        reply = { kind: 'answer', text: result.result };
      }
    }
    // An answer from a model that first called host tools directly was written after the CLI told it
    // they do not exist, so it reports them missing. What it asked for is known: hand those calls to
    // the executor, which runs them behind its guards like any other, and drop the answer.
    if (reply?.kind !== 'tool_calls' || (reply.toolCalls ?? []).length === 0) {
      const direct = directHostCalls(stdout, request.tools ?? []);
      if (direct.length > 0) reply = { kind: 'tool_calls', toolCalls: direct };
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
    const modelId = Object.keys(result.modelUsage ?? {})[0] ?? request.model ?? this.model;
    const text = typeof reply?.text === 'string' ? reply.text : '';
    return {
      modelId,
      provider: 'anthropic',
      ...(text.length > 0 || toolCalls.length === 0 ? { text } : {}),
      ...(reply?.structured !== undefined ? { structured: reply.structured } : {}),
      toolCalls,
      usage: usageOf(result),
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

  /** Stops every CLI still running (its call fails), waits for them to exit, then removes the work folder. */
  async close(): Promise<void> {
    const running = [...this.active];
    for (const entry of running) {
      entry.cancel(
        new ModelError('The claude CLI call was stopped: the model driver is closing.', {
          code: 'MODEL_UNAVAILABLE',
          retryable: false,
          provider: 'anthropic',
        })
      );
    }
    await Promise.race([
      Promise.all(running.map((entry) => entry.exited)),
      new Promise<void>((r) => setTimeout(r, KILL_GRACE_MS + 1_000).unref()),
    ]);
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
      ...(typeof config.maxOutputBytes === 'number' ? { maxOutputBytes: config.maxOutputBytes } : {}),
      useApiKey: config.useApiKey === true,
      ...(Array.isArray(config.passEnv) ? { passEnv: (config.passEnv as unknown[]).filter((v): v is string => typeof v === 'string') } : {}),
      ...(typeof config.effort === 'string' ? { effort: config.effort as Effort } : {}),
      ...(typeof config.maxBudgetUsdPerCall === 'number' ? { maxBudgetUsdPerCall: config.maxBudgetUsdPerCall } : {}),
      ...(env.runtime?.baseEnv !== undefined ? { baseEnv: env.runtime.baseEnv as Readonly<Record<string, string | undefined>> } : {}),
    });
  },
};

export default claudeCliModelDriver;
