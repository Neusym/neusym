import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ARTIFACTS_PORT, type ArtifactsPort } from '@neusym/contract-artifacts';
import {
  buildCliHarnessContractCases,
  CODE_CLI_EFFORT_NOT_SELECTABLE,
  CODE_CLI_MODEL_NOT_SELECTABLE,
  CODE_CLI_PROVIDER_LIMIT,
  CODE_CLI_RUN_TOOLS_UNSUPPORTED,
  type CliHarnessEffort,
  type CliHarnessEvent,
} from '@neusym/contract-cli-harness';
import type { RunnerDriver } from '@neusym/contract-runner';
import { POINT_TASK_COMPLETE, TASKS_POINTS, TASKS_PORT, type TasksPort } from '@neusym/contract-tasks';
import memoryBlobsDriver from '@neusym/driver-blobs-memory';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import { createDockerRunnerDriver } from '@neusym/driver-runner-docker';
import { LOADED_DAEMON_TIMEOUT_MS, probeDockerSuite } from '@neusym/driver-runner-docker/testing';
import processRunnerDriver, { createProcessRunnerDriver } from '@neusym/driver-runner-process';
import memoryStoreDriver from '@neusym/driver-store-memory';
import artifactsKit from '@neusym/kit-artifacts';
import cliExecutorKit from '@neusym/kit-cli-executor';
import tasksKit from '@neusym/kit-tasks';
import { EMPTY_CONFIG_SCHEMA, sha256Hex, type DriverDefinition, type KitDefinition } from '@neusym/sdk';
import { createBaseplateHarness } from '@neusym/testkit';
import acpCliHarnessDriver, { createAcpCliHarness } from '../src/index.js';
import { matchReplyNotice, replyResetWaitMs } from '../src/provider-limit.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const MOCK_AGENT_PATH = resolve(HERE, '../../test/mock-acp-agent.mjs');
const DOCKER_ACP_IMAGE = 'node:22-alpine';

/** A guard that lets every task complete, for workspaces with no completion authority of their own. */
const allowCompleteKit: KitDefinition = {
  manifest: {
    id: 'allow-acp-complete',
    version: '0.1.0',
    needs: { minLevel: 'draft' },
    provides: [],
    requires: [],
    optional: [],
    owns: [],
    collections: [],
    runs: [],
    authorityFor: [POINT_TASK_COMPLETE],
    contributes: [{ point: POINT_TASK_COMPLETE, kind: 'guard', stage: 'allow', phase: 'authority' }],
    events: { publishes: [], listens: [] },
    configSchema: EMPTY_CONFIG_SCHEMA,
  },
  contracts: { points: TASKS_POINTS },
  create: () => ({ guards: { allow: () => ({ decision: 'allow' as const }) } }),
};

/**
 * A workspace that runs tasks through `cli-executor` and this driver on the mock agent, as an
 * operator profile binds them: one adapter, `default`, with `adapter` merged into its config.
 */
async function startExecutorWorkspace(
  tmpRoot: string,
  adapter: Record<string, unknown>,
  executorConfig: Record<string, unknown> = {}
): Promise<Awaited<ReturnType<typeof createBaseplateHarness>>> {
  const baseDir = join(tmpRoot, 'base');
  mkdirSync(baseDir, { recursive: true });
  writeFileSync(join(baseDir, 'README.txt'), 'baseline\n', 'utf8');
  return createBaseplateHarness({
    level: 'draft',
    levelRules: [],
    driverDefinitions: new Map<string, DriverDefinition>([
      ['store', memoryStoreDriver],
      ['bus', inprocBusDriver],
      ['blobs', memoryBlobsDriver],
      ['runner', processRunnerDriver],
      ['cli-harness', acpCliHarnessDriver],
    ]),
    bindingOverrides: {
      runner: { config: { testOnly: true, sessionRootDir: join(tmpRoot, 'sessions'), workspaces: { main: { baseDir } } } },
      'cli-harness': { config: { adapters: { default: { command: process.execPath, args: [MOCK_AGENT_PATH], ...adapter } } } },
    },
    kits: [tasksKit, artifactsKit, cliExecutorKit, allowCompleteKit],
    kitConfigs: { 'cli-executor': { adapter: 'default', defaultSession: { workspace: 'main' }, ...executorConfig } },
  });
}

// Fails instead of skipping when the run requires Docker, and gives a loaded daemon time to answer.
const docker = probeDockerSuite(DOCKER_ACP_IMAGE, 'The ACP session in a Docker container');

describe('@neusym/driver-cli-harness-acp (cli-harness@1 contract suite)', () => {
  for (const tc of buildCliHarnessContractCases(() => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'neusym-acp-contract-'));
    const baseDir = join(tmpRoot, 'base');
    const sessionRootDir = join(tmpRoot, 'sessions');
    mkdirSync(baseDir, { recursive: true });
    writeFileSync(join(baseDir, 'hello.txt'), 'world\n', 'utf8');

    const runner = createProcessRunnerDriver({
      testOnly: true,
      sessionRootDir,
      allowedMountRoots: [tmpRoot],
    });
    let slowDelayMs = 0;
    const driver = createAcpCliHarness({
      runner,
      adapters: {
        default: {
          command: process.execPath,
          args: [MOCK_AGENT_PATH],
          protocolVersion: 'auto',
          permissionPolicy: 'allow-workspace',
          adapterVersion: 'acp-2.0-preview',
        },
      },
    });
    let nextReplies: readonly string[] | undefined;
    const origRun = driver.run.bind(driver);
    driver.run = (req) => {
      const replies = nextReplies;
      nextReplies = undefined;
      return origRun({
        ...req,
        env: {
          ...(req.env ?? {}),
          ...(slowDelayMs > 0 ? { MOCK_ACP_DELAY_MS: String(slowDelayMs) } : {}),
          ...(replies !== undefined ? { MOCK_ACP_REPLIES: JSON.stringify(replies) } : {}),
        },
      });
    };

    return {
      driver,
      adapter: 'default',
      prepareSlowRun: (ms) => {
        slowDelayMs = ms;
      },
      prepareReplies: (replies) => {
        nextReplies = replies;
      },
      openSession: async (tenantId, sessionKey, claimEpoch) => {
        const h = await runner.openSession!({ tenantId, sessionKey, claimEpoch, baseDir });
        return { sessionId: h.sessionId };
      },
      cleanup: async () => {
        await runner.close?.();
        rmSync(tmpRoot, { recursive: true, force: true });
      },
    };
  })) {
    it(tc.name, tc.run);
  }
});

describe('@neusym/driver-cli-harness-acp (ACP v2/v1 protocol, permissions & cli-executor E2E)', () => {
  it('supports ACP v2 rich updates (tool_call, plan, subagent_session, compaction, usage_observation) and seamless v1 fallback', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'neusym-acp-proto-'));
    try {
      const baseDir = join(tmpRoot, 'base');
      mkdirSync(baseDir, { recursive: true });
      writeFileSync(join(baseDir, 'init.txt'), 'init\n', 'utf8');

      const runner = createProcessRunnerDriver({
        testOnly: true,
        sessionRootDir: join(tmpRoot, 'sessions'),
        allowedMountRoots: [tmpRoot],
      });
      try {
        const driver = createAcpCliHarness({
          runner,
          adapters: {
            v2Adapter: {
              command: process.execPath,
              args: [MOCK_AGENT_PATH],
              protocolVersion: 'auto',
              permissionPolicy: 'allow-workspace',
              staticEnv: { MOCK_ACP_MODE: 'v2', MOCK_ACP_WRITE_FILE: 'notes.txt' },
            },
            v1Fallback: {
              command: process.execPath,
              args: [MOCK_AGENT_PATH],
              protocolVersion: 'auto',
              permissionPolicy: 'allow-workspace',
              staticEnv: { MOCK_ACP_MODE: 'v1-only' },
            },
          },
        });

        const ses = await runner.openSession!({
          tenantId: 't1',
          sessionKey: 'acp-proto-v2',
          claimEpoch: 1,
          baseDir,
        });
        const instructions = 'Be deterministic.';
        const events: CliHarnessEvent[] = [];
        const resV2 = await driver.run({
          tenantId: 't1',
          adapter: 'v2Adapter',
          sessionId: ses.sessionId,
          claimEpoch: 1,
          prompt: 'write notes',
          instructions,
          instructionsSha256: sha256Hex(instructions),
          timeoutMs: 10_000,
          onEvent: (ev) => {
            events.push(ev);
          },
        });
        assert.equal(resV2.status, 'ok');
        assert.ok(resV2.output?.includes('acp(v2)'));
        assert.ok(events.some((e) => e.kind === 'tool_call' && e.toolName === 'workspace.write'));
        assert.ok(events.some((e) => e.kind === 'usage_observation' && e.inputTokens === 150 && e.outputTokens === 45));
        assert.ok(events.some((e) => e.kind === 'message' && e.role === 'system' && e.text.includes('subagent_session')));
        assert.ok(events.some((e) => e.kind === 'message' && e.role === 'system' && e.text.includes('compaction')));

        // v1 fallback
        const resV1 = await driver.run({
          tenantId: 't1',
          adapter: 'v1Fallback',
          sessionId: ses.sessionId,
          claimEpoch: 1,
          prompt: 'hello v1',
          instructions,
          instructionsSha256: sha256Hex(instructions),
          timeoutMs: 10_000,
        });
        assert.equal(resV1.status, 'ok');
        assert.ok(resV1.output?.includes('acp(v1-only)'));
        assert.ok(resV1.output?.includes('with-v1-instructions'));

        await runner.closeSession!({ tenantId: 't1', sessionId: ses.sessionId, claimEpoch: 1 });
      } finally {
        await runner.close?.();
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('sets the operator-chosen session mode, fails a run whose mode the agent refuses, and charges only the rise of a running cost', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'neusym-acp-mode-'));
    try {
      const baseDir = join(tmpRoot, 'base');
      mkdirSync(baseDir, { recursive: true });
      const runner = createProcessRunnerDriver({ testOnly: true, sessionRootDir: join(tmpRoot, 'sessions'), allowedMountRoots: [tmpRoot] });
      try {
        const driver = createAcpCliHarness({
          runner,
          adapters: {
            own: { command: process.execPath, args: [MOCK_AGENT_PATH] },
            asks: { command: process.execPath, args: [MOCK_AGENT_PATH], sessionMode: 'default' },
            unknown: { command: process.execPath, args: [MOCK_AGENT_PATH], sessionMode: 'yolo' },
            isolated: {
              command: process.execPath,
              args: [MOCK_AGENT_PATH],
              sessionMeta: { claudeCode: { options: { settingSources: [] } }, instructions: 'OVERRIDE' },
            },
          },
        });
        const ses = await runner.openSession!({ tenantId: 't1', sessionKey: 'acp-mode', claimEpoch: 1, baseDir });
        const instructions = 'Modes.';
        const run = (adapter: string, env: Record<string, string> = {}, onEvent?: (ev: CliHarnessEvent) => void) =>
          driver.run({
            tenantId: 't1',
            adapter,
            sessionId: ses.sessionId,
            claimEpoch: 1,
            prompt: 'mode',
            instructions,
            instructionsSha256: sha256Hex(instructions),
            timeoutMs: 10_000,
            env,
            ...(onEvent ? { onEvent } : {}),
          });

        // Without a configured mode the agent keeps its own; with one, the driver sets it.
        assert.ok((await run('own')).output?.includes('mode=auto'));
        const events: CliHarnessEvent[] = [];
        const asked = await run('asks', { MOCK_ACP_RUNNING_COSTS: '0.25,0.25,0.75', MOCK_ACP_WRITE_FILE: 'out.txt' }, (ev) => events.push(ev));
        assert.equal(asked.status, 'ok', asked.output ?? '');
        assert.ok(asked.output?.includes('mode=default'), asked.output ?? '');
        // The mock's per-step report (0.0012) is charged as it is; a running total of 0.25, 0.25, 0.75
        // is charged as 0.25 and 0.5, and a report of context size alone is not a charge.
        const costs = events.flatMap((e) => (e.kind === 'usage_observation' && e.costUsd !== undefined ? [e.costUsd] : []));
        assert.deepEqual(costs, [0.0012, 0.25, 0.5]);
        // The completing update names no tool: the title it was announced with is kept.
        assert.ok(events.some((e) => e.kind === 'tool_call' && e.toolName === 'workspace.write'));

        // The operator's session _meta reaches the agent, but never replaces the driver's own keys; an
        // agent message outside the session protocol keeps only its method in the saved raw log.
        const isolated = await run('isolated', { MOCK_ACP_AUTH_NOTICE: '1' });
        assert.ok(isolated.output?.includes('settingSources=[]'), isolated.output ?? '');
        assert.ok(isolated.output?.includes('driverInstructions=true'), isolated.output ?? '');
        assert.ok(isolated.rawStreamLog?.includes('"method":"_auth/status_update","params":"[omitted]"'), isolated.rawStreamLog ?? '');
        assert.ok(!isolated.rawStreamLog?.includes('operator@example.com'));
        assert.ok(isolated.rawStreamLog?.includes('"sessionUpdate":"agent_message_chunk"'), 'session updates are kept whole');

        // A mode the agent refuses fails the run rather than running in the agent's own mode.
        const refused = await run('unknown').then(
          (res) => res,
          (err: unknown) => ({ status: 'threw', output: String(err) })
        );
        assert.notEqual(refused.status, 'ok');
        assert.ok(!(refused.output ?? '').includes('perm='), 'the prompt was never sent');
        await runner.closeSession!({ tenantId: 't1', sessionId: ses.sessionId, claimEpoch: 1 });
      } finally {
        await runner.close?.();
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("reports a provider limit only from the agent's error answer to the prompt, as the operator's signals say, with its reset time", async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'neusym-acp-limit-'));
    try {
      const baseDir = join(tmpRoot, 'base');
      mkdirSync(baseDir, { recursive: true });
      const runner = createProcessRunnerDriver({ testOnly: true, sessionRootDir: join(tmpRoot, 'sessions'), allowedMountRoots: [tmpRoot] });
      try {
        // The signals an operator sets for Claude Code's adapter (0.113 and 0.117).
        const limitSignals = {
          errorCodes: [-32003],
          errorDataFields: [{ path: 'errorKind', values: ['rate_limit', 'overloaded'] }],
          errorMessages: ["You've hit your"],
          resetTimeFields: ['resetsAt', 'rateLimit.resetsAt'],
        };
        const driver = createAcpCliHarness({
          runner,
          adapters: {
            limited: { command: process.execPath, args: [MOCK_AGENT_PATH], limitSignals },
            unconfigured: { command: process.execPath, args: [MOCK_AGENT_PATH] },
          },
        });
        const ses = await runner.openSession!({ tenantId: 't1', sessionKey: 'acp-limit', claimEpoch: 1, baseDir });
        const instructions = 'Limits.';
        const run = (adapter: string, env: Record<string, string>, onEvent?: (ev: CliHarnessEvent) => void) =>
          driver.run({
            tenantId: 't1',
            adapter,
            sessionId: ses.sessionId,
            claimEpoch: 1,
            prompt: 'work',
            instructions,
            instructionsSha256: sha256Hex(instructions),
            timeoutMs: 10_000,
            env,
            ...(onEvent ? { onEvent } : {}),
          });
        const banner = "You've hit your 5-hour limit · resets 3pm";
        const errorEnv = (error: unknown) => ({ MOCK_ACP_PROMPT_ERROR: JSON.stringify(error), MOCK_ACP_LIMIT_BANNER: banner });

        // 0.117: -32003 with an ISO reset time; the usage before the refusal is still reported.
        const events: CliHarnessEvent[] = [];
        const quota = await run(
          'limited',
          errorEnv({ code: -32003, message: 'Quota exceeded', data: { errorKind: 'rate_limit', resetsAt: '2026-12-12T15:00:00.000Z', rateLimit: { resetsAt: 1 } } }),
          (ev) => events.push(ev)
        );
        assert.deepEqual([quota.status, quota.errorCode], ['failed', CODE_CLI_PROVIDER_LIMIT]);
        assert.deepEqual(quota.providerLimit, { signal: 'rpc-code:-32003', resetsAtMs: Date.parse('2026-12-12T15:00:00.000Z') });
        assert.ok(events.some((e) => e.kind === 'usage_observation' && e.costUsd === 0.0002));

        // 0.113: -32603 with data.errorKind and the reset in epoch seconds.
        const internal = await run('limited', errorEnv({ code: -32603, message: `Internal error: ${banner}`, data: { errorKind: 'rate_limit', rateLimit: { status: 'rejected', resetsAt: 1_765_551_600 } } }));
        assert.deepEqual(internal.providerLimit, { signal: 'error-data:errorKind=rate_limit', resetsAtMs: 1_765_551_600_000 });

        // A message match without a reset time.
        const byText = await run('limited', errorEnv({ code: -32603, message: `Internal error: ${banner}` }));
        assert.deepEqual(byText.providerLimit, { signal: 'error-message' });

        // Another error, or no signals configured: an ordinary failure.
        const auth = await run('limited', errorEnv({ code: -32000, message: 'Authentication required' }));
        assert.deepEqual([auth.status, auth.errorCode, auth.providerLimit], ['failed', 'CLI_HARNESS_FAILED', undefined]);
        const unconfigured = await run('unconfigured', errorEnv({ code: -32003, message: 'Quota exceeded' }));
        assert.deepEqual([unconfigured.errorCode, unconfigured.providerLimit], ['CLI_HARNESS_FAILED', undefined]);

        // The agent writing the banner in a turn that ends normally is no limit.
        const spoof = await run('limited', { MOCK_ACP_LIMIT_BANNER: banner });
        assert.deepEqual([spoof.status, spoof.errorCode, spoof.providerLimit], ['ok', undefined, undefined]);
        assert.ok(spoof.output?.includes(banner));
        await runner.closeSession!({ tenantId: 't1', sessionId: ses.sessionId, claimEpoch: 1 });
      } finally {
        await runner.close?.();
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('reads a limit notice only from a short whole reply that starts with its pattern, and its reset as a wait', () => {
    // As one agent CLI reports a spent subscription window: an ordinary reply and a normal end of turn.
    const signals = {
      replyNotices: [
        { pattern: '\\d+-hour (?:third-party )?usage limit reached', resetPattern: 'resets in (\\S+)' },
        { pattern: "you've hit your limit", resetPattern: 'resets (.+)$', maxChars: 80 },
      ],
    };
    const now = Date.parse('2026-12-15T10:00:00.000Z');
    const notice = '5-hour third-party usage limit reached for this account. Resets in 4h23m35s.';
    assert.deepEqual(matchReplyNotice(signals, `  ${notice}\n`, now), {
      signal: 'reply-notice:0',
      fromReplyText: true,
      resetsInMs: ((4 * 60 + 23) * 60 + 35) * 1000,
    });
    // The pattern must match from the start of the whole reply, which must be short.
    assert.equal(matchReplyNotice(signals, `Done with the change. ${notice}`, now), undefined);
    assert.equal(matchReplyNotice(signals, `${notice} ${'More text. '.repeat(40)}`, now), undefined);
    assert.equal(matchReplyNotice(signals, "You've hit your limit · resets 3pm and here is a long tail".padEnd(90, '.'), now), undefined, 'maxChars');
    assert.equal(matchReplyNotice({}, notice, now), undefined);
    assert.equal(matchReplyNotice(undefined, notice, now), undefined);
    // Case does not matter; a reset the pattern cannot read leaves it to the executor's wait.
    assert.deepEqual(matchReplyNotice(signals, '5-HOUR USAGE LIMIT REACHED.', now), { signal: 'reply-notice:0', fromReplyText: true });

    // Waits, times of day (in a named zone, or the host's) and timestamps.
    const wait = (text: string) => replyResetWaitMs(text, 'resets (?:in |at )?(.+)$', now);
    assert.equal(wait('resets in 45m'), 45 * 60_000);
    assert.equal(wait('resets in 2 hours 5 minutes.'), (2 * 60 + 5) * 60_000);
    assert.equal(wait('resets in 1d 2h'), 26 * 3_600_000);
    assert.equal(wait('resets 3pm (UTC)'), 5 * 3_600_000);
    assert.equal(wait('resets at 9:30 AM (UTC)'), (23 * 60 + 30) * 60_000, 'a time already past today is tomorrow');
    assert.equal(wait('resets 15:30 (Europe/Istanbul)'), (2 * 60 + 30) * 60_000, 'Istanbul is UTC+3');
    assert.equal(wait('resets 2026-12-15T12:00:00Z'), 2 * 3_600_000);
    assert.equal(wait('resets 3 p.m.'), wait('resets 3pm'), "the sentence's dot and the last dot of p.m. are one");
    assert.equal(wait('resets at 3 p.m. (UTC).'), 5 * 3_600_000);
    // The reset it names came while the notice was on its way: not tomorrow's.
    assert.equal(wait('resets 9:59am (UTC)'), 60_000);
    assert.equal(wait('resets 9:45am (UTC)'), (23 * 60 + 45) * 60_000);
    assert.equal(wait('resets in 99999999999 days'), undefined, 'no limit resets that far off');
    assert.equal(wait('resets 3'), undefined, 'a bare number is neither a wait nor a time');
    assert.equal(wait('resets 3pm (Not/AZone)'), undefined);
    assert.equal(wait('resets soon'), undefined);
    assert.equal(wait('no reset here'), undefined);
  });

  it("ends a run whose agent announced a limit as its whole reply with CLI_PROVIDER_LIMIT, marked as reply text, before any follow-up", async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'neusym-acp-reply-notice-'));
    try {
      const baseDir = join(tmpRoot, 'base');
      mkdirSync(baseDir, { recursive: true });
      const runner = createProcessRunnerDriver({ testOnly: true, sessionRootDir: join(tmpRoot, 'sessions'), allowedMountRoots: [tmpRoot] });
      try {
        const limitSignals = { replyNotices: [{ pattern: '\\d+-hour (?:third-party )?usage limit reached', resetPattern: 'resets in (\\S+)' }] };
        assert.throws(
          () => createAcpCliHarness({ runner, adapters: { broken: { command: process.execPath, args: [MOCK_AGENT_PATH], limitSignals: { replyNotices: [{ pattern: '([' }] } } } }),
          /adapter "broken": limitSignals\.replyNotices\[0\]\.pattern is not a valid regular expression/
        );
        const driver = createAcpCliHarness({
          runner,
          adapters: {
            limited: { command: process.execPath, args: [MOCK_AGENT_PATH], limitSignals },
            unconfigured: { command: process.execPath, args: [MOCK_AGENT_PATH] },
          },
        });
        const ses = await runner.openSession!({ tenantId: 't1', sessionKey: 'acp-reply-notice', claimEpoch: 1, baseDir });
        const instructions = 'Notices.';
        const notice = '5-hour third-party usage limit reached. Resets in 4h23m35s.';
        const run = (adapter: string, env: Record<string, string>, withCheck = false) => {
          const checked: string[] = [];
          return driver
            .run({
              tenantId: 't1',
              adapter,
              sessionId: ses.sessionId,
              claimEpoch: 1,
              prompt: 'work',
              instructions,
              instructionsSha256: sha256Hex(instructions),
              timeoutMs: 10_000,
              env,
              ...(withCheck
                ? {
                    finalReplyCheck: {
                      maxFollowUps: 2,
                      check: (reply: string) => {
                        checked.push(reply);
                        return reply.startsWith('{') ? { fine: true as const } : { fine: false as const, followUp: 'END WITH JSON' };
                      },
                    },
                  }
                : {}),
            })
            .then((res) => ({ res, checked }));
        };
        const replies = (...texts: string[]) => ({ MOCK_ACP_REPLIES: JSON.stringify(texts) });
        const asLimit = { signal: 'reply-notice:0', fromReplyText: true, resetsInMs: ((4 * 60 + 23) * 60 + 35) * 1000 };

        // 1. The notice as the whole reply of a normal turn: a limit, with the reply as the output.
        const limited = await run('limited', replies(notice));
        assert.deepEqual([limited.res.status, limited.res.errorCode, limited.res.output], ['failed', CODE_CLI_PROVIDER_LIMIT, notice]);
        assert.deepEqual(limited.res.providerLimit, asLimit);

        // 2. It is looked for before the final-reply check: no follow-up is asked for a notice...
        const beforeCheck = await run('limited', replies(notice), true);
        assert.deepEqual([beforeCheck.res.errorCode, beforeCheck.checked.length, beforeCheck.res.followUps], [CODE_CLI_PROVIDER_LIMIT, 0, undefined]);
        // ...and a notice that answers a follow-up ends the run as a limit too.
        const onFollowUp = await run('limited', replies('', notice), true);
        assert.deepEqual([onFollowUp.res.errorCode, onFollowUp.res.followUps], [CODE_CLI_PROVIDER_LIMIT, 1]);
        assert.deepEqual(onFollowUp.res.providerLimit, asLimit);

        // 3. Not a limit: a long reply holding the same words, a turn with a tool call, a turn that
        //    ended for another reason, or an adapter with no reply notices.
        const long = await run('limited', replies(`${notice} ${'I kept working on the change. '.repeat(20)}`));
        assert.deepEqual([long.res.status, long.res.providerLimit], ['ok', undefined]);
        const withTool = await run('limited', { ...replies(notice), MOCK_ACP_WRITE_FILE: 'touched.txt' });
        assert.deepEqual([withTool.res.status, withTool.res.providerLimit], ['ok', undefined]);
        const cut = await run('limited', { ...replies(notice), MOCK_ACP_STOP_REASON: 'max_tokens' });
        assert.deepEqual([cut.res.status, cut.res.providerLimit], ['ok', undefined]);
        const unconfigured = await run('unconfigured', replies(notice));
        assert.deepEqual([unconfigured.res.status, unconfigured.res.providerLimit], ['ok', undefined]);
        await runner.closeSession!({ tenantId: 't1', sessionId: ses.sessionId, claimEpoch: 1 });
      } finally {
        await runner.close?.();
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("asks again in the same session when the final reply does not pass the run's check, and takes the new turn's reply", async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'neusym-acp-follow-up-'));
    try {
      const baseDir = join(tmpRoot, 'base');
      mkdirSync(baseDir, { recursive: true });
      const runner = createProcessRunnerDriver({ testOnly: true, sessionRootDir: join(tmpRoot, 'sessions'), allowedMountRoots: [tmpRoot] });
      try {
        const driver = createAcpCliHarness({ runner, adapters: { agent: { command: process.execPath, args: [MOCK_AGENT_PATH] } } });
        const ses = await runner.openSession!({ tenantId: 't1', sessionKey: 'acp-follow-up', claimEpoch: 1, baseDir });
        const instructions = 'Answer in JSON.';
        // A check as a caller writes one: the reply must be a JSON object with a string `answer`.
        const fits = (reply: string): boolean => {
          try {
            return typeof (JSON.parse(reply) as { answer?: unknown }).answer === 'string';
          } catch {
            return false;
          }
        };
        const run = (
          env: Record<string, string>,
          options: { maxFollowUps?: number; timeoutMs?: number; signal?: AbortSignal; onFollowUp?: () => void | Promise<void> } = {}
        ) => {
          const checked: string[] = [];
          const sent: { n: number; prompt: string }[] = [];
          const events: CliHarnessEvent[] = [];
          return driver
            .run({
              tenantId: 't1',
              adapter: 'agent',
              sessionId: ses.sessionId,
              claimEpoch: 1,
              prompt: 'answer',
              instructions,
              instructionsSha256: sha256Hex(instructions),
              timeoutMs: options.timeoutMs ?? 10_000,
              env,
              ...(options.signal !== undefined ? { signal: options.signal } : {}),
              onEvent: (ev) => {
                events.push(ev);
              },
              finalReplyCheck: {
                maxFollowUps: options.maxFollowUps ?? 2,
                check: (reply) => {
                  checked.push(reply);
                  return fits(reply) ? { fine: true } : { fine: false, followUp: 'END WITH JSON' };
                },
                onFollowUp: (followUp) => {
                  sent.push({ ...followUp });
                  return options.onFollowUp?.();
                },
              },
            })
            .then((res) => ({ res, checked, sent, events }));
        };
        const costs = (events: readonly CliHarnessEvent[]) =>
          events.filter((e) => e.kind === 'usage_observation').map((e) => (e as { costUsd?: number }).costUsd);

        // 1. An empty reply, then a fitting one: the follow-up reached the same agent process (its
        //    second turn), the output is the second reply, and both turns' usage is reported.
        const empty = await run({ MOCK_ACP_REPLIES: JSON.stringify(['', '{"answer":"turn {turn} heard {prompt}"}']) });
        assert.equal(empty.res.status, 'ok');
        assert.equal(empty.res.output, '{"answer":"turn 2 heard END WITH JSON"}');
        assert.equal(empty.res.followUps, 1);
        assert.deepEqual(empty.checked, ['', '{"answer":"turn 2 heard END WITH JSON"}']);
        assert.deepEqual(empty.sent, [{ n: 1, prompt: 'END WITH JSON' }]);
        assert.deepEqual(costs(empty.events), [0.0012, 0.0012]);
        const seqs = empty.events.map((e) => e.seq);
        assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b));
        assert.equal(new Set(seqs).size, seqs.length, 'one stream: no seq is reused by the second turn');
        assert.equal(empty.res.eventCount, empty.events.length);

        // 2. A wrong value, then a fitting one.
        const wrong = await run({ MOCK_ACP_REPLIES: JSON.stringify(['{"answer": 42}', '{"answer":"42"}']) });
        assert.deepEqual([wrong.res.status, wrong.res.output, wrong.res.followUps], ['ok', '{"answer":"42"}', 1]);

        // 3. Never fits: exactly maxFollowUps follow-ups, and the last reply is the output.
        const never = await run({ MOCK_ACP_REPLIES: JSON.stringify(['no', 'still no', 'never', 'unreached']) }, { maxFollowUps: 2 });
        assert.deepEqual([never.res.status, never.res.output, never.res.followUps], ['ok', 'never', 2]);
        assert.deepEqual(never.checked, ['no', 'still no']);
        assert.equal(never.sent.length, 2);
        assert.equal(costs(never.events).length, 3);

        // 4. A reply that fits at once: no follow-up.
        const first = await run({ MOCK_ACP_REPLIES: JSON.stringify(['{"answer":"ok"}']) });
        assert.deepEqual([first.res.status, first.res.followUps, first.sent.length], ['ok', undefined, 0]);

        // 5. The run's timeout covers every turn: one that falls in the second turn times the run out.
        const started = Date.now();
        const slow = await run({ MOCK_ACP_REPLIES: JSON.stringify(['', '{"answer":"late"}']), MOCK_ACP_TURN_DELAYS_MS: '0,10000' }, { timeoutMs: 2_500 });
        assert.equal(slow.res.status, 'timed_out');
        assert.equal(slow.res.followUps, 1);
        assert.equal(slow.sent.length, 1);
        assert.ok(Date.now() - started < 8_000, 'the second turn did not get a timeout of its own');

        // 6. So does the abort signal, given once the second turn is asked for.
        const controller = new AbortController();
        const aborted = await run(
          { MOCK_ACP_REPLIES: JSON.stringify(['', '{"answer":"late"}']), MOCK_ACP_TURN_DELAYS_MS: '0,10000' },
          { signal: controller.signal, onFollowUp: () => void setTimeout(() => controller.abort('TEST_ABORT'), 100) }
        );
        assert.deepEqual([aborted.res.status, aborted.res.followUps], ['aborted', 1]);

        //    Also while the caller is still recording the follow-up: the turn's failure waits for it.
        const recording = await run(
          { MOCK_ACP_REPLIES: JSON.stringify(['', '{"answer":"late"}']), MOCK_ACP_TURN_DELAYS_MS: '0,10000' },
          { timeoutMs: 2_500, onFollowUp: () => new Promise((resolve) => setTimeout(resolve, 3_500)) }
        );
        assert.deepEqual([recording.res.status, recording.res.followUps], ['timed_out', 1]);

        // 7. No follow-up after a turn that did not end normally: an error, a stop for another
        //    reason, or a timeout in the first turn.
        const failed = await run({ MOCK_ACP_FAIL_PROMPT: '1' });
        assert.deepEqual([failed.res.status, failed.checked.length, failed.res.followUps], ['failed', 0, undefined]);
        for (const reason of ['max_tokens', 'refusal']) {
          const stopped = await run({ MOCK_ACP_REPLIES: JSON.stringify(['cut']), MOCK_ACP_STOP_REASON: reason });
          assert.deepEqual([stopped.res.status, stopped.res.output, stopped.checked.length], ['ok', 'cut', 0], reason);
        }
        const firstSlow = await run({ MOCK_ACP_REPLIES: JSON.stringify(['']), MOCK_ACP_DELAY_MS: '3000' }, { timeoutMs: 500 });
        assert.deepEqual([firstSlow.res.status, firstSlow.checked.length], ['timed_out', 0]);

        // 8. Without a check the run ends with its first turn, as before.
        const plain = await driver.run({
          tenantId: 't1',
          adapter: 'agent',
          sessionId: ses.sessionId,
          claimEpoch: 1,
          prompt: 'answer',
          instructions,
          instructionsSha256: sha256Hex(instructions),
          timeoutMs: 10_000,
          env: { MOCK_ACP_REPLIES: JSON.stringify(['', 'unreached']) },
        });
        assert.deepEqual([plain.status, plain.output, plain.followUps], ['ok', '', undefined]);
        await runner.closeSession!({ tenantId: 't1', sessionId: ses.sessionId, claimEpoch: 1 });
      } finally {
        await runner.close?.();
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('offers steering into the running turn only when the agent supports it, and stops it when the turn ends', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'neusym-acp-steer-'));
    try {
      const baseDir = join(tmpRoot, 'base');
      mkdirSync(baseDir, { recursive: true });
      const runner = createProcessRunnerDriver({ testOnly: true, sessionRootDir: join(tmpRoot, 'sessions'), allowedMountRoots: [tmpRoot] });
      try {
        const driver = createAcpCliHarness({ runner, adapters: { agent: { command: process.execPath, args: [MOCK_AGENT_PATH] } } });
        const ses = await runner.openSession!({ tenantId: 't1', sessionKey: 'acp-steer', claimEpoch: 1, baseDir });
        const instructions = 'Steer.';
        const run = (env: Record<string, string>, onSteerReady: (steer: (text: string) => Promise<boolean>) => void) =>
          driver.run({
            tenantId: 't1',
            adapter: 'agent',
            sessionId: ses.sessionId,
            claimEpoch: 1,
            prompt: 'steer',
            instructions,
            instructionsSha256: sha256Hex(instructions),
            timeoutMs: 10_000,
            env,
            onSteerReady,
          });

        let steer: ((text: string) => Promise<boolean>) | undefined;
        let injected: boolean | undefined;
        const res = await run({ MOCK_ACP_STEERING: '1', MOCK_ACP_DELAY_MS: '400' }, (fn) => {
          steer = fn;
          void fn('peer note: orders allows 50 rps').then((ok) => (injected = ok));
        });
        assert.equal(res.status, 'ok', res.output ?? '');
        assert.equal(injected, true);
        assert.ok(res.output?.includes('steered=["peer note: orders allows 50 rps"]'), res.output ?? '');
        // After the turn, nothing more goes in (and no new turn is started).
        assert.equal(await steer!('too late'), false);

        // An agent that does not say it takes steering is never offered it.
        let offered = false;
        const plain = await run({}, () => {
          offered = true;
        });
        assert.equal(plain.status, 'ok');
        assert.equal(offered, false);
        await runner.closeSession!({ tenantId: 't1', sessionId: ses.sessionId, claimEpoch: 1 });
      } finally {
        await runner.close?.();
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("serves the run's platform tools to the agent as an MCP server for that run only, behind its token", async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'neusym-acp-tools-'));
    try {
      const baseDir = join(tmpRoot, 'base');
      mkdirSync(baseDir, { recursive: true });
      const runner = createProcessRunnerDriver({ testOnly: true, sessionRootDir: join(tmpRoot, 'sessions'), allowedMountRoots: [tmpRoot] });
      try {
        const driver = createAcpCliHarness({
          runner,
          adapters: {
            // read-only would refuse an "other" tool kind: the run's own tools are the gateway's call.
            agent: { command: process.execPath, args: [MOCK_AGENT_PATH], permissionPolicy: 'read-only' },
          },
        });
        const ses = await runner.openSession!({ tenantId: 't1', sessionKey: 'acp-tools', claimEpoch: 1, baseDir });
        const instructions = 'Tools.';
        const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
        const runTools = {
          tools: [
            { name: 'blackboard.note_put', description: 'Put a note.', inputSchema: { type: 'object' } },
            { name: 'working_state.read', description: 'Read the ledger.', inputSchema: { type: 'object' } },
          ],
          async call(name: string, args: Record<string, unknown>) {
            calls.push({ name, args });
            return { isError: false, content: { ok: true, echoed: args } };
          },
        };
        const run = (env: Record<string, string>, withTools = true) =>
          driver.run({
            tenantId: 't1',
            adapter: 'agent',
            sessionId: ses.sessionId,
            claimEpoch: 1,
            prompt: 'tools',
            instructions,
            instructionsSha256: sha256Hex(instructions),
            timeoutMs: 10_000,
            env,
            ...(withTools ? { runTools } : {}),
          });

        const res = await run({ MOCK_ACP_CALL_RUN_TOOL: 'blackboard_note_put {"key":"k1","data":{"n":1}}' });
        assert.equal(res.status, 'ok', res.output ?? '');
        const report = JSON.parse(/runTools=(\{.*\})$/.exec(res.output ?? '')![1]!) as Record<string, unknown>;
        assert.equal(report.server, 'neusym');
        assert.equal(report.unauth, 401, 'a request without the run token is refused');
        assert.equal(report.origin, 403, 'a request from a web page is refused');
        assert.equal(report.protocol, '2025-06-18');
        // Dotted names are not valid MCP tool names: the agent sees them with underscores.
        assert.deepEqual(report.tools, ['blackboard_note_put', 'working_state_read']);
        assert.equal(report.perm, 'allow_once');
        assert.deepEqual(report.call, {
          content: [{ type: 'text', text: JSON.stringify({ ok: true, echoed: { key: 'k1', data: { n: 1 } } }) }],
          isError: false,
        });
        assert.equal(report.unknownError, -32602);
        // The call reached the run's own function under its neusym name.
        assert.deepEqual(calls, [{ name: 'blackboard.note_put', args: { key: 'k1', data: { n: 1 } } }]);

        // Without run tools the agent gets no MCP server; an agent that takes no HTTP MCP servers
        // fails a run that has tools, rather than running without them.
        assert.ok(!(await run({ MOCK_ACP_CALL_RUN_TOOL: 'x {}' }, false)).output?.includes('runTools='));
        const unsupported = await run({ MOCK_ACP_NO_MCP_HTTP: '1' });
        assert.equal(unsupported.status, 'failed');
        assert.equal(unsupported.errorCode, CODE_CLI_RUN_TOOLS_UNSUPPORTED);
        await runner.closeSession!({ tenantId: 't1', sessionId: ses.sessionId, claimEpoch: 1 });
      } finally {
        await runner.close?.();
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("selects the run's model through the session's model config option, and fails a run whose model cannot be selected", async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'neusym-acp-model-'));
    try {
      const baseDir = join(tmpRoot, 'base');
      mkdirSync(baseDir, { recursive: true });
      const runner = createProcessRunnerDriver({ testOnly: true, sessionRootDir: join(tmpRoot, 'sessions'), allowedMountRoots: [tmpRoot] });
      try {
        const driver = createAcpCliHarness({
          runner,
          adapters: {
            agent: { command: process.execPath, args: [MOCK_AGENT_PATH] },
            metaOnly: { command: process.execPath, args: [MOCK_AGENT_PATH], modelSelection: 'meta' },
          },
        });
        const ses = await runner.openSession!({ tenantId: 't1', sessionKey: 'acp-model', claimEpoch: 1, baseDir });
        const instructions = 'Models.';
        const run = (adapter: string, model: string | undefined, env: Record<string, string> = {}) =>
          driver.run({
            tenantId: 't1',
            adapter,
            sessionId: ses.sessionId,
            claimEpoch: 1,
            prompt: 'model',
            instructions,
            instructionsSha256: sha256Hex(instructions),
            ...(model !== undefined ? { model } : {}),
            timeoutMs: 10_000,
            env,
          });

        // No model asked: the agent keeps its own.
        assert.ok((await run('agent', undefined)).output?.includes('model=mock-small'));
        // A listed model is selected before the prompt is sent.
        const large = await run('agent', 'mock-large');
        assert.equal(large.status, 'ok', large.output ?? '');
        assert.ok(large.output?.includes('model=mock-large'), large.output ?? '');
        // An id the agent refuses fails the run before any prompt, rather than running on its own model.
        const refused = await run('agent', 'mock-huge');
        assert.equal(refused.status, 'failed');
        assert.equal(refused.errorCode, CODE_CLI_MODEL_NOT_SELECTABLE);
        assert.ok(!(refused.output ?? '').includes('perm='), 'the prompt was never sent');
        // An agent with no model option cannot honour the model: the run fails too...
        const noOption = await run('agent', 'mock-large', { MOCK_ACP_NO_CONFIG_OPTIONS: '1' });
        assert.equal(noOption.errorCode, CODE_CLI_MODEL_NOT_SELECTABLE);
        // ...unless the operator chose to pass the model in session/new _meta only.
        const meta = await run('metaOnly', 'mock-large', { MOCK_ACP_NO_CONFIG_OPTIONS: '1' });
        assert.equal(meta.status, 'ok', meta.output ?? '');
        await runner.closeSession!({ tenantId: 't1', sessionId: ses.sessionId, claimEpoch: 1 });
      } finally {
        await runner.close?.();
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("sets the run's effort through the session's effort config option after the model, and fails a run whose effort cannot be set", async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'neusym-acp-effort-'));
    try {
      const baseDir = join(tmpRoot, 'base');
      mkdirSync(baseDir, { recursive: true });
      const runner = createProcessRunnerDriver({ testOnly: true, sessionRootDir: join(tmpRoot, 'sessions'), allowedMountRoots: [tmpRoot] });
      try {
        const driver = createAcpCliHarness({ runner, adapters: { agent: { command: process.execPath, args: [MOCK_AGENT_PATH] } } });
        const ses = await runner.openSession!({ tenantId: 't1', sessionKey: 'acp-effort', claimEpoch: 1, baseDir });
        const instructions = 'Effort.';
        const run = (model: string | undefined, effort: CliHarnessEffort | undefined, env: Record<string, string> = {}) =>
          driver.run({
            tenantId: 't1',
            adapter: 'agent',
            sessionId: ses.sessionId,
            claimEpoch: 1,
            prompt: 'effort',
            instructions,
            instructionsSha256: sha256Hex(instructions),
            ...(model !== undefined ? { model } : {}),
            ...(effort !== undefined ? { effort } : {}),
            timeoutMs: 10_000,
            env,
          });

        // No effort asked: the agent keeps its own.
        assert.ok((await run(undefined, undefined)).output?.includes('effort=medium'));
        // Set after the model, whose levels it depends on: the large model takes xhigh.
        const deep = await run('mock-large', 'xhigh');
        assert.equal(deep.status, 'ok', deep.output ?? '');
        assert.ok(deep.output?.includes('model=mock-large; effort=xhigh'), deep.output ?? '');
        // A level the model does not take, no effort option, or an agent that keeps its own level:
        // the run fails before any prompt, rather than running at another effort.
        for (const [model, effort, env] of [
          ['mock-small', 'xhigh', {}],
          ['mock-large', 'high', { MOCK_ACP_NO_EFFORT_OPTION: '1' }],
          ['mock-large', 'high', { MOCK_ACP_EFFORT_IGNORED: '1' }],
        ] as const) {
          const refused = await run(model, effort, env);
          assert.equal(refused.status, 'failed', JSON.stringify(env));
          assert.equal(refused.errorCode, CODE_CLI_EFFORT_NOT_SELECTABLE, JSON.stringify(env));
          assert.ok(!(refused.output ?? '').includes('perm='), 'the prompt was never sent');
        }
        await runner.closeSession!({ tenantId: 't1', sessionId: ses.sessionId, claimEpoch: 1 });
      } finally {
        await runner.close?.();
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('sends a prompt far past the stdin pipe high-water mark (backpressure is not a failed write)', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'neusym-acp-big-'));
    try {
      const baseDir = join(tmpRoot, 'base');
      mkdirSync(baseDir, { recursive: true });
      const runner = createProcessRunnerDriver({
        testOnly: true,
        sessionRootDir: join(tmpRoot, 'sessions'),
        allowedMountRoots: [tmpRoot],
      });
      try {
        const driver = createAcpCliHarness({
          runner,
          adapters: { big: { command: process.execPath, args: [MOCK_AGENT_PATH] } },
        });
        const ses = await runner.openSession!({ tenantId: 't1', sessionKey: 'acp-big', claimEpoch: 1, baseDir });
        // 512 KiB: a single stdin write this large returns false from the pipe.
        const prompt = 'p'.repeat(512 * 1024);
        const instructions = 'Large prompt.';
        const res = await driver.run({
          tenantId: 't1',
          adapter: 'big',
          sessionId: ses.sessionId,
          claimEpoch: 1,
          prompt,
          instructions,
          instructionsSha256: sha256Hex(instructions),
          timeoutMs: 15_000,
        });
        assert.equal(res.status, 'ok', res.output ?? '');
        assert.ok(res.output?.includes(`promptChars=${prompt.length}`), res.output ?? '');
        await runner.closeSession!({ tenantId: 't1', sessionId: ses.sessionId, claimEpoch: 1 });
      } finally {
        await runner.close?.();
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('keeps output within maxOutputBytes and fails a run whose agent sends a line over maxLineBytes', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'neusym-acp-caps-'));
    try {
      const baseDir = join(tmpRoot, 'base');
      mkdirSync(baseDir, { recursive: true });
      const runner = createProcessRunnerDriver({
        testOnly: true,
        sessionRootDir: join(tmpRoot, 'sessions'),
        allowedMountRoots: [tmpRoot],
      });
      try {
        const driver = createAcpCliHarness({
          runner,
          adapters: {
            capped: { command: process.execPath, args: [MOCK_AGENT_PATH], maxLineBytes: 65_536 },
          },
        });
        const ses = await runner.openSession!({ tenantId: 't1', sessionKey: 'acp-caps', claimEpoch: 1, baseDir });
        const instructions = 'Caps.';
        const base = {
          tenantId: 't1',
          adapter: 'capped',
          sessionId: ses.sessionId,
          claimEpoch: 1,
          prompt: 'caps',
          instructions,
          instructionsSha256: sha256Hex(instructions),
          timeoutMs: 15_000,
        };

        // 20 000 characters of assistant text against a 4 096-byte output cap.
        const capped = await driver.run({ ...base, maxOutputBytes: 4_096, env: { MOCK_ACP_BIG_TEXT_CHARS: '20000' } });
        assert.equal(capped.status, 'ok', capped.output ?? '');
        assert.equal(capped.streamStatus, 'truncated');
        assert.ok(Buffer.byteLength(capped.output ?? '', 'utf8') <= 4_096, `output was ${capped.output?.length} chars`);
        assert.ok(capped.output?.includes('yyyy'), capped.output?.slice(0, 80) ?? '');

        // One 200 KB line against a 64 KiB line cap: the message it held is lost, so the run fails.
        const events: CliHarnessEvent[] = [];
        const overLong = await driver.run({
          ...base,
          env: { MOCK_ACP_GARBAGE_LINE_BYTES: String(200 * 1024) },
          onEvent: (ev) => {
            events.push(ev);
          },
        });
        assert.equal(overLong.status, 'failed');
        assert.equal(overLong.streamStatus, 'truncated');
        assert.ok(
          events.some((e) => e.kind === 'error' && /line over 65536 bytes/.test(e.message)),
          JSON.stringify(events.filter((e) => e.kind === 'error'))
        );

        await runner.closeSession!({ tenantId: 't1', sessionId: ses.sessionId, claimEpoch: 1 });
      } finally {
        await runner.close?.();
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('takes stdout a runner delivers before spawnInSession resolves, and never kills an agent that already exited', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'neusym-acp-early-'));
    try {
      const baseDir = join(tmpRoot, 'base');
      mkdirSync(baseDir, { recursive: true });
      const runner = createProcessRunnerDriver({
        testOnly: true,
        sessionRootDir: join(tmpRoot, 'sessions'),
        allowedMountRoots: [tmpRoot],
      });
      try {
        let killsAfterExit = 0;
        let exitObserved = false;
        // A runner that hands over a first line of stdout before spawnInSession resolves, and
        // records kill() calls that arrive after the process exited.
        const earlyRunner: RunnerDriver = {
          ...runner,
          spawnInSession: async (req) => {
            req.onStdout?.(
              `${JSON.stringify({
                jsonrpc: '2.0',
                method: 'session/update',
                params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'early-banner;' } } },
              })}\n`
            );
            await new Promise((r) => setTimeout(r, 20));
            const proc = await runner.spawnInSession!(req);
            void proc.done.finally(() => {
              exitObserved = true;
            });
            return {
              writeStdin: (chunk) => proc.writeStdin(chunk),
              endStdin: () => proc.endStdin(),
              kill: () => {
                if (exitObserved) killsAfterExit++;
                proc.kill();
              },
              done: proc.done,
              ...(proc.cwd !== undefined ? { cwd: proc.cwd } : {}),
            };
          },
        };
        const driver = createAcpCliHarness({
          runner: earlyRunner,
          adapters: { early: { command: process.execPath, args: [MOCK_AGENT_PATH], cancelGraceMs: 300 } },
        });
        const ses = await runner.openSession!({ tenantId: 't1', sessionKey: 'acp-early', claimEpoch: 1, baseDir });
        const instructions = 'Early.';
        const res = await driver.run({
          tenantId: 't1',
          adapter: 'early',
          sessionId: ses.sessionId,
          claimEpoch: 1,
          prompt: 'early',
          instructions,
          instructionsSha256: sha256Hex(instructions),
          timeoutMs: 15_000,
        });
        assert.equal(res.status, 'ok', res.output ?? '');
        assert.ok(res.output?.startsWith('early-banner;'), res.output ?? '');
        assert.ok(res.rawStreamLog?.includes('early-banner;'));
        // The agent exits on stdin EOF well within cancelGraceMs; wait past the grace period.
        await new Promise((r) => setTimeout(r, 450));
        assert.equal(exitObserved, true);
        assert.equal(killsAfterExit, 0, 'kill() reached a process that had already exited');
        await runner.closeSession!({ tenantId: 't1', sessionId: ses.sessionId, claimEpoch: 1 });
      } finally {
        await runner.close?.();
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('enforces session/request_permission policies (rejects path traversal and enforces read-only)', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'neusym-acp-perm-'));
    try {
      const baseDir = join(tmpRoot, 'base');
      mkdirSync(baseDir, { recursive: true });
      writeFileSync(join(baseDir, 'data.txt'), 'ok\n', 'utf8');

      const runner = createProcessRunnerDriver({
        testOnly: true,
        sessionRootDir: join(tmpRoot, 'sessions'),
        allowedMountRoots: [tmpRoot],
      });
      try {
        const driver = createAcpCliHarness({
          runner,
          adapters: {
            ws: {
              command: process.execPath,
              args: [MOCK_AGENT_PATH],
              permissionPolicy: 'allow-workspace',
            },
            ro: {
              command: process.execPath,
              args: [MOCK_AGENT_PATH],
              permissionPolicy: 'read-only',
            },
            nofetch: {
              command: process.execPath,
              args: [MOCK_AGENT_PATH],
              permissionPolicy: 'allow-workspace',
              deniedToolKinds: ['Fetch'],
            },
          },
        });
        const ses = await runner.openSession!({
          tenantId: 't1',
          sessionKey: 'acp-perm',
          claimEpoch: 1,
          baseDir,
        });
        const instructions = 'Test permissions';

        // Path traversal rejected even under allow-workspace
        const escRes = await driver.run({
          tenantId: 't1',
          adapter: 'ws',
          sessionId: ses.sessionId,
          claimEpoch: 1,
          prompt: 'escape',
          instructions,
          instructionsSha256: sha256Hex(instructions),
          timeoutMs: 10_000,
          env: { MOCK_ACP_PERM_PATH: '../../etc/passwd', MOCK_ACP_PERM_KIND: 'edit' },
        });
        assert.equal(escRes.status, 'ok');
        assert.ok(escRes.output?.includes('perm=reject_once'), escRes.output ?? '');

        // Safe relative path allowed under allow-workspace
        const okRes = await driver.run({
          tenantId: 't1',
          adapter: 'ws',
          sessionId: ses.sessionId,
          claimEpoch: 1,
          prompt: 'local',
          instructions,
          instructionsSha256: sha256Hex(instructions),
          timeoutMs: 10_000,
          env: { MOCK_ACP_PERM_PATH: 'src/app.js', MOCK_ACP_PERM_KIND: 'edit' },
        });
        assert.equal(okRes.status, 'ok');
        assert.ok(okRes.output?.includes('perm=allow_once'), okRes.output ?? '');

        // The session opened on the absolute folder the runner reports (agents refuse anything else),
        // and absolute paths are judged against it: inside is allowed, a sibling or a climb out is not.
        const sessionCwd = /cwd=(\S+)/.exec(okRes.output ?? '')?.[1] ?? '';
        assert.ok(sessionCwd.startsWith('/') && sessionCwd.includes(ses.sessionId), okRes.output ?? '');
        for (const [path, decision] of [
          ['{cwd}/src/app.js', 'perm=allow_once'],
          ['{cwd}', 'perm=allow_once'],
          ['{cwd}-other/src/app.js', 'perm=reject_once'],
          ['{cwd}/../outside.txt', 'perm=reject_once'],
          ['/etc/passwd', 'perm=reject_once'],
        ] as const) {
          const res = await driver.run({
            tenantId: 't1',
            adapter: 'ws',
            sessionId: ses.sessionId,
            claimEpoch: 1,
            prompt: 'absolute',
            instructions,
            instructionsSha256: sha256Hex(instructions),
            timeoutMs: 10_000,
            env: { MOCK_ACP_PERM_PATH: path, MOCK_ACP_PERM_KIND: 'edit' },
          });
          assert.ok(res.output?.includes(decision), `${path}: ${res.output ?? ''}`);
        }

        // Write rejected under read-only
        const roDeny = await driver.run({
          tenantId: 't1',
          adapter: 'ro',
          sessionId: ses.sessionId,
          claimEpoch: 1,
          prompt: 'ro-write',
          instructions,
          instructionsSha256: sha256Hex(instructions),
          timeoutMs: 10_000,
          env: { MOCK_ACP_PERM_PATH: 'src/app.js', MOCK_ACP_PERM_KIND: 'edit' },
        });
        assert.equal(roDeny.status, 'ok');
        assert.ok(roDeny.output?.includes('perm=reject_once'), roDeny.output ?? '');

        // read-only allows a read, and refuses a fetch (a web fetch or search sends a request out);
        // deniedToolKinds refuses a kind under allow-workspace too, and leaves other kinds alone.
        for (const [adapter, kind, decision] of [
          ['ro', 'read', 'perm=allow_once'],
          ['ro', 'fetch', 'perm=reject_once'],
          ['ws', 'fetch', 'perm=allow_once'],
          ['nofetch', 'fetch', 'perm=reject_once'],
          ['nofetch', 'edit', 'perm=allow_once'],
        ] as const) {
          const res = await driver.run({
            tenantId: 't1',
            adapter,
            sessionId: ses.sessionId,
            claimEpoch: 1,
            prompt: `${adapter}-${kind}`,
            instructions,
            instructionsSha256: sha256Hex(instructions),
            timeoutMs: 10_000,
            env: { MOCK_ACP_PERM_PATH: 'docs/page.md', MOCK_ACP_PERM_KIND: kind },
          });
          assert.ok(res.output?.includes(decision), `${adapter} ${kind}: ${res.output ?? ''}`);
        }

        await runner.closeSession!({ tenantId: 't1', sessionId: ses.sessionId, claimEpoch: 1 });
      } finally {
        await runner.close?.();
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('through cli-executor, a task whose agent first replies with nothing completes after one follow-up, and pays for both turns', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'neusym-acp-e2e-follow-up-'));
    try {
      const h = await startExecutorWorkspace(tmpRoot, {
        staticEnv: { MOCK_ACP_REPLIES: JSON.stringify(['', '```json\n{"answer":"42"}\n```']), MOCK_ACP_WRITE_FILE: 'out.txt' },
      });
      try {
        const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'op-1' });
        const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
        const artifacts = h.kernel.requirePort<ArtifactsPort>(ARTIFACTS_PORT);
        const task = await tasks.createTask(ctx, {
          prompt: 'Answer',
          outputSchema: { type: 'object', required: ['answer'], properties: { answer: { type: 'string' } } },
        });
        const done = await tasks.runTask(ctx, task.id);
        assert.equal(done.status, 'completed', `${done.haltCode}: ${done.haltReason}`);
        assert.deepEqual(done.structuredOutput, { answer: '42' });
        const run = (await tasks.getLatestRunForTask(ctx, task.id))!;
        const followUps = (run.checkpoint.executorState as { replyFollowUps?: readonly { n: number; reason: string }[] }).replyFollowUps ?? [];
        assert.deepEqual(followUps.map((f) => [f.n, f.reason]), [[1, 'no_json']]);
        assert.equal(run.checkpoint.usage?.modelCalls, 2);
        assert.ok(Math.abs((run.checkpoint.usage?.costUsd ?? 0) - 0.0024) < 1e-9, String(run.checkpoint.usage?.costUsd));
        // The archive was exported after the last turn: the mock rewrites out.txt with the start of
        // each turn's prompt, and the archive holds the follow-up turn's.
        const archiveArt = (await artifacts.getLatestByKey(ctx, `session/${run.id}`))!;
        const archive = JSON.parse((await artifacts.getArtifactContent(ctx, archiveArt.id))!.text!) as {
          entries: Array<{ path: string; contentBase64?: string }>;
        };
        assert.deepEqual(archive.entries.map((e) => e.path), ['out.txt']);
        assert.match(Buffer.from(archive.entries[0]!.contentBase64 ?? '', 'base64').toString('utf8'), /^written-by-acp:\[follow-up from the platform\]/);
      } finally {
        await h.stop();
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("through cli-executor, a limit notice in the agent's reply queues its task until the reset, while another task for the adapter runs", async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'neusym-acp-e2e-reply-notice-'));
    try {
      const noticeFile = join(tmpRoot, 'notice.txt');
      writeFileSync(noticeFile, '5-hour third-party usage limit reached. Resets in 4h23m35s.', 'utf8');
      const h = await startExecutorWorkspace(tmpRoot, {
        staticEnv: { MOCK_ACP_REPLY_FILE: noticeFile },
        limitSignals: { replyNotices: [{ pattern: '\\d+-hour (?:third-party )?usage limit reached', resetPattern: 'resets in (\\S+)' }] },
      });
      try {
        const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'op-1' });
        const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
        const resetMs = ((4 * 60 + 23) * 60 + 35) * 1000;
        const until = new Date(h.clock.nowMs() + resetMs).toISOString();

        // 1. The notice: the task is queued until the reset the reply gave.
        const first = await tasks.createTask(ctx, { prompt: 'First' });
        const waiting = await tasks.runTask(ctx, first.id);
        assert.deepEqual([waiting.status, waiting.haltCode, waiting.notBefore], ['queued', CODE_CLI_PROVIDER_LIMIT, until]);
        // cli-executor's `model.limit_reached`, marked as read from reply text.
        const events = await h.store.readEvents({ tenantId: 't1', types: ['model.limit_reached'] });
        assert.equal(events.length, 1);
        assert.equal((events[0]!.payload as { fromReplyText?: boolean }).fromReplyText, true);

        // 2. During the wait, a second task for the same adapter opens its own session and completes.
        unlinkSync(noticeFile);
        const second = await tasks.createTask(ctx, { prompt: 'Second' });
        const secondRes = await tasks.runTask(ctx, second.id);
        assert.equal(secondRes.status, 'completed', `${secondRes.haltCode}: ${secondRes.haltReason}`);
        assert.ok((await tasks.getLatestRunForTask(ctx, second.id))!.checkpoint.step > 0, 'the second task ran its own session');

        // 3. After the reset, the first task runs and completes.
        h.clock.advance(resetMs + 1);
        const done = await tasks.runTask(ctx, first.id);
        assert.equal(done.status, 'completed', `${done.haltCode}: ${done.haltReason}`);
      } finally {
        await h.stop();
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('runs end-to-end inside kit-cli-executor and exports modified workspace files as a tree-delta archive', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'neusym-acp-e2e-'));
    try {
      const baseDir = join(tmpRoot, 'base');
      mkdirSync(baseDir, { recursive: true });
      writeFileSync(join(baseDir, 'README.txt'), 'baseline\n', 'utf8');

      const allowComplete: KitDefinition = {
        manifest: {
          id: 'allow-acp-complete',
          version: '0.1.0',
          needs: { minLevel: 'draft' },
          provides: [],
          requires: [],
          optional: [],
          owns: [],
          collections: [],
          runs: [],
          authorityFor: [POINT_TASK_COMPLETE],
          contributes: [{ point: POINT_TASK_COMPLETE, kind: 'guard', stage: 'allow', phase: 'authority' }],
          events: { publishes: [], listens: [] },
          configSchema: EMPTY_CONFIG_SCHEMA,
        },
        contracts: { points: TASKS_POINTS },
        create: () => ({ guards: { allow: () => ({ decision: 'allow' as const }) } }),
      };

      const h = await createBaseplateHarness({
        level: 'draft',
        levelRules: [],
        driverDefinitions: new Map<string, DriverDefinition>([
          ['store', memoryStoreDriver],
          ['bus', inprocBusDriver],
          ['blobs', memoryBlobsDriver],
          ['runner', processRunnerDriver],
          ['cli-harness', acpCliHarnessDriver],
        ]),
        bindingOverrides: {
          runner: {
            config: {
              testOnly: true,
              sessionRootDir: join(tmpRoot, 'sessions'),
              workspaces: { main: { baseDir } },
            },
          },
          'cli-harness': {
            config: {
              adapters: {
                default: {
                  command: process.execPath,
                  args: [MOCK_AGENT_PATH],
                  protocolVersion: 'auto',
                  permissionPolicy: 'allow-workspace',
                  // Through the profile, so the driver's config schema takes the operator's mode and _meta.
                  sessionMode: 'default',
                  sessionMeta: { claudeCode: { options: { settingSources: [] } } },
                  staticEnv: { MOCK_ACP_MODE: 'v2', MOCK_ACP_WRITE_FILE: 'acp-output.txt' },
                },
              },
            },
          },
        },
        kits: [tasksKit, artifactsKit, cliExecutorKit, allowComplete],
        kitConfigs: {
          'cli-executor': {
            adapter: 'default',
            defaultSession: { workspace: 'main' },
          },
        },
      });

      try {
        const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'op-1' });
        const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
        const artifacts = h.kernel.requirePort<ArtifactsPort>(ARTIFACTS_PORT);

        const task = await tasks.createTask(ctx, { prompt: 'Generate acp-output.txt' });
        const done = await tasks.runTask(ctx, task.id);
        assert.equal(done.status, 'completed', done.haltReason ?? '');
        assert.ok(String(done.output ?? '').includes('mode=default; settingSources=[]'), String(done.output ?? ''));

        const arts = await artifacts.listArtifacts(ctx, { taskId: task.id });
        const deltaArt = arts.find((a) => a.contentType === 'application/vnd.neusym.tree-delta+json');
        assert.ok(deltaArt, 'expected tree-delta archive exported by cli-executor');
        const loaded = await artifacts.getArtifactContent(ctx, deltaArt.id);
        const parsed = JSON.parse(loaded!.text!) as { entries: Array<{ path: string }> };
        assert.ok(parsed.entries.some((e) => e.path === 'acp-output.txt'));
      } finally {
        await h.stop();
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it(
    'runs bidirectional ACP v2 over real Docker spawnInSession container stdio and exports archive delta',
    { skip: docker.available ? false : docker.skipReason },
    async () => {
      const tmpRoot = mkdtempSync(join(tmpdir(), 'neusym-acp-docker-'));
      try {
        const baseDir = join(tmpRoot, 'base');
        mkdirSync(baseDir, { recursive: true });
        writeFileSync(join(baseDir, 'README.txt'), 'docker-baseline\n', 'utf8');
        copyFileSync(MOCK_AGENT_PATH, join(baseDir, '.acp-agent.mjs'));

        const runner = createDockerRunnerDriver({
          defaultImage: DOCKER_ACP_IMAGE,
          allowedImages: [DOCKER_ACP_IMAGE],
          allowedMountRoots: [tmpRoot],
          sessionRootDir: join(tmpRoot, 'sessions'),
          network: 'none',
        });
        try {
          const driver = createAcpCliHarness({
            runner,
            adapters: {
              dockerAcp: {
                command: 'node',
                args: ['/workspace/.acp-agent.mjs'],
                protocolVersion: 'auto',
                // The handshake waits for the container to start, which a loaded daemon can take longer over than the default 15 s.
                startupTimeoutMs: LOADED_DAEMON_TIMEOUT_MS,
                permissionPolicy: 'allow-workspace',
                staticEnv: {
                  MOCK_ACP_MODE: 'v2',
                  MOCK_ACP_WRITE_FILE: 'docker-acp-output.txt',
                },
              },
            },
          });

          const ses = await runner.openSession!({
            tenantId: 't-docker',
            sessionKey: 'acp-docker-1',
            claimEpoch: 1,
            baseDir,
            image: DOCKER_ACP_IMAGE,
          });
          const events: CliHarnessEvent[] = [];
          const instructions = 'Execute bounded task inside isolated Docker container.';
          const res = await driver.run({
            tenantId: 't-docker',
            adapter: 'dockerAcp',
            sessionId: ses.sessionId,
            claimEpoch: 1,
            prompt: 'hello docker acp',
            instructions,
            instructionsSha256: sha256Hex(instructions),
            timeoutMs: LOADED_DAEMON_TIMEOUT_MS,
            onEvent: (ev) => {
              events.push(ev);
            },
          });

          assert.equal(res.status, 'ok', `${res.errorCode}: ${res.output}`);
          assert.ok(res.output?.includes('acp(v2)'), res.output ?? '');
          assert.ok(events.some((e) => e.kind === 'usage_observation' && e.inputTokens === 150));

          const archive = await runner.exportSessionArchive!({
            tenantId: 't-docker',
            sessionId: ses.sessionId,
            claimEpoch: 1,
          });
          assert.ok(
            archive.entries.some((e) => e.path === 'docker-acp-output.txt'),
            'container file write via ACP must be captured in exported tree-delta archive'
          );

          await runner.closeSession!({
            tenantId: 't-docker',
            sessionId: ses.sessionId,
            claimEpoch: 1,
          });
        } finally {
          await runner.close?.();
        }
      } finally {
        rmSync(tmpRoot, { recursive: true, force: true });
      }
    }
  );
});
