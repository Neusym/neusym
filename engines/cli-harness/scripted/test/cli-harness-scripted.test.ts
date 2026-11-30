import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { buildCliHarnessContractCases } from '@neusym/contract-cli-harness';
import { createProcessRunnerEngine } from '@neusym/engine-runner-process';
import { createScriptedCliHarness } from '../src/index.js';

describe('@neusym/engine-cli-harness-scripted (contract suite)', () => {
  for (const tc of buildCliHarnessContractCases(async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'neusym-cli-harness-test-'));
    const baseDir = path.join(tmpDir, 'base');
    const sessionRootDir = path.join(tmpDir, 'sessions');
    fs.mkdirSync(baseDir, { recursive: true });
    fs.writeFileSync(path.join(baseDir, 'hello.txt'), 'world\n');

    const runner = createProcessRunnerEngine({
      testOnly: true,
      sessionRootDir,
      workspaces: { repo: { baseDir } },
    });
    const engine = createScriptedCliHarness({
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
      engine,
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
        engine.enqueue({
          delayMs,
          result: { status: 'ok', output: 'late', exitCode: 0 },
        });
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

    const runner = createProcessRunnerEngine({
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
      const engine = createScriptedCliHarness({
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
      const res = await engine.run({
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
      assert.equal(engine.getCalls().length, 1);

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
    const runner = createProcessRunnerEngine({
      testOnly: true,
      sessionRootDir: path.join(tmpDir, 'sessions'),
      workspaces: { repo: { baseDir } },
    });
    try {
      const session = await runner.openSession!({ tenantId: 't1', sessionKey: 'slow-cmd', claimEpoch: 1, workspace: 'repo' });
      const { sha256Hex } = await import('@neusym/sdk');
      const instructions = 'hang';
      const run = (turn: Parameters<typeof engine.enqueue>[0]) => {
        engine.enqueue(turn);
        return engine.run({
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
      const engine = createScriptedCliHarness({ runner });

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
});
