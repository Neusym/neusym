import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { buildCliHarnessContractCases } from '@neusym/contract-cli-harness';
import { createProcessRunnerDriver } from '@neusym/driver-runner-process';
import { createScriptedCliHarness } from '../src/index.js';

describe('@neusym/driver-cli-harness-scripted (contract suite)', () => {
  for (const tc of buildCliHarnessContractCases(async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'neusym-cli-harness-test-'));
    const baseDir = path.join(tmpDir, 'base');
    const sessionRootDir = path.join(tmpDir, 'sessions');
    fs.mkdirSync(baseDir, { recursive: true });
    fs.writeFileSync(path.join(baseDir, 'hello.txt'), 'world\n');

    const runner = createProcessRunnerDriver({
      testOnly: true,
      sessionRootDir,
      workspaces: { repo: { baseDir } },
    });
    const driver = createScriptedCliHarness({
      runner,
      adapters: ['default', 'alt'],
      adapterVersion: 'scripted-1.0',
      defaultRun: {
        events: [
          { kind: 'message', seq: 2, role: 'assistant', text: 'second' },
          { kind: 'tool_call', seq: 1, toolName: 'sh', exitCode: 0, summary: 'first' },
        ],
        result: { status: 'ok', output: 'done', exitCode: 0 },
      },
    });
    return {
      driver,
      adapter: 'default',
      async openSession(tenantId, sessionKey, claimEpoch) {
        const handle = await runner.openSession!({
          tenantId,
          sessionKey,
          claimEpoch,
          workspace: 'repo',
        });
        return { sessionId: handle.sessionId };
      },
      prepareSlowRun(delayMs) {
        driver.enqueue({
          delayMs,
          result: { status: 'ok', output: 'late', exitCode: 0 },
        });
      },
      prepareReplies(replies) {
        driver.enqueue(...replies.map((output, i) => ({
          events: [{ kind: 'usage_observation' as const, seq: 1, inputTokens: 10 + i, outputTokens: 1 }],
          result: { status: 'ok' as const, output, exitCode: 0 },
        })));
      },
      async cleanup() {
        await runner.close?.();
        fs.rmSync(tmpDir, { recursive: true, force: true });
      },
    };
  })) {
    it(`contract: ${tc.name}`, () => tc.run());
  }

  it('executes commands inside runner sessions and records call history', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'neusym-cli-cmd-test-'));
    const baseDir = path.join(tmpDir, 'base');
    const sessionRootDir = path.join(tmpDir, 'sessions');
    fs.mkdirSync(baseDir, { recursive: true });
    fs.writeFileSync(path.join(baseDir, 'a.txt'), 'initial');

    const runner = createProcessRunnerDriver({
      testOnly: true,
      sessionRootDir,
      workspaces: { repo: { baseDir } },
    });
    try {
      const session = await runner.openSession!({
        tenantId: 't1',
        sessionKey: 'cmd-run',
        claimEpoch: 1,
        workspace: 'repo',
      });
      const driver = createScriptedCliHarness({
        runner,
        runs: [
          {
            commands: [{ command: 'sh', args: ['-c', 'echo updated > b.txt'] }],
            result: { status: 'ok', output: 'wrote b.txt', exitCode: 0 },
          },
        ],
      });
      const { sha256Hex } = await import('@neusym/sdk');
      const instructions = 'create b.txt';
      const res = await driver.run({
        tenantId: 't1',
        adapter: 'default',
        sessionId: session.sessionId,
        claimEpoch: 1,
        prompt: 'write b.txt',
        instructions,
        instructionsSha256: sha256Hex(instructions),
        timeoutMs: 10_000,
      });
      assert.equal(res.status, 'ok');
      assert.equal(res.output, 'wrote b.txt');
      assert.equal(driver.getCalls().length, 1);

      const archive = await runner.exportSessionArchive!({
        tenantId: 't1',
        sessionId: session.sessionId,
        claimEpoch: 1,
      });
      assert.ok(archive.entries.some((e) => e.path === 'b.txt' && e.kind === 'file'));
    } finally {
      await runner.close?.();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('reports timed_out when the timeout stops the last command and nothing follows it', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'neusym-cli-timeout-test-'));
    const baseDir = path.join(tmpDir, 'base');
    fs.mkdirSync(baseDir, { recursive: true });
    const runner = createProcessRunnerDriver({
      testOnly: true,
      sessionRootDir: path.join(tmpDir, 'sessions'),
      workspaces: { repo: { baseDir } },
    });
    try {
      const session = await runner.openSession!({ tenantId: 't1', sessionKey: 'slow-cmd', claimEpoch: 1, workspace: 'repo' });
      const { sha256Hex } = await import('@neusym/sdk');
      const instructions = 'hang';
      const run = (turn: Parameters<typeof driver.enqueue>[0]) => {
        driver.enqueue(turn);
        return driver.run({
          tenantId: 't1',
          adapter: 'default',
          sessionId: session.sessionId,
          claimEpoch: 1,
          prompt: 'never finishes in time',
          instructions,
          instructionsSha256: sha256Hex(instructions),
          timeoutMs: 200,
        });
      };
      const driver = createScriptedCliHarness({ runner });

      // The only command outlives the timeout; no delay or events follow it. The runner stops the
      // command and resolves normally, which used to fall through to the scripted `ok`.
      const started = Date.now();
      const res = await run({
        commands: [{ command: process.execPath, args: ['-e', 'setTimeout(() => {}, 10000)'] }],
        result: { status: 'ok', output: 'should not be reported', exitCode: 0 },
      });
      assert.equal(res.status, 'timed_out');
      assert.equal(res.errorCode, 'TIMEOUT');
      assert.equal(res.output, undefined);
      assert.ok(Date.now() - started < 5_000, `run took ${Date.now() - started}ms`);

      // A scripted turn that takes longer than the timeout to produce its run is bounded as well.
      let slowTimer: NodeJS.Timeout | undefined;
      try {
        const slowTurn = await run(
          () =>
            new Promise((resolve) => {
              slowTimer = setTimeout(() => resolve({ result: { status: 'ok', exitCode: 0 } }), 5_000);
            })
        );
        assert.equal(slowTurn.status, 'timed_out');
      } finally {
        clearTimeout(slowTimer);
      }
    } finally {
      await runner.close?.();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('plays a follow-up turn from the next scripted run, with the follow-up as its prompt, and lists every turn', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'neusym-cli-follow-up-test-'));
    const baseDir = path.join(tmpDir, 'base');
    fs.mkdirSync(baseDir, { recursive: true });
    const runner = createProcessRunnerDriver({ testOnly: true, sessionRootDir: path.join(tmpDir, 'sessions'), workspaces: { repo: { baseDir } } });
    try {
      const session = await runner.openSession!({ tenantId: 't1', sessionKey: 'follow-up', claimEpoch: 1, workspace: 'repo' });
      const prompts: string[] = [];
      const driver = createScriptedCliHarness({
        runner,
        defaultRun: (request, callIndex) => {
          prompts.push(request.prompt);
          return {
            events: [{ kind: 'usage_observation', seq: 1, inputTokens: callIndex, outputTokens: 1 }],
            result: { status: 'ok', output: callIndex === 1 ? '' : 'fine now', exitCode: 0 },
          };
        },
      });
      const { sha256Hex } = await import('@neusym/sdk');
      const instructions = 'answer';
      const seqs: number[] = [];
      const res = await driver.run({
        tenantId: 't1',
        adapter: 'default',
        sessionId: session.sessionId,
        claimEpoch: 1,
        prompt: 'work',
        instructions,
        instructionsSha256: sha256Hex(instructions),
        timeoutMs: 10_000,
        onEvent: (ev) => {
          seqs.push(ev.seq);
        },
        finalReplyCheck: { maxFollowUps: 2, check: (reply) => (reply.length > 0 ? { fine: true } : { fine: false, followUp: 'say it' }) },
      });
      assert.deepEqual([res.status, res.output, res.followUps, res.eventCount], ['ok', 'fine now', 1, 2]);
      assert.deepEqual(prompts, ['work', 'say it']);
      assert.deepEqual(seqs, [1, 2]);
      assert.deepEqual(
        driver.getCalls().map((c) => [c.callIndex, c.prompt, c.followUp, c.result.output]),
        [
          [1, 'work', undefined, ''],
          [2, 'say it', 1, 'fine now'],
        ]
      );
    } finally {
      await runner.close?.();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
