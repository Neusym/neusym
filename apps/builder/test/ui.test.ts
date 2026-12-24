import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseYaml } from '@neusym/loader';
import { LEAVE_TERMINAL, type TerminalIo } from '@neusym/lib-tui-primitives';
import { BuilderAgent } from '../src/agent.js';
import { BuilderApp } from '../src/app.js';
import { loadKitCatalog } from '../src/catalog.js';
import { readDraft } from '../src/draft.js';
import { chooseAgent, parseBuildArgs } from '../src/main.js';
import { DraftSession } from '../src/session.js';
import { draftView, initialModel, requiredKits, update, type Model, type Msg } from '../src/state.js';
import { MIN_COLS, MIN_ROWS, view } from '../src/view.js';

const ROOT = fileURLToPath(new URL('../../../..', import.meta.url));
const ENV = fileURLToPath(new URL('../../env', import.meta.url));
const catalog = loadKitCatalog(ROOT, [ROOT]);
const scratch = mkdtempSync(join(tmpdir(), 'neusym-build-ui-'));
after(() => rmSync(scratch, { recursive: true, force: true }));

function model(over: Partial<Model> = {}): Model {
  const dir = join(scratch, 'm');
  return { ...initialModel({ cols: 120, rows: 36, folder: 'm', catalog, project: { draft: readDraft(dir), pack: undefined, notes: {} }, agent: { t: 'ready' }, nowMs: 0 }), ...over };
}
const text = (m: Model) => view(m).screen.lines().join('\n');
const key = (name: string, extra: Record<string, unknown> = {}): Msg => ({ t: 'key', key: { name, ...extra } });
const type = (s: string): Msg => key('text', { text: s });
function run(m: Model, ...msgs: Msg[]): { model: Model; effects: unknown[] } {
  let cur = m;
  const effects: unknown[] = [];
  for (const msg of msgs) {
    const r = update(cur, msg);
    cur = r.model;
    effects.push(...r.effects);
  }
  return { model: cur, effects };
}

describe('builder view', () => {
  it('draws the chat, the kit board grouped by section, and the plan at every size', () => {
    for (const [cols, rows] of [[MIN_COLS, MIN_ROWS], [80, 24], [100, 30], [160, 48]] as const) {
      for (const focus of ['prompt', 'kits'] as const) {
        const screen = view(model({ cols, rows, focus })).screen;
        assert.equal(screen.lines().length, rows);
        assert.ok(screen.lines().every((l) => l.length === cols));
      }
    }
    const wide = text(model({ focus: 'kits', rows: 50 }));
    for (const want of ['◆ neusym build', 'm · review · test · no real model', 'Builder', '1 Kits', '2 Files', '3 Settings', 'RUNTIME', 'TASKS', 'harness', '◇', 'Plan', 'REVIEW NEEDS 6 · 6 MISSING', 'STILL TO DO', 'Bind a real model']) {
      assert.ok(wide.includes(want), `missing "${want}"\n${wide}`);
    }
    assert.match(text(model({ cols: 40, rows: 10 })), /needs at least 60×16/);
  });

  it('shows plan errors, grants and kept fields, and never draws control characters', () => {
    const m = model({
      plan: { ok: false, errors: ['[Z5] Level "review" requires socket port "budget@1"\x1b[31m'] },
      planning: false,
      draft: { ...model().draft, grants: { systemStore: ['tenancy'] }, otherFields: ['packs'] },
      log: [{ who: 'builder', text: 'evil\x1b]0;title\x07 text' }],
    });
    const t = text(m);
    assert.match(t, /✕ plan: 1 error/);
    assert.match(t, /\[Z5\] Level "review" requires socket port/);
    assert.match(t, /grants: systemStore → tenancy/);
    assert.match(t, /kept as they were: packs/);
    assert.ok(!/[\x00-\x08\x0b-\x1f\x7f]/.test(t), 'no control characters on screen');
  });
});

describe('builder keys', () => {
  it('sends a message, refuses a second while busy, and stops with esc', () => {
    const typed = run(model(), type('a docs bot'), key('enter'));
    assert.deepEqual(typed.effects, [{ t: 'send', text: 'a docs bot' }]);
    assert.equal(typed.model.agent.t, 'busy');
    assert.equal(typed.model.input, '');
    const again = run(typed.model, type('more'), key('enter'));
    assert.deepEqual(again.effects, []);
    assert.match(again.model.log.at(-1)!.text, /still working/);
    const stop = run(again.model, key('escape'));
    assert.deepEqual(stop.effects, [{ t: 'stop' }]);
  });

  it('shows what the builder answered when its turn was not taken as finished', () => {
    const result = { taskId: 't', status: 'failed', haltCode: 'TASK_CRITERIA_UNMET', haltReason: 'plan-passes is not met.' };
    const plain = run(model({ agent: { t: 'busy', sinceMs: 0 } }), { t: 'turn', result }).model;
    assert.equal(plain.log.at(-1)!.text, 'The builder stopped (TASK_CRITERIA_UNMET): plan-passes is not met.');
    const answered = run(model({ agent: { t: 'busy', sinceMs: 0 } }), { t: 'turn', result: { ...result, refusedAnswer: 'Pick a database first.' } }).model;
    assert.equal(answered.agent.t, 'ready');
    const shown = text(answered);
    assert.match(shown, /The builder stopped \(TASK_CRITERIA_UNMET\)/);
    assert.match(shown, /Its answer \(not accepted\): Pick a database first\./);
  });

  it('runs /try without the agent, only once the plan passes, and does not take /tryit for it', () => {
    const off = model({ agent: { t: 'off', why: 'x' }, plan: { ok: true, level: 'review', profile: 'test', kits: [], drivers: {} } });
    const tried = run(off, type('/try what can you do?'), key('enter'));
    assert.deepEqual(tried.effects, [{ t: 'try', prompt: 'what can you do?' }]);
    assert.equal(tried.model.trying?.prompt, 'what can you do?');
    assert.equal(tried.model.agent.t, 'off', '/try leaves the agent state alone');
    const notTry = run(off, type('/tryit'), key('enter'));
    assert.deepEqual(notTry.effects, []);
    assert.match(notTry.model.log.at(-1)!.text, /builder agent is off/);
    const failing = run(model({ plan: { ok: false, errors: ['x'] } }), type('/try hi'), key('enter'));
    assert.deepEqual(failing.effects, []);
    assert.match(failing.model.log.at(-1)!.text, /does not plan yet/);
  });

  it('switches tabs, moves through files and asks for their preview', () => {
    const files = [{ path: 'README.md', changed: true }, { path: 'workspace.yaml', changed: false }];
    const m = model({ focus: 'kits', files });
    const toFiles = run(m, type('2'));
    assert.equal(toFiles.model.tab, 'files');
    assert.deepEqual(toFiles.effects, [{ t: 'preview', path: 'README.md' }]);
    const next = run(toFiles.model, { t: 'preview', path: 'README.md', text: '# Hi\nline' }, key('down'));
    assert.deepEqual(next.effects, [{ t: 'preview', path: 'workspace.yaml' }]);
    const shown = text(update(next.model, { t: 'preview', path: 'workspace.yaml', text: 'level: review\nkits: []' }).model);
    assert.match(shown, /workspace\.yaml/);
    assert.match(shown, /level: review/);
    assert.equal(run(m, type('3')).model.tab, 'settings');
    const settings = text({ ...run(m, type('3')).model, sel: m.kits.findIndex((k) => k.id === 'budget') });
    assert.match(settings, /defaultLimits/);
  });

  it('moves, toggles, changes level and fills on the board, and locks it while the builder works', () => {
    const m = model({ focus: 'kits' });
    const harness = m.kits.findIndex((k) => k.id === 'harness');
    const r = run({ ...m, sel: harness }, type(' '), type('l'), type('f'), type('p'));
    assert.deepEqual(r.effects, [{ t: 'toggle', id: 'harness' }, { t: 'level', level: 'draft' }, { t: 'fill' }, { t: 'replan' }]);
    const down = run(m, key('down'), type('j'), key('right'));
    assert.ok(down.model.sel > 2);
    assert.notEqual(m.kits[down.model.sel]!.section, m.kits[0]!.section);
    const locked = run({ ...m, agent: { t: 'busy', sinceMs: 0 } }, type(' '));
    assert.deepEqual(locked.effects, []);
    assert.match(locked.model.log.at(-1)!.text, /editing the draft/);
    assert.deepEqual(run(m, type('q')).effects, [{ t: 'quit' }]);
    assert.deepEqual(run(model(), key('c', { ctrl: true })).effects, [{ t: 'quit' }]);
  });

  it('parses its command line', () => {
    assert.deepEqual(parseBuildArgs([]), { kind: 'run', dir: '.', agent: true });
    assert.deepEqual(parseBuildArgs(['x', '--no-agent', '--env', 'e']), { kind: 'run', dir: 'x', envDir: 'e', agent: false });
    assert.equal(parseBuildArgs(['--env']).kind, 'error');
    assert.equal(parseBuildArgs(['a', 'b']).kind, 'error');
    assert.deepEqual(parseBuildArgs(['--subscription']), { kind: 'run', dir: '.', source: 'subscription', agent: true });
    assert.deepEqual(parseBuildArgs(['--api', 'x']), { kind: 'run', dir: 'x', source: 'api', agent: true });
    assert.equal(parseBuildArgs(['--api', '--subscription']).kind, 'error');
    assert.equal(parseBuildArgs(['--env', 'e', '--api']).kind, 'error');
  });

  it('answers through the claude CLI when it is installed, else an API key, else not at all', () => {
    const bin = join(scratch, 'bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'claude'), '');
    const run = (argv: string[], env: Record<string, string>) => {
      const args = parseBuildArgs(argv);
      assert.equal(args.kind, 'run');
      return chooseAgent(args as Extract<typeof args, { kind: 'run' }>, '/envs', env);
    };
    const cli = { PATH: bin };
    const key = { PATH: '/nowhere', ANTHROPIC_API_KEY: 'k' };
    assert.deepEqual(run([], cli), { on: true, envDir: '/envs/subscription', label: 'claude CLI, your Claude plan' });
    assert.deepEqual(run([], { ...cli, ANTHROPIC_API_KEY: 'k' }), { on: true, envDir: '/envs/subscription', label: 'claude CLI, your Claude plan' });
    assert.deepEqual(run(['--api'], { ...cli, ANTHROPIC_API_KEY: 'k' }), { on: true, envDir: '/envs/api', label: 'Anthropic API key' });
    assert.deepEqual(run([], key), { on: true, envDir: '/envs/api', label: 'Anthropic API key' });
    assert.match((run(['--subscription'], key) as { why: string }).why, /claude CLI is not on PATH/);
    assert.match((run(['--api'], cli) as { why: string }).why, /ANTHROPIC_API_KEY is not set/);
    assert.match((run([], { PATH: '/nowhere' }) as { why: string }).why, /no model/);
    assert.deepEqual(run(['--no-agent'], cli), { on: false, why: 'started with --no-agent.' });
  });
});

class FakeTerminal implements TerminalIo {
  readonly out: string[] = [];
  private dataCb: ((chunk: string) => void) | undefined;
  write(bytes: string): void {
    this.out.push(bytes);
  }
  size() {
    return { cols: 130, rows: 40 };
  }
  onData(cb: (chunk: string) => void) {
    this.dataCb = cb;
    return () => {
      this.dataCb = undefined;
    };
  }
  onResize() {
    return () => undefined;
  }
  setRaw(): void {}
  feed(s: string): void {
    this.dataCb?.(s);
  }
}

async function waitFor(what: string, cond: () => boolean, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

describe('builder app', () => {
  it('runs the board and the agent against a real draft through a fake terminal', async () => {
    const target = join(scratch, 'e2e');
    const envDir = join(scratch, 'env');
    const ws = parseYaml(readFileSync(join(ENV, 'api', 'workspace.yaml'), 'utf8')) as Record<string, unknown>;
    delete ws.bindingOverrides;
    mkdirSync(envDir, { recursive: true });
    writeFileSync(join(envDir, 'workspace.json'), JSON.stringify(ws));
    const session = new DraftSession(target, catalog, ROOT, { gitInit: false });
    const term = new FakeTerminal();
    const turns = [
      { toolCalls: [{ id: 'a', toolName: 'draft_plan', args: {} }], finishReason: 'tool_calls' },
      { text: 'The draft passes: review level, nothing to add.', finishReason: 'stop' },
    ];
    const app = new BuilderApp({
      io: term,
      depth: 0,
      session,
      folder: 'e2e',
      openAgent: (hooks) =>
        BuilderAgent.open({
          envDir,
          session,
          fallbackRoot: ROOT,
          env: {},
          runtimeOverrides: { model: { turns, prices: { inputUsdPerToken: 4e-6, outputUsdPerToken: 20e-6 } } },
          ...hooks,
        }),
    });
    const done = app.start();
    await waitFor('the agent', () => app.state.agent.t === 'ready');
    // On the board: fill the review level (adds harness as the executor), which writes and plans the file.
    term.feed('\t');
    term.feed('f');
    await waitFor('a passing plan', () => app.state.plan?.ok === true);
    assert.equal(readDraft(target).kits.length, 7);
    assert.deepEqual(app.state.draft.kitIds.includes('harness'), true);
    // In the chat: ask the builder to check it.
    term.feed('\t');
    term.feed('check it');
    term.feed('\r');
    await waitFor('the answer', () => app.state.log.some((l) => l.who === 'builder'));
    assert.ok(app.state.log.some((l) => l.who === 'tool' && l.text.startsWith('draft_plan') && l.ok === true));
    assert.equal(app.state.agent.t, 'ready');
    assert.deepEqual(app.state.draft, draftView(session.project, catalog));
    assert.deepEqual(app.state.required, requiredKits(catalog, 'review'));
    term.feed('\x03');
    await done;
    assert.ok(term.out.at(-1)!.includes(LEAVE_TERMINAL));
  });
});
