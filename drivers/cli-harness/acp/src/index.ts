import {
  CLI_HARNESS_CONTRACT,
  CODE_CLI_ADAPTER_NOT_FOUND,
  CODE_CLI_HARNESS_FAILED,
  CODE_CLI_HARNESS_TIMEOUT,
  CODE_CLI_INSTRUCTIONS_HASH_MISMATCH,
  CODE_CLI_EFFORT_NOT_SELECTABLE,
  CODE_CLI_MODEL_NOT_SELECTABLE,
  CODE_CLI_PROVIDER_LIMIT,
  CODE_CLI_RUN_TOOLS_UNSUPPORTED,
  type CliFinalReplyVerdict,
  type CliHarnessAdapterDescriptor,
  type CliProviderLimit,
  type CliHarnessDriver,
  type CliHarnessEvent,
  type CliHarnessRunRequest,
  type CliHarnessRunResult,
} from '@neusym/contract-cli-harness';
import {
  CODE_FENCE_STALE,
  CODE_SESSION_EXPIRED,
  CODE_SESSION_NOT_FOUND,
  RUNNER_PORT,
  type RunnerDriver,
  type RunnerSessionProcess,
} from '@neusym/contract-runner';
import { sha256Hex, type DriverDefinition, type DriverManifest } from '@neusym/sdk';
import driverJson from '../driver.json' with { type: 'json' };
import {
  evaluateAcpPermission,
  createAcpTranslationState,
  translateAcpSessionUpdate,
  type AcpPermissionPolicy,
  type AcpProtocolVersionPref,
} from './acp-protocol.js';
import { JsonRpcRemoteError, JsonRpcStdioClient } from './json-rpc-stdio.js';
import { assertReplyNoticesCompile, matchProviderLimit, matchReplyNotice, type AcpLimitSignals } from './provider-limit.js';
import { startRunToolsServer, type RunToolsServer } from './run-tools-server.js';

export const ACP_CLI_HARNESS_MANIFEST: DriverManifest = driverJson as DriverManifest;
export type { AcpLimitSignals, AcpReplyNotice } from './provider-limit.js';

export interface AcpAdapterConfig {
  readonly command: string;
  readonly args?: readonly string[];
  readonly protocolVersion?: AcpProtocolVersionPref;
  readonly permissionPolicy?: AcpPermissionPolicy;
  /**
   * ACP tool kinds refused under every policy (lower case), for example `["fetch"]` so an agent
   * that may run commands still cannot fetch from the web. The run's own platform tools are not
   * affected: the tool gateway governs them.
   */
  readonly deniedToolKinds?: readonly string[];
  readonly staticEnv?: Readonly<Record<string, string>>;
  readonly startupTimeoutMs?: number;
  readonly cancelGraceMs?: number;
  readonly adapterVersion?: string;
  /** The longest JSON-RPC line taken from the agent, in bytes (default 8 MiB); a longer one fails the run. */
  readonly maxLineBytes?: number;
  /**
   * The agent's session mode, set with `session/set_mode` right after `session/new`; the run fails if
   * the agent refuses it. Agents pick their own starting mode (Claude Code's adapter starts in `auto`,
   * where it never asks), so `permissionPolicy` governs only the requests the agent sends: set the
   * mode in which it asks before every change (Claude Code: `default`).
   */
  readonly sessionMode?: string;
  /**
   * Agent-specific `_meta` for `session/new`, set by the operator (never by a prompt); the driver's
   * own keys win. Claude Code's adapter reads SDK options from `claudeCode.options`, so
   * `{ "claudeCode": { "options": { "settingSources": [] } } }` keeps the operator's own Claude Code
   * settings, hooks and plugins out of the session.
   */
  readonly sessionMeta?: Readonly<Record<string, unknown>>;
  /**
   * How a run's `model` reaches the agent. `config-option` (default): through the session's `model`
   * config option (`session/set_config_option`), which is how Claude Code's adapter chooses one; an
   * agent without that option, or one that refuses the id, fails the run with
   * `CLI_MODEL_NOT_SELECTABLE`. `meta`: only as `model` in `session/new` `_meta`, for an agent that
   * reads it there.
   */
  readonly modelSelection?: 'config-option' | 'meta';
  /**
   * Where a run's platform tools (`runTools`) are served to the agent: an MCP server over HTTP on a
   * loopback port of this host, for that run only, behind a random bearer token. `advertiseHost` is
   * the host name the agent uses to reach it (default `listenHost`, 127.0.0.1): an agent inside a
   * container needs a name that leads back to this host. `serverName` is the MCP server name the agent
   * sees (default `neusym`; Claude Code names the tools `mcp__<serverName>__<tool>`).
   */
  readonly runToolsServer?: {
    readonly listenHost?: string;
    readonly advertiseHost?: string;
    readonly serverName?: string;
  };
  /**
   * How this agent reports that its model provider refused the turn for a usage or rate limit (see
   * `AcpLimitSignals`). A prompt error that matches ends the run `failed` with `CLI_PROVIDER_LIMIT`
   * and `providerLimit`, so the executor waits for the reset instead of failing the task. So does a
   * short final reply that matches a reply notice, with `providerLimit.fromReplyText` set, so the
   * executor holds back only that run.
   */
  readonly limitSignals?: AcpLimitSignals;
}

export interface AcpCliHarnessOptions {
  readonly runner: RunnerDriver;
  readonly adapters: Readonly<Record<string, AcpAdapterConfig>>;
}

const DEFAULT_STARTUP_TIMEOUT_MS = 15_000;
const DEFAULT_CANCEL_GRACE_MS = 500;
const DEFAULT_ADAPTER_VERSION = 'acp-2.0-preview';
/** The most assistant text a run keeps in `output` when the request sets no `maxOutputBytes`. */
const DEFAULT_MAX_OUTPUT_BYTES = 1_048_576;

function isRunnerSessionError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === CODE_FENCE_STALE || code === CODE_SESSION_NOT_FOUND || code === CODE_SESSION_EXPIRED;
}

/** The longest prefix of `text` that fits in `maxBytes` of UTF-8 without splitting a character. */
function truncateUtf8(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return text;
  let end = Math.max(0, maxBytes);
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString('utf8');
}

/** Waits until `done` settles or `ms` pass, whichever is first, and leaves no timer behind. */
async function settledWithin(done: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      done.then(
        () => undefined,
        () => undefined
      ),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, Math.max(1, ms));
        timer.unref?.();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export class AcpCliHarness implements CliHarnessDriver {
  readonly id = 'cli-harness-acp';
  private readonly runner: RunnerDriver;
  private readonly adapters: ReadonlyMap<string, AcpAdapterConfig>;

  constructor(options: AcpCliHarnessOptions) {
    this.runner = options.runner;
    this.adapters = new Map(Object.entries(options.adapters));
    for (const [name, cfg] of this.adapters) assertReplyNoticesCompile(name, cfg.limitSignals);
  }

  describeAdapter(adapter: string): CliHarnessAdapterDescriptor | undefined {
    const cfg = this.adapters.get(adapter);
    if (!cfg) return undefined;
    return {
      adapter,
      adapterVersion: cfg.adapterVersion ?? DEFAULT_ADAPTER_VERSION,
    };
  }

  async run(request: CliHarnessRunRequest): Promise<CliHarnessRunResult> {
    const cfg = this.adapters.get(request.adapter);
    if (!cfg) {
      throw Object.assign(new Error(`Unknown ACP CLI harness adapter "${request.adapter}".`), {
        code: CODE_CLI_ADAPTER_NOT_FOUND,
      });
    }
    const adapterVersion = cfg.adapterVersion ?? DEFAULT_ADAPTER_VERSION;

    const expectedSha = sha256Hex(request.instructions);
    if (expectedSha !== request.instructionsSha256) {
      throw Object.assign(
        new Error(
          `Instructions SHA-256 mismatch: expected ${request.instructionsSha256}, computed ${expectedSha}.`
        ),
        { code: CODE_CLI_INSTRUCTIONS_HASH_MISMATCH }
      );
    }

    if (!this.runner.spawnInSession) {
      throw new Error('Bound runner@1 driver does not support interactive sessions (spawnInSession missing).');
    }

    if (request.signal?.aborted) {
      return {
        status: 'aborted',
        adapter: request.adapter,
        adapterVersion,
        ...(request.model !== undefined ? { effectiveModel: request.model } : {}),
        streamStatus: 'complete',
        exitCode: null,
        errorCode: 'ABORTED',
        eventCount: 0,
      };
    }

    const permissionPolicy: AcpPermissionPolicy = cfg.permissionPolicy ?? 'allow-workspace';
    const deniedToolKinds = new Set((cfg.deniedToolKinds ?? []).map((k) => k.toLowerCase()));
    const protocolPref: AcpProtocolVersionPref = cfg.protocolVersion ?? 'auto';
    const startupTimeoutMs = Math.min(cfg.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS, Math.max(100, request.timeoutMs));
    const cancelGraceMs = cfg.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS;

    let seq = 0;
    let eventCount = 0;
    // The assistant text of the current turn: a run's `output` is its last turn's reply (a follow-up
    // turn starts it afresh, see `finalReplyCheck`).
    let outputChunks: string[] = [];
    // The assistant text is kept up to the request's maxOutputBytes; past it the run reports a
    // truncated stream instead of holding whatever the agent keeps sending.
    const maxOutputBytes = Math.max(0, request.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES);
    let outputBytes = 0;
    let outputTruncated = false;
    // Whether any turn's text was cut: the stream the run reports is all of its turns.
    let anyOutputTruncated = false;
    const appendOutput = (text: string): void => {
      if (outputTruncated || text.length === 0) return;
      const bytes = Buffer.byteLength(text, 'utf8');
      if (outputBytes + bytes <= maxOutputBytes) {
        outputChunks.push(text);
        outputBytes += bytes;
        return;
      }
      const kept = truncateUtf8(text, maxOutputBytes - outputBytes);
      if (kept.length > 0) outputChunks.push(kept);
      outputBytes = maxOutputBytes;
      outputTruncated = true;
      anyOutputTruncated = true;
    };
    const startTurnOutput = (): void => {
      outputChunks = [];
      outputBytes = 0;
      outputTruncated = false;
    };
    const streamStatusOf = (rawTruncated: boolean, stdoutTruncated: boolean): 'truncated' | 'complete' =>
      rawTruncated || stdoutTruncated || anyOutputTruncated ? 'truncated' : 'complete';
    const emitEvent = async (ev: CliHarnessEvent): Promise<void> => {
      eventCount++;
      await request.onEvent?.(ev);
    };
    const nextSeq = (): number => ++seq;
    const translation = createAcpTranslationState();

    let activeAcpSessionId: string | undefined;
    let aborted = false;
    let timedOut = false;
    // Whether the current turn made a tool call (announced one, or asked to run one): a reply notice
    // is only ever the whole of a turn that did nothing else. Declared before the client, whose
    // handlers set it and may run before the process has started.
    let turnToolCalls = false;
    // The run's platform tools, served to the agent while it runs (closed in `finally`).
    let runToolsServer: RunToolsServer | undefined;
    const runToolsServerName = (cfg.runToolsServer?.serverName ?? 'neusym').replace(/[^A-Za-z0-9_-]/g, '_');

    const mergedEnv: Record<string, string> = {
      ...(cfg.staticEnv ?? {}),
      ...(request.env ?? {}),
    };

    // The client exists before the process does: a runner may hand over stdout before
    // spawnInSession resolves, and those lines must reach it. Lines it writes before then (a reply
    // to an early agent request) wait in `queuedLines`.
    let stdinTarget: RunnerSessionProcess | undefined;
    const queuedLines: string[] = [];
    const rpcClient = new JsonRpcStdioClient({
      writeLine: (line) => {
        if (stdinTarget === undefined) {
          queuedLines.push(line);
          return true;
        }
        return stdinTarget.writeStdin(line);
      },
      ...(request.maxOutputBytes !== undefined ? { maxRawLogBytes: request.maxOutputBytes } : {}),
      ...(cfg.maxLineBytes !== undefined ? { maxLineBytes: cfg.maxLineBytes } : {}),
      onNotification: async (method, params) => {
        if (method !== 'session/update') return;
        if (isToolCallUpdate(params)) turnToolCalls = true;
        const translated = translateAcpSessionUpdate(params, nextSeq, translation);
        if (translated.assistantTextDelta !== undefined) {
          appendOutput(translated.assistantTextDelta);
        }
        for (const ev of translated.events) {
          await emitEvent(ev);
        }
      },
      onRequest: async (method, params) => {
        if (method === 'session/request_permission') {
          turnToolCalls = true;
          const evalRes = evaluateAcpPermission(
            permissionPolicy,
            params,
            proc?.cwd,
            runToolsServer !== undefined ? `mcp__${runToolsServerName}__` : undefined,
            deniedToolKinds
          );
          await emitEvent({
            kind: 'message',
            seq: nextSeq(),
            role: 'system',
            text: JSON.stringify({
              acpPermission: evalRes.allowed ? 'allowed' : 'denied',
              reason: evalRes.reason,
            }),
          });
          return evalRes.response;
        }
        throw new Error(`Unsupported client method: ${method}`);
      },
    });

    let proc: RunnerSessionProcess | undefined;
    try {
      proc = await this.runner.spawnInSession({
        ...(request.tenantId !== undefined ? { tenantId: request.tenantId } : {}),
        sessionId: request.sessionId,
        claimEpoch: request.claimEpoch,
        command: cfg.command,
        args: [...(cfg.args ?? [])],
        ...(Object.keys(mergedEnv).length > 0 ? { env: mergedEnv } : {}),
        timeoutMs: Math.max(request.timeoutMs + cancelGraceMs + 1_000, 5_000),
        ...(request.maxOutputBytes !== undefined ? { maxOutputBytes: request.maxOutputBytes } : {}),
        onStdout: (chunk) => {
          rpcClient.feedStdout(chunk);
        },
      });
    } catch (err) {
      rpcClient.close('ACP process did not start');
      throw err;
    }
    stdinTarget = proc;
    for (const line of queuedLines.splice(0)) proc.writeStdin(line);

    // Set once the process has exited: kill() then is skipped, since the runner kills by pid (or
    // process group) and the pid may already belong to another process.
    let procExited = false;
    const killIfRunning = (): void => {
      if (!procExited) proc.kill();
    };

    let cancelRequested = false;
    const cancelAndStop = async (reason: 'aborted' | 'timed_out'): Promise<void> => {
      if (cancelRequested) return;
      cancelRequested = true;
      if (reason === 'aborted') aborted = true;
      else timedOut = true;
      if (activeAcpSessionId !== undefined) {
        rpcClient.sendNotification('session/cancel', { sessionId: activeAcpSessionId });
      }
      rpcClient.close(reason === 'aborted' ? 'Run aborted' : 'Run timed out');
      await settledWithin(proc.done, cancelGraceMs);
      killIfRunning();
    };

    const onAbort = (): void => {
      void cancelAndStop('aborted');
    };
    request.signal?.addEventListener('abort', onAbort, { once: true });

    // One clock for the whole run: a follow-up turn gets what is left of it, never a fresh timeout.
    const runDeadlineMs = Date.now() + request.timeoutMs;
    const runTimer = setTimeout(() => {
      void cancelAndStop('timed_out');
    }, Math.max(1, request.timeoutMs));
    runTimer.unref?.();

    // Ensure unexpected early process exit wakes pending RPC calls promptly.
    void proc.done.then(
      () => {
        procExited = true;
        rpcClient.close('ACP process exited');
      },
      (err: unknown) => {
        procExited = true;
        rpcClient.close(err instanceof Error ? err.message : String(err));
      }
    );

    let effectiveModel = request.model;
    // The agent's error answer to the prompt request, when it gave one: where a provider limit shows.
    let promptError: JsonRpcRemoteError | undefined;
    // Follow-up prompts sent for the run's finalReplyCheck.
    let followUps = 0;
    const followUpsField = (): { readonly followUps?: number } => (followUps > 0 ? { followUps } : {});
    try {
      // 1. Handshake: initialize (ACP v2 preview with automatic v1 fallback)
      const clientCapabilities = {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      };
      const clientInfo = { name: 'neusym', version: '0.1.0' };
      let negotiatedVersion = protocolPref === '1.0' ? 1 : 2;
      let initRes: Record<string, unknown>;

      if (protocolPref === '1.0') {
        initRes = (await rpcClient.sendRequest(
          'initialize',
          { protocolVersion: 1, clientCapabilities, clientInfo },
          startupTimeoutMs
        )) as Record<string, unknown>;
        negotiatedVersion = 1;
      } else {
        try {
          initRes = (await rpcClient.sendRequest(
            'initialize',
            { protocolVersion: 2, clientCapabilities, clientInfo },
            startupTimeoutMs
          )) as Record<string, unknown>;
          if (typeof initRes?.protocolVersion === 'number' && initRes.protocolVersion === 1) {
            if (protocolPref === '2.0-preview') {
              throw new Error('ACP agent only supports protocolVersion 1, but adapter requires 2.0-preview.');
            }
            negotiatedVersion = 1;
          }
        } catch (err) {
          if (protocolPref === 'auto' && err instanceof JsonRpcRemoteError && !aborted && !timedOut) {
            initRes = (await rpcClient.sendRequest(
              'initialize',
              { protocolVersion: 1, clientCapabilities, clientInfo },
              startupTimeoutMs
            )) as Record<string, unknown>;
            negotiatedVersion = 1;
          } else {
            throw err;
          }
        }
      }

      if (aborted || timedOut) {
        throw new Error(aborted ? 'ABORTED' : 'TIMEOUT');
      }

      // 2. session/new
      const meta: Record<string, unknown> = {
        ...(cfg.sessionMeta ?? {}),
        instructions: request.instructions,
        instructionsSha256: request.instructionsSha256,
        ...(request.model !== undefined ? { model: request.model } : {}),
        ...(request.runId !== undefined ? { runId: request.runId } : {}),
        ...(request.taskId !== undefined ? { taskId: request.taskId } : {}),
        ...(request.traceId !== undefined ? { traceId: request.traceId } : {}),
      };
      if (request.runTools !== undefined && request.runTools.tools.length > 0) {
        // The run's platform tools reach the agent as an MCP server over HTTP, which the agent must
        // say it takes; otherwise the run fails rather than running without the tools it was given.
        const caps = (initRes as { agentCapabilities?: { mcpCapabilities?: { http?: unknown } } }).agentCapabilities;
        if (caps?.mcpCapabilities?.http !== true) {
          throw Object.assign(
            new Error('ACP agent does not take MCP servers over HTTP (agentCapabilities.mcpCapabilities.http), so the run tools cannot reach it.'),
            { code: CODE_CLI_RUN_TOOLS_UNSUPPORTED }
          );
        }
        runToolsServer = await startRunToolsServer({
          runTools: request.runTools,
          serverName: runToolsServerName,
          ...(cfg.runToolsServer?.listenHost !== undefined ? { listenHost: cfg.runToolsServer.listenHost } : {}),
          ...(cfg.runToolsServer?.advertiseHost !== undefined ? { advertiseHost: cfg.runToolsServer.advertiseHost } : {}),
        });
      }
      // ACP names the session's folder as an absolute path (agents refuse anything else): the one
      // the runner reports for the process. A runner that cannot know it leaves the old '.'.
      const sessionRes = (await rpcClient.sendRequest(
        'session/new',
        { cwd: proc.cwd ?? '.', mcpServers: runToolsServer !== undefined ? [runToolsServer.mcpServer] : [], _meta: meta },
        startupTimeoutMs
      )) as Record<string, unknown>;
      activeAcpSessionId = typeof sessionRes?.sessionId === 'string' ? sessionRes.sessionId : 'acp-session-1';
      if (cfg.sessionMode !== undefined) {
        // Refused or unknown: the request throws and the run fails, never runs in the agent's own mode.
        await rpcClient.sendRequest('session/set_mode', { sessionId: activeAcpSessionId, modeId: cfg.sessionMode }, startupTimeoutMs);
      }
      // The session's config options as the agent last described them: setting the model can change
      // the effort levels on offer, so the effort is chosen from the list the model change returned.
      let configOptions: unknown = sessionRes?.configOptions;
      if (request.model !== undefined && cfg.modelSelection !== 'meta') {
        // ACP chooses a model through the session's `model` config option (Claude Code's adapter
        // never reads `_meta.model`). An agent without one, or one that refuses the id, fails the
        // run: a role never runs on a model other than its own.
        const modelOptionId = modelConfigOptionId(sessionRes?.configOptions);
        if (modelOptionId === undefined) {
          throw Object.assign(
            new Error(
              `ACP agent offers no model config option, so model "${request.model}" cannot be selected (set the adapter's modelSelection to "meta" to only pass it in session/new _meta).`
            ),
            { code: CODE_CLI_MODEL_NOT_SELECTABLE }
          );
        }
        let setRes: Record<string, unknown> | undefined;
        try {
          setRes = (await rpcClient.sendRequest(
            'session/set_config_option',
            { sessionId: activeAcpSessionId, configId: modelOptionId, value: request.model },
            startupTimeoutMs
          )) as Record<string, unknown> | undefined;
        } catch (err) {
          if (!(err instanceof JsonRpcRemoteError)) throw err;
          throw Object.assign(new Error(`ACP agent refused model "${request.model}": ${err.message}`), {
            code: CODE_CLI_MODEL_NOT_SELECTABLE,
          });
        }
        effectiveModel = configOptionValue(setRes?.configOptions, modelOptionId) ?? request.model;
        if (setRes?.configOptions !== undefined) configOptions = setRes.configOptions;
      }
      if (request.effort !== undefined) {
        // Effort goes through the session's effort config option (Claude Code's adapter: id `effort`;
        // ACP category `thought_level`), after the model whose levels it depends on. An agent without
        // one, or one that refuses the level or keeps another, fails the run before any prompt: a role
        // never runs at an effort other than its own.
        const effortOptionId = effortConfigOptionId(configOptions);
        if (effortOptionId === undefined) {
          throw Object.assign(new Error(`ACP agent offers no effort config option, so effort "${request.effort}" cannot be set.`), {
            code: CODE_CLI_EFFORT_NOT_SELECTABLE,
          });
        }
        let setRes: Record<string, unknown> | undefined;
        try {
          setRes = (await rpcClient.sendRequest(
            'session/set_config_option',
            { sessionId: activeAcpSessionId, configId: effortOptionId, value: request.effort },
            startupTimeoutMs
          )) as Record<string, unknown> | undefined;
        } catch (err) {
          if (!(err instanceof JsonRpcRemoteError)) throw err;
          throw Object.assign(new Error(`ACP agent refused effort "${request.effort}": ${err.message}`), {
            code: CODE_CLI_EFFORT_NOT_SELECTABLE,
          });
        }
        const keptEffort = configOptionValue(setRes?.configOptions, effortOptionId);
        if (keptEffort !== undefined && keptEffort !== request.effort) {
          throw Object.assign(new Error(`ACP agent kept effort "${keptEffort}" instead of "${request.effort}".`), {
            code: CODE_CLI_EFFORT_NOT_SELECTABLE,
          });
        }
      }
      const instructionsAccepted =
        negotiatedVersion >= 2 &&
        (sessionRes?.instructionsAccepted === true ||
          (initRes && typeof initRes === 'object' && (initRes as { instructionsInMeta?: unknown }).instructionsInMeta === true));

      const effectivePrompt =
        instructionsAccepted || request.instructions.trim().length === 0
          ? request.prompt
          : `[INSTRUCTIONS]\n${request.instructions}\n[/INSTRUCTIONS]\n\n${request.prompt}`;

      // 3. session/prompt. While the first turn runs, text can be sent into it when the agent says it
      //    takes steering (Claude Code's adapter: `_meta.steering.supported` in `initialize`). When a
      //    turn ends normally and the run's finalReplyCheck asks again, its follow-up is the next
      //    prompt in the same session, and that turn's reply becomes the output.
      const steeringSupported =
        (initRes as { _meta?: { steering?: { supported?: unknown } } })._meta?.steering?.supported === true;
      const replyCheck =
        request.finalReplyCheck !== undefined && request.finalReplyCheck.maxFollowUps > 0 ? request.finalReplyCheck : undefined;
      let firstTurnRunning = false;
      let promptText = effectivePrompt;
      // A limit the agent announced as its whole reply (`limitSignals.replyNotices`).
      let replyLimit: CliProviderLimit | undefined;
      for (let turn = 1; ; turn++) {
        // What the agent said before the first prompt stays part of the first turn's reply.
        if (turn > 1) startTurnOutput();
        turnToolCalls = false;
        const promptPending = rpcClient.sendRequest(
          'session/prompt',
          {
            sessionId: activeAcpSessionId,
            prompt: [{ type: 'text', text: promptText }],
          },
          Math.max(100, runDeadlineMs - Date.now())
        );
        // It is awaited below, after the caller has recorded a follow-up: a turn that fails in the
        // meantime (the agent exits, the time runs out) must not be an unhandled rejection by then.
        promptPending.catch(() => undefined);
        if (turn === 1) {
          firstTurnRunning = true;
          if (request.onSteerReady !== undefined && steeringSupported) {
            const steerSessionId = activeAcpSessionId;
            // Live updates are for the turn that does the work: a follow-up only asks for the reply.
            request.onSteerReady(async (text) => {
              if (!firstTurnRunning || cancelRequested || text.trim().length === 0) return false;
              try {
                // `promptRequired`: never start a new turn when the running one has just ended.
                const res = (await rpcClient.sendRequest(
                  STEERING_METHOD,
                  {
                    sessionId: steerSessionId,
                    prompt: [{ type: 'text', text }],
                    _meta: { steering: { idleBehavior: 'promptRequired' } },
                  },
                  startupTimeoutMs
                )) as { outcome?: unknown } | undefined;
                return res?.outcome === 'injected';
              } catch {
                return false;
              }
            });
          }
        } else if (replyCheck?.onFollowUp !== undefined) {
          // The caller records each follow-up: the agent's stream need not echo a prompt.
          try {
            await replyCheck.onFollowUp({ n: followUps, prompt: promptText });
          } catch {
            // Recording is the caller's: a failure there does not stop the turn.
          }
        }
        let promptRes: Record<string, unknown> | undefined;
        try {
          promptRes = (await promptPending) as Record<string, unknown> | undefined;
        } catch (err) {
          if (err instanceof JsonRpcRemoteError) promptError = err;
          throw err;
        } finally {
          firstTurnRunning = false;
        }

        await rpcClient.drainNotifications();

        if (promptRes && typeof promptRes === 'object') {
          if (typeof promptRes.modelId === 'string') {
            effectiveModel = promptRes.modelId;
          }
          if (typeof promptRes.output === 'string' && outputChunks.length === 0) {
            appendOutput(promptRes.output);
          }
          const usage =
            promptRes.usage && typeof promptRes.usage === 'object' && !Array.isArray(promptRes.usage)
              ? (promptRes.usage as Record<string, unknown>)
              : undefined;
          if (usage) {
            await emitEvent({
              kind: 'usage_observation',
              seq: nextSeq(),
              ...(typeof usage.modelId === 'string'
                ? { modelId: usage.modelId }
                : effectiveModel !== undefined
                  ? { modelId: effectiveModel }
                  : {}),
              ...(typeof usage.inputTokens === 'number' ? { inputTokens: usage.inputTokens } : {}),
              ...(typeof usage.outputTokens === 'number' ? { outputTokens: usage.outputTokens } : {}),
              ...(typeof usage.costUsd === 'number' ? { costUsd: usage.costUsd } : {}),
            });
          }
        }

        // Only a turn that reached its end is judged: one the agent stopped for a token limit, a
        // refusal or a cancel ends the run as it is, and so does a run being stopped.
        const stopReason = promptRes?.stopReason;
        const endedNormally = !cancelRequested && (stopReason === undefined || stopReason === 'end_turn');
        // A limit notice is looked for before the reply is judged: a notice is no answer to ask again for.
        if (endedNormally && !turnToolCalls && !outputTruncated) {
          replyLimit = matchReplyNotice(cfg.limitSignals, outputChunks.join(''), Date.now());
          if (replyLimit !== undefined) break;
        }
        if (!endedNormally || replyCheck === undefined || followUps >= replyCheck.maxFollowUps) break;
        let verdict: CliFinalReplyVerdict;
        try {
          verdict = await replyCheck.check(outputChunks.join(''));
        } catch {
          break;
        }
        if (verdict.fine) break;
        followUps++;
        promptText = verdict.followUp;
      }

      proc.endStdin();
      // Give the agent cancelGraceMs to exit on its own; the grace timer is cleared when it does,
      // so no kill() reaches a process that is already gone.
      await settledWithin(proc.done, cancelGraceMs);
      killIfRunning();
      const execRes = await proc.done;
      rpcClient.flushBuffer();
      await rpcClient.drainNotifications();

      const raw = rpcClient.getRawStreamLog();
      if (replyLimit !== undefined) {
        return {
          status: 'failed',
          adapter: request.adapter,
          adapterVersion,
          ...(effectiveModel !== undefined ? { effectiveModel } : {}),
          streamStatus: streamStatusOf(raw.truncated, execRes.stdoutTruncated),
          exitCode: execRes.exitCode ?? 0,
          output: outputChunks.join(''),
          errorCode: CODE_CLI_PROVIDER_LIMIT,
          providerLimit: replyLimit,
          ...(raw.text.length > 0 ? { rawStreamLog: raw.text } : {}),
          eventCount,
          ...followUpsField(),
        };
      }
      return {
        status: 'ok',
        adapter: request.adapter,
        adapterVersion,
        ...(effectiveModel !== undefined ? { effectiveModel } : {}),
        streamStatus: streamStatusOf(raw.truncated, execRes.stdoutTruncated),
        exitCode: execRes.exitCode ?? 0,
        output: outputChunks.join(''),
        ...(raw.text.length > 0 ? { rawStreamLog: raw.text } : {}),
        eventCount,
        ...followUpsField(),
      };
    } catch (err) {
      if (isRunnerSessionError(err)) {
        throw err;
      }
      proc.endStdin();
      killIfRunning();
      const execRes = await proc.done.catch(() => ({
        exitCode: null,
        stdout: '',
        stderr: '',
        stdoutTruncated: false,
        stderrTruncated: false,
        timedOut: false,
        durationMs: 0,
      }));
      const raw = rpcClient.getRawStreamLog();

      if (aborted) {
        return {
          status: 'aborted',
          adapter: request.adapter,
          adapterVersion,
          ...(effectiveModel !== undefined ? { effectiveModel } : {}),
          streamStatus: streamStatusOf(raw.truncated, execRes.stdoutTruncated),
          exitCode: null,
          errorCode: 'ABORTED',
          ...(outputChunks.length > 0 ? { output: outputChunks.join('') } : {}),
          ...(raw.text.length > 0 ? { rawStreamLog: raw.text } : {}),
          eventCount,
          ...followUpsField(),
        };
      }
      if (timedOut || execRes.timedOut) {
        return {
          status: 'timed_out',
          adapter: request.adapter,
          adapterVersion,
          ...(effectiveModel !== undefined ? { effectiveModel } : {}),
          streamStatus: streamStatusOf(raw.truncated, execRes.stdoutTruncated),
          exitCode: null,
          errorCode: CODE_CLI_HARNESS_TIMEOUT,
          ...(outputChunks.length > 0 ? { output: outputChunks.join('') } : {}),
          ...(raw.text.length > 0 ? { rawStreamLog: raw.text } : {}),
          eventCount,
          ...followUpsField(),
        };
      }

      const msg = err instanceof Error ? err.message : String(err);
      const providerLimit = promptError !== undefined ? matchProviderLimit(cfg.limitSignals, promptError) : undefined;
      if (providerLimit !== undefined) {
        return {
          status: 'failed',
          adapter: request.adapter,
          adapterVersion,
          ...(effectiveModel !== undefined ? { effectiveModel } : {}),
          streamStatus: streamStatusOf(raw.truncated, execRes.stdoutTruncated),
          exitCode: execRes.exitCode ?? 1,
          output: outputChunks.length > 0 ? outputChunks.join('') : msg,
          errorCode: CODE_CLI_PROVIDER_LIMIT,
          providerLimit,
          ...(raw.text.length > 0 ? { rawStreamLog: raw.text } : {}),
          eventCount,
          ...followUpsField(),
        };
      }
      await emitEvent({
        kind: 'error',
        seq: nextSeq(),
        code: CODE_CLI_HARNESS_FAILED,
        message: msg,
      });
      return {
        status: 'failed',
        adapter: request.adapter,
        adapterVersion,
        ...(effectiveModel !== undefined ? { effectiveModel } : {}),
        streamStatus: streamStatusOf(raw.truncated, execRes.stdoutTruncated),
        exitCode: execRes.exitCode ?? 1,
        output: outputChunks.length > 0 ? outputChunks.join('') : msg,
        errorCode: RUN_REFUSAL_CODES.has(String((err as { code?: unknown }).code))
          ? String((err as { code?: unknown }).code)
          : CODE_CLI_HARNESS_FAILED,
        ...(raw.text.length > 0 ? { rawStreamLog: raw.text } : {}),
        eventCount,
        ...followUpsField(),
      };
    } finally {
      clearTimeout(runTimer);
      request.signal?.removeEventListener('abort', onAbort);
      await runToolsServer?.close().catch(() => undefined);
      rpcClient.close('ACP run finished');
    }
  }
}

export function createAcpCliHarness(options: AcpCliHarnessOptions): AcpCliHarness {
  return new AcpCliHarness(options);
}

export const acpCliHarnessDriver: DriverDefinition<CliHarnessDriver> = {
  manifest: ACP_CLI_HARNESS_MANIFEST,
  contract: CLI_HARNESS_CONTRACT,
  create(env, config) {
    const runner = env.requireDriver<RunnerDriver>(RUNNER_PORT);
    const rawAdapters =
      config.adapters && typeof config.adapters === 'object' && !Array.isArray(config.adapters)
        ? (config.adapters as Readonly<Record<string, AcpAdapterConfig>>)
        : {};
    return createAcpCliHarness({
      runner,
      adapters: rawAdapters,
    });
  },
};

export default acpCliHarnessDriver;

/** The id of the session config option that selects the model (category `model`, or id `model`). */
function modelConfigOptionId(raw: unknown): string | undefined {
  if (!Array.isArray(raw)) return undefined;
  const options = raw.filter((o): o is Record<string, unknown> => o !== null && typeof o === 'object' && typeof (o as { id?: unknown }).id === 'string');
  const found = options.find((o) => o.category === 'model') ?? options.find((o) => o.id === 'model');
  return found?.id as string | undefined;
}

/** The id of the session config option that sets the effort (category `thought_level`, or id `effort`). */
function effortConfigOptionId(raw: unknown): string | undefined {
  if (!Array.isArray(raw)) return undefined;
  const options = raw.filter((o): o is Record<string, unknown> => o !== null && typeof o === 'object' && typeof (o as { id?: unknown }).id === 'string');
  const found = options.find((o) => o.category === 'thought_level') ?? options.find((o) => o.id === 'effort');
  return found?.id as string | undefined;
}

/** The current value of config option `id` in a `configOptions` list, when it is a string. */
function configOptionValue(raw: unknown, id: string): string | undefined {
  if (!Array.isArray(raw)) return undefined;
  const found = raw.find((o) => o !== null && typeof o === 'object' && (o as { id?: unknown }).id === id) as { currentValue?: unknown } | undefined;
  return typeof found?.currentValue === 'string' ? found.currentValue : undefined;
}

/** Whether a `session/update` announces or updates a tool call. */
function isToolCallUpdate(params: Record<string, unknown>): boolean {
  const update =
    params.update && typeof params.update === 'object' && !Array.isArray(params.update)
      ? (params.update as Record<string, unknown>)
      : params;
  const kind = typeof update.sessionUpdate === 'string' ? update.sessionUpdate : update.kind;
  return kind === 'tool_call' || kind === 'tool_call_update';
}

/** Refusals a failed run reports by their own code rather than `CLI_HARNESS_FAILED`. */
const RUN_REFUSAL_CODES: ReadonlySet<string> = new Set([
  CODE_CLI_MODEL_NOT_SELECTABLE,
  CODE_CLI_EFFORT_NOT_SELECTABLE,
  CODE_CLI_RUN_TOOLS_UNSUPPORTED,
]);

/** Claude Code's adapter's extension method for sending text into a running turn. */
const STEERING_METHOD = '_session/steering';
