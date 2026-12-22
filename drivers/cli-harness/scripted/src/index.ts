import {
  CLI_HARNESS_CONTRACT,
  CODE_CLI_ADAPTER_NOT_FOUND,
  CODE_CLI_INSTRUCTIONS_HASH_MISMATCH,
  type CliFinalReplyVerdict,
  type CliHarnessAdapterDescriptor,
  type CliHarnessDriver,
  type CliHarnessEvent,
  type CliHarnessRunRequest,
  type CliHarnessRunResult,
} from '@neusym/contract-cli-harness';
import {
  CODE_SESSION_NOT_FOUND,
  RUNNER_PORT,
  type RunnerDriver,
} from '@neusym/contract-runner';
import { sha256Hex, type DriverDefinition, type DriverManifest } from '@neusym/sdk';
import driverJson from '../driver.json' with { type: 'json' };

export const SCRIPTED_CLI_HARNESS_MANIFEST: DriverManifest = driverJson as DriverManifest;

export interface ScriptedCliCommand {
  readonly command: string;
  readonly args?: readonly string[];
}

export interface ScriptedCliRun {
  readonly commands?: readonly ScriptedCliCommand[];
  readonly events?: readonly CliHarnessEvent[];
  readonly result: Pick<CliHarnessRunResult, 'status' | 'output' | 'exitCode' | 'errorCode' | 'providerLimit'>;
  readonly effectiveModel?: string;
  readonly delayMs?: number;
}

export type ScriptedCliTurn =
  | ScriptedCliRun
  | ((request: CliHarnessRunRequest, callIndex: number) => ScriptedCliRun | Promise<ScriptedCliRun>);

export interface ScriptedCliHarnessOptions {
  readonly runner: RunnerDriver;
  readonly adapters?: readonly string[];
  readonly adapterVersion?: string;
  readonly runs?: readonly ScriptedCliTurn[];
  readonly defaultRun?: ScriptedCliTurn;
}

export interface RecordedCliHarnessCall {
  readonly callIndex: number;
  readonly adapter: string;
  readonly tenantId?: string;
  readonly sessionId: string;
  readonly claimEpoch: number;
  readonly prompt: string;
  readonly instructionsSha256: string;
  readonly model?: string;
  readonly effort?: string;
  /** Set on a turn that answered a follow-up prompt (`finalReplyCheck`): which one (1 for the first). */
  readonly followUp?: number;
  /** The run's result, or for a turn that was followed up, that turn's own. */
  readonly result: CliHarnessRunResult;
}

function waitAbortable(ms: number, signal?: AbortSignal): Promise<'done' | 'aborted'> {
  if (signal?.aborted) return Promise.resolve('aborted');
  if (ms <= 0) return Promise.resolve('done');
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve('aborted');
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve('done');
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Resolves with `promise`'s value, or `undefined` as soon as `signal` aborts. */
function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  if (signal.aborted) return Promise.resolve(undefined);
  return new Promise((resolve, reject) => {
    const onAbort = () => resolve(undefined);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}

function isRunnerSessionError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === 'FENCE_STALE' || code === CODE_SESSION_NOT_FOUND;
}

export class ScriptedCliHarness implements CliHarnessDriver {
  readonly id = 'cli-harness-scripted';
  private readonly runner: RunnerDriver;
  private readonly adapters: ReadonlySet<string>;
  private readonly adapterVersion: string;
  private readonly queue: ScriptedCliTurn[];
  private readonly defaultRun?: ScriptedCliTurn;
  private readonly history: RecordedCliHarnessCall[] = [];
  private calls = 0;

  constructor(options: ScriptedCliHarnessOptions) {
    this.runner = options.runner;
    this.adapters = new Set(options.adapters && options.adapters.length > 0 ? options.adapters : ['default']);
    this.adapterVersion = options.adapterVersion ?? 'scripted-1.0';
    this.queue = [...(options.runs ?? [])];
    this.defaultRun = options.defaultRun;
  }

  enqueue(...runs: ScriptedCliTurn[]): void {
    this.queue.push(...runs);
  }

  getCalls(): readonly RecordedCliHarnessCall[] {
    return this.history;
  }

  describeAdapter(adapter: string): CliHarnessAdapterDescriptor | undefined {
    if (!this.adapters.has(adapter)) return undefined;
    return { adapter, adapterVersion: this.adapterVersion };
  }

  async run(request: CliHarnessRunRequest): Promise<CliHarnessRunResult> {
    const desc = this.describeAdapter(request.adapter);
    if (!desc) {
      throw Object.assign(new Error(`Unknown CLI harness adapter "${request.adapter}".`), {
        code: CODE_CLI_ADAPTER_NOT_FOUND,
      });
    }

    const expectedSha = sha256Hex(request.instructions);
    if (expectedSha !== request.instructionsSha256) {
      throw Object.assign(
        new Error(
          `Instructions SHA-256 mismatch: expected ${request.instructionsSha256}, computed ${expectedSha}.`
        ),
        { code: CODE_CLI_INSTRUCTIONS_HASH_MISMATCH }
      );
    }

    if (!this.runner.execInSession) {
      throw new Error('Bound runner@1 driver does not support sessions (execInSession missing).');
    }

    // Each turn takes the next scripted run (a follow-up turn too) and counts as a call.
    const nextTurn = (): { readonly turn: ScriptedCliTurn; readonly callIndex: number } => {
      const index = ++this.calls;
      const next = this.queue.shift() ?? this.defaultRun;
      if (!next) {
        throw new Error(
          `ScriptedCliHarness exhausted after ${index - 1} run(s); no scripted run queued for call #${index}.`
        );
      }
      return { turn: next, callIndex: index };
    };
    let { turn, callIndex } = nextTurn();
    // The request the current turn sees: a follow-up turn's prompt is the follow-up.
    let turnRequest: CliHarnessRunRequest = request;
    let followUps = 0;
    const replyCheck =
      request.finalReplyCheck !== undefined && request.finalReplyCheck.maxFollowUps > 0 ? request.finalReplyCheck : undefined;

    const recordAndReturn = (result: CliHarnessRunResult): CliHarnessRunResult => {
      this.history.push({
        callIndex,
        adapter: request.adapter,
        ...(request.tenantId !== undefined ? { tenantId: request.tenantId } : {}),
        sessionId: request.sessionId,
        claimEpoch: request.claimEpoch,
        prompt: turnRequest.prompt,
        instructionsSha256: request.instructionsSha256,
        ...(request.model !== undefined ? { model: request.model } : {}),
        ...(request.effort !== undefined ? { effort: request.effort } : {}),
        ...(followUps > 0 ? { followUp: followUps } : {}),
        result,
      });
      return result;
    };

    const abortedResult = (eventCount: number, rawStreamLog: string, streamStatus: 'complete' | 'truncated'): CliHarnessRunResult =>
      recordAndReturn({
        status: 'aborted',
        adapter: desc.adapter,
        adapterVersion: desc.adapterVersion,
        ...(request.model !== undefined ? { effectiveModel: request.model } : {}),
        streamStatus,
        exitCode: null,
        errorCode: 'ABORTED',
        ...(rawStreamLog.length > 0 ? { rawStreamLog } : {}),
        eventCount,
        ...(followUps > 0 ? { followUps } : {}),
      });

    if (request.signal?.aborted) {
      return abortedResult(0, '', 'complete');
    }

    // The clock starts before the scripted turn is resolved: a slow turn function counts too.
    const timeoutController = new AbortController();
    let timedOut = false;
    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      timeoutController.abort('TIMEOUT');
    }, Math.max(1, request.timeoutMs));
    timeoutTimer.unref?.();

    const combined = new AbortController();
    const propagateAbort = () => combined.abort();
    request.signal?.addEventListener('abort', propagateAbort, { once: true });
    timeoutController.signal.addEventListener('abort', propagateAbort, { once: true });
    if (request.signal?.aborted) combined.abort();

    let eventCount = 0;
    const rawLines: string[] = [];
    let rawBytes = 0;
    let streamStatus: 'complete' | 'truncated' = 'complete';
    const maxOutputBytes = request.maxOutputBytes;
    let effectiveModel = request.model;

    const timedOutResult = (): CliHarnessRunResult =>
      recordAndReturn({
        status: 'timed_out',
        adapter: desc.adapter,
        adapterVersion: desc.adapterVersion,
        ...(effectiveModel !== undefined ? { effectiveModel } : {}),
        streamStatus,
        exitCode: null,
        errorCode: 'TIMEOUT',
        ...(rawLines.length > 0 ? { rawStreamLog: rawLines.join('\n') } : {}),
        eventCount,
        ...(followUps > 0 ? { followUps } : {}),
      });
    /**
     * The run's verdict when it was cut short, checked after every step that can take time: the
     * timer firing during the last command (whose runner resolves normally once stopped) must not
     * end as `ok` just because no later step looks at the flag.
     */
    const interrupted = (): CliHarnessRunResult | undefined => {
      if (request.signal?.aborted) return abortedResult(eventCount, rawLines.join('\n'), streamStatus);
      if (timedOut) return timedOutResult();
      return undefined;
    };

    try {
      // Events of every turn go on in one stream: a follow-up turn's seq numbers continue past the
      // highest one already delivered.
      let seqBase = 0;
      for (;;) {
        let spec: ScriptedCliRun;
        if (typeof turn === 'function') {
          const resolved = await raceAbort(Promise.resolve(turn(turnRequest, callIndex)), combined.signal);
          if (resolved === undefined) return interrupted() ?? timedOutResult();
          spec = resolved;
        } else {
          spec = turn;
        }
        effectiveModel = spec.effectiveModel ?? request.model;

        // Always exercise execInSession at least once so tenant ownership and claimEpoch fencing
        // are enforced by the runner even when a scripted run has no explicit shell commands.
        const commands: readonly ScriptedCliCommand[] =
          spec.commands && spec.commands.length > 0 ? spec.commands : [{ command: 'true' }];

        for (const cmd of commands) {
          const stop = interrupted();
          if (stop) return stop;
          try {
            await this.runner.execInSession({
              ...(request.tenantId !== undefined ? { tenantId: request.tenantId } : {}),
              sessionId: request.sessionId,
              claimEpoch: request.claimEpoch,
              command: cmd.command,
              ...(cmd.args !== undefined ? { args: cmd.args } : {}),
              ...(request.env !== undefined ? { env: request.env } : {}),
              timeoutMs: request.timeoutMs,
              signal: combined.signal,
            });
          } catch (err) {
            if (isRunnerSessionError(err)) throw err;
            const stop = interrupted();
            if (stop) return stop;
            throw err;
          }
        }
        const afterCommands = interrupted();
        if (afterCommands) return afterCommands;

        if (spec.delayMs !== undefined && spec.delayMs > 0) {
          await waitAbortable(spec.delayMs, combined.signal);
          const afterDelay = interrupted();
          if (afterDelay) return afterDelay;
        }

        const sortedEvents = [...(spec.events ?? [])]
          .sort((a, b) => a.seq - b.seq)
          .map((ev) => (seqBase > 0 ? { ...ev, seq: ev.seq + seqBase } : ev));
        for (const ev of sortedEvents) {
          const stop = interrupted();
          if (stop) return stop;
          const line = JSON.stringify(ev);
          const lineBytes = Buffer.byteLength(line, 'utf8') + (rawLines.length > 0 ? 1 : 0);
          if (maxOutputBytes !== undefined && rawBytes + lineBytes > maxOutputBytes) {
            streamStatus = 'truncated';
          } else {
            rawLines.push(line);
            rawBytes += lineBytes;
          }
          eventCount++;
          seqBase = Math.max(seqBase, ev.seq);
          await request.onEvent?.(ev);
        }

        const atEnd = interrupted();
        if (atEnd) return atEnd;

        const turnResult: CliHarnessRunResult = {
          status: spec.result.status,
          adapter: desc.adapter,
          adapterVersion: desc.adapterVersion,
          ...(effectiveModel !== undefined ? { effectiveModel } : {}),
          streamStatus,
          exitCode: spec.result.exitCode,
          ...(spec.result.output !== undefined ? { output: spec.result.output } : {}),
          ...(spec.result.errorCode !== undefined ? { errorCode: spec.result.errorCode } : {}),
          ...(spec.result.providerLimit !== undefined ? { providerLimit: spec.result.providerLimit } : {}),
          ...(rawLines.length > 0 ? { rawStreamLog: rawLines.join('\n') } : {}),
          eventCount,
          ...(followUps > 0 ? { followUps } : {}),
        };
        // A scripted turn ends normally when its result is `ok`; only then is its reply checked.
        if (turnResult.status !== 'ok' || replyCheck === undefined || followUps >= replyCheck.maxFollowUps) {
          return recordAndReturn(turnResult);
        }
        let verdict: CliFinalReplyVerdict;
        try {
          verdict = await replyCheck.check(turnResult.output ?? '');
        } catch {
          return recordAndReturn(turnResult);
        }
        if (verdict.fine) return recordAndReturn(turnResult);
        recordAndReturn(turnResult);
        followUps++;
        ({ turn, callIndex } = nextTurn());
        turnRequest = { ...request, prompt: verdict.followUp };
        try {
          await replyCheck.onFollowUp?.({ n: followUps, prompt: verdict.followUp });
        } catch {
          // Recording is the caller's: a failure there does not stop the turn.
        }
      }
    } finally {
      clearTimeout(timeoutTimer);
      request.signal?.removeEventListener('abort', propagateAbort);
      timeoutController.signal.removeEventListener('abort', propagateAbort);
    }
  }
}

export function createScriptedCliHarness(options: ScriptedCliHarnessOptions): ScriptedCliHarness {
  return new ScriptedCliHarness(options);
}

export const scriptedCliHarnessDriver: DriverDefinition<ScriptedCliHarness> = {
  manifest: SCRIPTED_CLI_HARNESS_MANIFEST,
  contract: CLI_HARNESS_CONTRACT,
  create(env, config) {
    const runner = env.requireDriver<RunnerDriver>(RUNNER_PORT);
    const runtime = env.runtime ?? {};
    return new ScriptedCliHarness({
      runner,
      adapters: config.adapters as readonly string[] | undefined,
      adapterVersion: config.adapterVersion as string | undefined,
      runs: runtime.runs as readonly ScriptedCliTurn[] | undefined,
      defaultRun: runtime.defaultRun as ScriptedCliTurn | undefined,
    });
  },
};

export default scriptedCliHarnessDriver;
