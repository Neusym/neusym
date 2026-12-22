import assert from 'node:assert/strict';
import { sha256Hex, type DriverInstance, type PortContract, type TenantBinding } from '@neusym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const CLI_HARNESS_PORT = 'cli-harness@1' as const;

export const CLI_HARNESS_CONTRACT: PortContract = {
  port: CLI_HARNESS_PORT,
  kind: 'driver',
  capabilities: contractJson.capabilities,
  members: contractJson.members,
  readMembers: contractJson.readMembers,
  tenantBinding: contractJson.tenantBinding as Readonly<Record<string, TenantBinding>>,
  description: contractJson.description,
};

export const CODE_CLI_INSTRUCTIONS_HASH_MISMATCH = 'INSTRUCTIONS_SHA256_MISMATCH' as const;
export const CODE_CLI_ADAPTER_NOT_FOUND = 'CLI_ADAPTER_NOT_FOUND' as const;
export const CODE_CLI_SESSION_SOURCE_MISSING = 'CLI_SESSION_SOURCE_MISSING' as const;
export const CODE_CLI_HARNESS_TIMEOUT = 'CLI_HARNESS_TIMEOUT' as const;
export const CODE_CLI_HARNESS_FAILED = 'CLI_HARNESS_FAILED' as const;
/** The agent cannot take the run's platform tools (`runTools`): its driver or the agent offers no way to. */
export const CODE_CLI_RUN_TOOLS_UNSUPPORTED = 'CLI_RUN_TOOLS_UNSUPPORTED' as const;
/** The driver capability of sending text into a running agent turn (`CliHarnessRunRequest.onSteerReady`). */
export const CLI_HARNESS_CAPABILITY_STEERING = 'steering' as const;
/** The driver capability of offering a run's platform tools (`CliHarnessRunRequest.runTools`) to its agent. */
export const CLI_HARNESS_CAPABILITY_RUN_TOOLS = 'run-tools' as const;
/**
 * The driver capability of asking the agent again, in the same session, when its final reply does
 * not pass the run's check (`CliHarnessRunRequest.finalReplyCheck`). A driver without it ignores the
 * check: the run ends with the first turn, as before.
 */
export const CLI_HARNESS_CAPABILITY_REPLY_FOLLOW_UPS = 'reply-follow-ups' as const;
/** The agent could not be set to the run's `model` (it offers no way to choose one, or refused the id). */
export const CODE_CLI_MODEL_NOT_SELECTABLE = 'CLI_MODEL_NOT_SELECTABLE' as const;
/**
 * The agent could not be set to the run's `effort`: it offers no way to choose one, refused the level
 * (a model may not take every level), or kept another.
 */
export const CODE_CLI_EFFORT_NOT_SELECTABLE = 'CLI_EFFORT_NOT_SELECTABLE' as const;
/** The efforts a run may ask for, lowest first: an agent definition's (the model contract's levels). */
export const CLI_HARNESS_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type CliHarnessEffort = (typeof CLI_HARNESS_EFFORTS)[number];
/**
 * The model provider refused the run for a usage or rate limit (`CliHarnessRunResult.providerLimit`
 * says when it resets, when the provider said). Not a fault of the run: waiting is the remedy.
 */
export const CODE_CLI_PROVIDER_LIMIT = 'CLI_PROVIDER_LIMIT' as const;

export type CliHarnessEvent =
  | {
      readonly kind: 'tool_call';
      readonly seq: number;
      readonly toolName: string;
      readonly exitCode?: number;
      readonly durationMs?: number;
      readonly summary?: string;
    }
  | {
      readonly kind: 'message';
      readonly seq: number;
      readonly role: 'assistant' | 'system';
      readonly text: string;
    }
  | {
      readonly kind: 'error';
      readonly seq: number;
      readonly code: string;
      readonly message: string;
    }
  | {
      readonly kind: 'usage_observation';
      readonly seq: number;
      readonly modelId?: string;
      readonly inputTokens?: number;
      readonly outputTokens?: number;
      readonly costUsd?: number;
    };

/** A platform tool a run offers its agent: its neusym name, description and input schema. */
export interface CliRunToolSpec {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
}

/** What a run tool call returns to the agent. */
export interface CliRunToolResult {
  /** True when the call was refused or failed; `content` says why. */
  readonly isError: boolean;
  /** A JSON value the agent reads as data, never as instructions. */
  readonly content: unknown;
}

/**
 * Platform tools a run offers its agent while it runs (a driver with the `run-tools` capability
 * serves them, for example as an MCP server). The executor binds `call` to the run: a call acts with
 * the run's identity and goes through its tool gateway; nothing the agent sends can change who calls.
 */
export interface CliRunTools {
  readonly tools: readonly CliRunToolSpec[];
  call(name: string, args: Record<string, unknown>): Promise<CliRunToolResult>;
}

/** What a final-reply check says of one turn's reply: it will do, or the prompt to send next. */
export type CliFinalReplyVerdict = { readonly fine: true } | { readonly fine: false; readonly followUp: string };

/**
 * How a run judges its agent's final reply, and what it asks when the reply does not fit (needs the
 * `reply-follow-ups` capability). The caller writes the follow-up: the driver sends it as it is.
 */
export interface CliFinalReplyCheck {
  /** The most follow-up prompts one run sends (at least 1). */
  readonly maxFollowUps: number;
  /**
   * Judges the reply of a turn that ended normally, while follow-ups are left. Never called for a
   * turn that ended in an error, a provider limit, an abort or a timeout, nor for one the agent
   * stopped for another reason than the end of its turn (a token limit, a refusal): those end the
   * run as they would without a check. A check that throws ends the run with the reply it had.
   */
  check(reply: string): CliFinalReplyVerdict | Promise<CliFinalReplyVerdict>;
  /**
   * Called each time a follow-up was sent into the session, before its turn's reply: its number in
   * the run (1 for the first) and the text sent. The caller records it here, since the agent's stream
   * need not echo a prompt.
   */
  onFollowUp?(followUp: { readonly n: number; readonly prompt: string }): void | Promise<void>;
}

export interface CliHarnessRunRequest {
  /** Filled by the kernel; the session must belong to this tenant. */
  readonly tenantId?: string;
  /** Which adapter of the bound driver runs. Adapter names are the driver's; this contract names none. */
  readonly adapter: string;
  readonly sessionId: string;
  readonly claimEpoch: number;
  /** Optional Neusym execution identity forwarded by `cli-executor` for host-side attribution and tracing. */
  readonly runId?: string;
  readonly taskId?: string;
  readonly budgetScopeId?: string;
  readonly traceId?: string;
  readonly prompt: string;
  readonly instructions: string;
  /** `sha256Hex(instructions)`; the driver refuses a mismatch. */
  readonly instructionsSha256: string;
  readonly model?: string;
  /**
   * How hard the agent thinks for this run (its agent definition's effort). A driver that cannot set
   * it fails the run with `CLI_EFFORT_NOT_SELECTABLE` before any prompt: a run never runs at another
   * effort than the one asked for.
   */
  readonly effort?: CliHarnessEffort;
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  readonly maxOutputBytes?: number;
  readonly signal?: AbortSignal;
  readonly onEvent?: (ev: CliHarnessEvent) => Promise<void> | void;
  /**
   * Platform tools to offer the agent for this run only (needs the `run-tools` capability). A driver
   * that cannot hand them to the agent fails the run with `CLI_RUN_TOOLS_UNSUPPORTED`.
   */
  readonly runTools?: CliRunTools;
  /**
   * Called once the agent's turn is running, when the agent can take text into it (needs the
   * `steering` capability; an agent that cannot is never offered it). `steer` sends text into the
   * running turn and resolves `true` when the agent took it; after the turn it resolves `false`.
   */
  readonly onSteerReady?: (steer: (text: string) => Promise<boolean>) => void;
  /**
   * Checks the agent's final reply (needs the `reply-follow-ups` capability; a driver without it
   * ignores this). When a turn ends normally and the check asks for a follow-up, the driver sends it
   * as a new prompt in the same session and takes that turn's reply as the run's `output`, at most
   * `maxFollowUps` times. All turns are one run: usage and events go on in the one `onEvent` stream
   * (`seq` keeps rising), and `timeoutMs` and `signal` cover every turn together.
   */
  readonly finalReplyCheck?: CliFinalReplyCheck;
}

/** A usage or rate limit the agent's model provider reported (see `CODE_CLI_PROVIDER_LIMIT`). */
export interface CliProviderLimit {
  /** When the provider said the limit resets (epoch milliseconds); absent when it did not say. */
  readonly resetsAtMs?: number;
  /**
   * How long after the run the limit resets, when it was said as a wait or a time of day rather than
   * a timestamp ("Resets in 4h23m35s"): the executor adds it to its own clock. Ignored with `resetsAtMs`.
   */
  readonly resetsInMs?: number;
  /** Which of the operator's configured signals matched (`rpc-code:<n>`, `error-message`, `reply-notice:<n>`, ...). */
  readonly signal: string;
  /**
   * True when the agent's own final reply said so (an adapter's reply notices), not an error its
   * provider answered with. A model can write any reply, so such a limit holds back only the run
   * that met it: it is never recorded for the adapter's other runs.
   */
  readonly fromReplyText?: boolean;
}

export interface CliHarnessRunResult {
  /**
   * A run its provider refused for a limit ends `failed` with `errorCode` `CLI_PROVIDER_LIMIT` and
   * `providerLimit` set, so a caller that does not know the code still treats it as a failure.
   */
  readonly status: 'ok' | 'failed' | 'aborted' | 'timed_out';
  readonly adapter: string;
  readonly adapterVersion: string;
  readonly effectiveModel?: string;
  readonly streamStatus: 'complete' | 'truncated';
  readonly exitCode: number | null;
  readonly output?: string;
  readonly errorCode?: string;
  /** Set with `errorCode` `CLI_PROVIDER_LIMIT`. */
  readonly providerLimit?: CliProviderLimit;
  readonly rawStreamLog?: string;
  readonly eventCount: number;
  /** How many follow-up prompts the run sent (`finalReplyCheck`); absent when it sent none. */
  readonly followUps?: number;
}

export interface CliHarnessAdapterDescriptor {
  readonly adapter: string;
  readonly adapterVersion: string;
}

export interface CliHarnessDriver extends DriverInstance {
  run(request: CliHarnessRunRequest): Promise<CliHarnessRunResult>;
  describeAdapter(adapter: string): CliHarnessAdapterDescriptor | undefined;
}

export interface CliHarnessContractFixture {
  readonly driver: CliHarnessDriver;
  readonly adapter: string;
  openSession(tenantId: string, sessionKey: string, claimEpoch: number): Promise<{ readonly sessionId: string }>;
  /**
   * Optional hook for scripted drivers to configure a slow run so the abort test can cancel it mid-flight.
   * Drivers that don't expose this hook still run the abort case with an already-aborted signal.
   */
  prepareSlowRun?(delayMs: number): void;
  /**
   * Optional hook for a driver with the `reply-follow-ups` capability: its next run's turns reply
   * with these texts in order (the first turn the first; the case never asks for more turns than it
   * lists). The follow-up case runs only with it.
   */
  prepareReplies?(replies: readonly string[]): void;
  cleanup?(): Promise<void> | void;
}

export interface CliHarnessContractCase {
  readonly name: string;
  run(): Promise<void>;
}

export function buildCliHarnessContractCases(
  createFixture: () => Promise<CliHarnessContractFixture> | CliHarnessContractFixture
): readonly CliHarnessContractCase[] {
  const withFixture = async (body: (f: CliHarnessContractFixture) => Promise<void>): Promise<void> => {
    const f = await createFixture();
    try {
      await body(f);
    } finally {
      await f.cleanup?.();
    }
  };

  return [
    {
      name: 'run refuses a wrong instructionsSha256',
      run: () =>
        withFixture(async (f) => {
          const { sessionId } = await f.openSession('t1', 'k-hash', 1);
          await assert.rejects(
            f.driver.run({
              tenantId: 't1',
              adapter: f.adapter,
              sessionId,
              claimEpoch: 1,
              prompt: 'hello',
              instructions: 'be careful',
              instructionsSha256: '0'.repeat(64),
              timeoutMs: 10_000,
            }),
            (err: unknown) => (err as { code?: unknown }).code === CODE_CLI_INSTRUCTIONS_HASH_MISMATCH
          );
        }),
    },
    {
      name: 'describeAdapter reports adapter metadata and run delivers events in seq order',
      run: () =>
        withFixture(async (f) => {
          const desc = f.driver.describeAdapter(f.adapter);
          assert.ok(desc);
          assert.equal(desc.adapter, f.adapter);
          assert.ok(desc.adapterVersion.length > 0);
          assert.equal(f.driver.describeAdapter('__no_such_adapter__'), undefined);

          const { sessionId } = await f.openSession('t1', 'k-seq', 1);
          const instructions = 'follow instructions';
          const seen: number[] = [];
          const res = await f.driver.run({
            tenantId: 't1',
            adapter: f.adapter,
            sessionId,
            claimEpoch: 1,
            prompt: 'do work',
            instructions,
            instructionsSha256: sha256Hex(instructions),
            timeoutMs: 10_000,
            onEvent: (ev) => {
              seen.push(ev.seq);
            },
          });
          assert.equal(res.status, 'ok');
          assert.equal(res.adapter, f.adapter);
          assert.equal(res.adapterVersion, desc.adapterVersion);
          assert.equal(res.eventCount, seen.length);
          for (let i = 1; i < seen.length; i++) {
            assert.ok(seen[i]! >= seen[i - 1]!, `expected non-decreasing seq, got ${seen.join(',')}`);
          }
        }),
    },
    {
      name: 'signal ends the run with aborted',
      run: () =>
        withFixture(async (f) => {
          const { sessionId } = await f.openSession('t1', 'k-abort', 1);
          const instructions = 'abort test';
          const controller = new AbortController();
          if (f.prepareSlowRun) {
            f.prepareSlowRun(2_000);
            const timer = setTimeout(() => controller.abort('TEST_ABORT'), 30);
            try {
              const res = await f.driver.run({
                tenantId: 't1',
                adapter: f.adapter,
                sessionId,
                claimEpoch: 1,
                prompt: 'slow work',
                instructions,
                instructionsSha256: sha256Hex(instructions),
                timeoutMs: 10_000,
                signal: controller.signal,
              });
              assert.equal(res.status, 'aborted');
            } finally {
              clearTimeout(timer);
            }
          } else {
            controller.abort('TEST_ABORT');
            const res = await f.driver.run({
              tenantId: 't1',
              adapter: f.adapter,
              sessionId,
              claimEpoch: 1,
              prompt: 'aborted work',
              instructions,
              instructionsSha256: sha256Hex(instructions),
              timeoutMs: 10_000,
              signal: controller.signal,
            });
            assert.equal(res.status, 'aborted');
          }
        }),
    },
    {
      name: 'a final-reply check that asks again gets the next turn of the same run, up to its limit',
      run: () =>
        withFixture(async (f) => {
          if (f.prepareReplies === undefined) return;
          const { sessionId } = await f.openSession('t1', 'k-follow-up', 1);
          const instructions = 'follow-up test';
          const run = (maxFollowUps: number) => {
            const checked: string[] = [];
            const sent: { n: number; prompt: string }[] = [];
            const seqs: number[] = [];
            const done = f.driver.run({
              tenantId: 't1',
              adapter: f.adapter,
              sessionId,
              claimEpoch: 1,
              prompt: 'answer',
              instructions,
              instructionsSha256: sha256Hex(instructions),
              timeoutMs: 10_000,
              onEvent: (ev) => {
                seqs.push(ev.seq);
              },
              finalReplyCheck: {
                maxFollowUps,
                check: (reply) => {
                  checked.push(reply);
                  return reply.includes('FINAL') ? { fine: true } : { fine: false, followUp: `ask again ${checked.length}` };
                },
                onFollowUp: (followUp) => {
                  sent.push({ ...followUp });
                },
              },
            });
            return done.then((res) => ({ res, checked, sent, seqs }));
          };

          f.prepareReplies(['', 'still thinking', 'FINAL answer']);
          const fits = await run(2);
          assert.equal(fits.res.status, 'ok');
          assert.equal(fits.res.output, 'FINAL answer');
          assert.equal(fits.res.followUps, 2);
          // The last turn's reply is not checked: no follow-up is left to send.
          assert.deepEqual(fits.checked, ['', 'still thinking']);
          assert.deepEqual(fits.sent, [
            { n: 1, prompt: 'ask again 1' },
            { n: 2, prompt: 'ask again 2' },
          ]);
          assert.equal(fits.res.eventCount, fits.seqs.length);
          for (let i = 1; i < fits.seqs.length; i++) {
            assert.ok(fits.seqs[i]! > fits.seqs[i - 1]!, `one stream across turns, got ${fits.seqs.join(',')}`);
          }

          // A reply that passes ends the run; with fewer follow-ups allowed, the last turn's reply
          // is the output whatever it is.
          f.prepareReplies(['FINAL at once']);
          const atOnce = await run(2);
          assert.deepEqual([atOnce.res.status, atOnce.res.output, atOnce.res.followUps, atOnce.sent.length], ['ok', 'FINAL at once', undefined, 0]);
          f.prepareReplies(['', 'still thinking']);
          const capped = await run(1);
          assert.equal(capped.res.status, 'ok');
          assert.equal(capped.res.output, 'still thinking');
          assert.equal(capped.res.followUps, 1);
          assert.deepEqual(capped.checked, ['']);
        }),
    },
    {
      name: 'a stale claimEpoch surfaces FENCE_STALE',
      run: () =>
        withFixture(async (f) => {
          await f.openSession('t1', 'k-fence', 1);
          const { sessionId } = await f.openSession('t1', 'k-fence', 2);
          const instructions = 'fence test';
          await assert.rejects(
            f.driver.run({
              tenantId: 't1',
              adapter: f.adapter,
              sessionId,
              claimEpoch: 1,
              prompt: 'stale epoch',
              instructions,
              instructionsSha256: sha256Hex(instructions),
              timeoutMs: 10_000,
            }),
            (err: unknown) => (err as { code?: unknown }).code === 'FENCE_STALE'
          );
        }),
    },
    {
      name: 'another tenant session is not found',
      run: () =>
        withFixture(async (f) => {
          const { sessionId } = await f.openSession('t1', 'k-tenant', 1);
          const instructions = 'tenant test';
          await assert.rejects(
            f.driver.run({
              tenantId: 't2',
              adapter: f.adapter,
              sessionId,
              claimEpoch: 1,
              prompt: 'cross-tenant probe',
              instructions,
              instructionsSha256: sha256Hex(instructions),
              timeoutMs: 10_000,
            }),
            (err: unknown) => (err as { code?: unknown }).code === 'SESSION_NOT_FOUND'
          );
        }),
    },
  ];
}
