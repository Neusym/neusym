import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { APPROVALS_PORT, type ApprovalsPort } from '@neusym/contract-approvals';
import { BUDGET_PORT, type BudgetPort } from '@neusym/contract-budget';
import { LEAVE_TERMINAL, type TerminalIo } from '@neusym/lib-tui-primitives';
import { createOperatorServer, openServerWorkspace } from '@neusym/server';
import { App } from '../src/app.js';
import { NeusymClient } from '../src/client.js';
import { memoryEnvStore } from '../src/envstore.js';
import { view } from '../src/views.js';

const repoRoot = resolve(import.meta.dirname, '../../../..');

class FakeTerminal implements TerminalIo {
  readonly out: string[] = [];
  readonly raw: boolean[] = [];
  cols = 110;
  rows = 34;
  private dataCb: ((chunk: string) => void) | undefined;
  private resizeCb: (() => void) | undefined;
  write(bytes: string): void {
    this.out.push(bytes);
  }
  size() {
    return { cols: this.cols, rows: this.rows };
  }
  onData(cb: (chunk: string) => void) {
    this.dataCb = cb;
    return () => {
      this.dataCb = undefined;
    };
  }
  onResize(cb: () => void) {
    this.resizeCb = cb;
    return () => {
      this.resizeCb = undefined;
    };
  }
  setRaw(on: boolean): void {
    this.raw.push(on);
  }
  feed(s: string): void {
    this.dataCb?.(s);
  }
  resize(cols: number, rows: number): void {
    this.cols = cols;
    this.rows = rows;
    this.resizeCb?.();
  }
}

async function waitFor(what: string, cond: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

function workspaceDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'neusym-tui-e2e-'));
  writeFileSync(
    join(dir, 'workspace.json'),
    JSON.stringify({
      level: 'commit',
      profile: 'test',
      kits: [
        '@neusym/kit-intake@0.1.0',
        '@neusym/kit-tasks@0.1.0',
        '@neusym/kit-harness@0.1.0',
        '@neusym/kit-tool-gateway@0.1.0',
        '@neusym/kit-secrets@0.1.0',
        '@neusym/kit-budget@0.1.0',
        '@neusym/kit-tenancy@0.1.0',
        '@neusym/kit-injection-guard@0.1.0',
        '@neusym/kit-observability@0.1.0',
        '@neusym/kit-diagnostics@0.1.0',
        '@neusym/kit-goals@0.1.0',
        '@neusym/kit-artifacts@0.1.0',
        '@neusym/kit-validators@0.1.0',
        '@neusym/kit-completion-gate@0.1.0',
        '@neusym/kit-action-gate@0.1.0',
        '@neusym/kit-operation-journal@0.1.0',
        '@neusym/kit-audit-ledger@0.1.0',
        '@neusym/kit-approvals@0.1.0',
        '@neusym/kit-workspace-ui@0.1.0',
      ],
      grants: { systemStore: ['tenancy'] },
    })
  );
  return dir;
}

describe('neusym-tui against a real @neusym/server', () => {
  it('shows live state and approves, toggles the kill switch, starts a task, creates an environment and quits', async () => {
    const dir = workspaceDir();
    const ws = await openServerWorkspace(dir, { fallbackRoot: repoRoot });
    const srv = createOperatorServer({
      kernel: ws.kernel,
      tokens: { 'tui-token': { tenantId: 't-1', actorId: 'operator', roles: ['operator', 'approver', 'client'] } },
      rateLimit: false,
    });
    const bound = await srv.listen(0, '127.0.0.1');
    const approvals = ws.kernel.requirePort<ApprovalsPort>(APPROVALS_PORT);
    const budget = ws.kernel.requirePort<BudgetPort>(BUDGET_PORT);
    const requester = ws.kernel.createContext({ tenantId: 't-1', actorId: 'agent-1' });
    const operator = ws.kernel.createContext({ tenantId: 't-1', actorId: 'operator' });
    const pending = await approvals.requestApproval(requester, { toolName: 'db.migrate', args: { target: 'prod' }, reason: 'schema change' });

    const term = new FakeTerminal();
    const envStore = memoryEnvStore();
    const app = new App({
      client: new NeusymClient({ baseUrl: bound.url, token: 'tui-token' }),
      io: term,
      envStore,
      where: 'e2e',
      depth: 24,
      tickMs: 50,
      refreshGapMs: 20,
    });
    const screenText = () => view(app.state).screen.lines().join('\n');
    const finished = app.start();
    try {
      // 1. Connects, loads, and follows the event stream.
      await waitFor('live and loaded', () => app.state.conn === 'live' && app.state.loadedOnce && app.state.approvals.length === 1);
      assert.deepEqual(term.raw, [true]);
      assert.ok(term.out[0]!.includes('\x1b[?1049h'), 'enters the alternate screen');
      assert.ok(screenText().includes('3 Waiting 1'));

      // 2. The pending approval is on the Waiting screen; approve it.
      term.feed('3');
      await waitFor('the approval on screen', () => screenText().includes('db.migrate'));
      term.feed('a');
      assert.equal(app.state.modal?.kind, 'confirm');
      assert.ok(screenText().includes('Approve db.migrate?'));
      term.feed('\r');
      await waitFor('the approval to settle', () => app.state.approvals.length === 0);
      assert.equal((await approvals.getApproval(operator, pending.id))?.status, 'approved');
      assert.match(app.state.toast?.text ?? '', /Approved db.migrate/);

      // 3. The decision came back over the event stream.
      await waitFor('the approval event', () => app.state.events.some((e) => e.type === 'approval.decided'));
      term.feed('6');
      assert.ok(screenText().includes('approval.decided'));

      // 4. Kill switch on, then off.
      term.feed('1');
      term.feed('k');
      assert.equal(app.state.modal?.kind, 'confirm');
      term.feed('\r');
      await waitFor('kill switch on', () => app.state.killSwitch === true);
      assert.equal(await budget.isKillSwitchEnabled(operator), true);
      assert.ok(screenText().includes('ON: writes halted'));
      term.feed('k');
      term.feed('y');
      await waitFor('kill switch off', () => app.state.killSwitch === false);
      assert.equal(await budget.isKillSwitchEnabled(operator), false);

      // 5. Ask an agent something: the task is created on the server and shows up in the list.
      term.feed('i');
      term.feed('summarize the incident');
      term.feed('\r');
      await waitFor('the new task', () => app.state.tasks.some((t) => t.prompt === 'summarize the incident'));
      assert.ok(screenText().includes('summarize the incident'));

      // 6. New environment: filled in through the form, saved to the store, selected for the prompt.
      term.feed('e');
      term.feed('scratch');
      term.feed('\r');
      term.feed('/tmp/scratch');
      for (let i = 0; i < 5; i++) term.feed('\r');
      await waitFor('the environment to be saved', () => envStore.saved.length === 1);
      assert.deepEqual(envStore.saved[0], [{ name: 'scratch', workspace: '/tmp/scratch' }]);
      assert.equal(app.state.envName, 'scratch');
      assert.ok(screenText().includes('scratch'));

      // 7. A resize redraws the whole screen at the new size.
      const before = term.out.length;
      term.resize(80, 24);
      await waitFor('the resize redraw', () => term.out.length > before);
      assert.ok(term.out.slice(before).some((o) => o.includes('\x1b[2J')));
      assert.equal(app.state.cols, 80);

      // 8. Quit puts the terminal back.
      term.feed('q');
      await finished;
      assert.ok(term.out.at(-1)!.includes(LEAVE_TERMINAL));
      assert.deepEqual(term.raw, [true, false]);
    } finally {
      app.stop();
      await srv.close();
      await ws.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('shows the connection failure and keeps running when the server is gone', async () => {
    const term = new FakeTerminal();
    const app = new App({
      client: new NeusymClient({ baseUrl: 'http://127.0.0.1:1', token: 't' }),
      io: term,
      envStore: memoryEnvStore(),
      where: 'nowhere',
      depth: 0,
      tickMs: 50,
      refreshGapMs: 20,
    });
    const finished = app.start();
    try {
      await waitFor('offline', () => app.state.conn === 'offline');
      assert.ok(view(app.state).screen.lines().join('\n').includes('✕ offline'));
      term.feed('q');
      await finished;
    } finally {
      app.stop();
    }
  });

  it('shows what a token may not read as a calm error, not a crash', async () => {
    const dir = workspaceDir();
    const ws = await openServerWorkspace(dir, { fallbackRoot: repoRoot });
    const srv = createOperatorServer({
      kernel: ws.kernel,
      tokens: { narrow: { tenantId: 't-1', actorId: 'ops', roles: ['operator'], permissions: ['approvals:read', 'approvals:decide'] } },
      rateLimit: false,
    });
    const bound = await srv.listen(0, '127.0.0.1');
    const term = new FakeTerminal();
    const app = new App({ client: new NeusymClient({ baseUrl: bound.url, token: 'narrow' }), io: term, envStore: memoryEnvStore(), where: 'narrow', depth: 24, tickMs: 50, refreshGapMs: 20 });
    const finished = app.start();
    try {
      await waitFor('first load', () => app.state.loadedOnce);
      assert.ok(app.state.toast !== undefined, 'the first refused panel is reported once');
      assert.equal(app.state.tasks.length, 0);
      assert.ok(view(app.state).screen.lines().join('\n').includes('Agents'));
      term.feed('q');
      await finished;
    } finally {
      app.stop();
      await srv.close();
      await ws.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
