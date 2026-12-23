import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { renderDiff, Screen } from '@neusym/lib-tui-primitives';
import { SCREENS, type Modal, type Model } from '../src/model.js';
import { MIN_COLS, MIN_ROWS, view } from '../src/views.js';
import { NOW, TASKS, loaded } from './fixtures.js';

const text = (m: Model): string => view(m).screen.lines().join('\n');
const SIZES: readonly [number, number][] = [
  [MIN_COLS, MIN_ROWS],
  [60, 16],
  [80, 24],
  [100, 30],
  [120, 40],
  [200, 50],
];

describe('home', () => {
  it('shows the agents, environments, waiting count, budget, activity and guardrails', () => {
    const t = text(loaded({ envName: 'web-app', followEvents: true }));
    for (const want of [
      '◆ neusym',
      '● live',
      '1 Home',
      '3 Waiting 3',
      'Agents',
      '2 RUNNING · 1 QUEUED · 3 WAITING ON YOU',
      'fix the login redirect loop',
      'needs you',
      '2m 10s',
      'ENVIRONMENTS',
      'web-app',
      '1 open',
      'WAITING ON YOU  2 approvals · 1 unknown operations',
      'Budget',
      'COST OF SCOPE-A',
      '$20.00',
      '$4.20',
      '183k',
      'ACTIVITY (24H)',
      'GUARDRAILS',
      'Kill switch',
      'Audit chain',
      'verified · 412',
      'ask an agent to do something',
      'env web-app',
    ]) {
      assert.ok(t.includes(want), `missing "${want}" in:\n${t}`);
    }
  });

  it('draws the cost percentage as big digits and warns past the marker', () => {
    const calm = view(loaded()).screen;
    assert.ok(calm.lines().some((l) => l.includes('╺━┓  ╻  o ╱')), '21%');
    const hot = view(loaded({ ledger: { scopeId: 's', limits: { maxCostUsd: 10 }, usedSteps: 1, usedActions: 1, usedTokens: 1, usedCostUsd: 9 } })).screen;
    const row = hot.lines().findIndex((l) => l.includes('┃'));
    assert.ok(row >= 0);
    // 90% is over the 80% marker: the percentage is drawn in the danger color.
    let found = false;
    for (let y = 0; y < hot.rows; y++) for (let x = 0; x < hot.cols; x++) if (hot.get(x, y)?.ch === '┗' && hot.get(x, y)?.style.fg === 0xff7b6e) found = true;
    assert.ok(found, 'danger-colored big digits');
  });

  it('shows a calm empty state before data arrives and when nothing exists', () => {
    const t = text(loaded({ tasks: [], approvals: [], operations: [], releases: [], loadedOnce: false, ledger: undefined, snapshot: undefined, killSwitch: undefined, audit: undefined, envs: [] }));
    assert.ok(t.includes('Loading…'));
    assert.ok(t.includes('╺━╸ ╺━╸'), 'no percentage without a limit: two big dashes');
    assert.ok(t.includes('none yet · press e to create one'));
    assert.ok(t.includes('unavailable'), 'kill switch unavailable');
    assert.ok(text(loaded({ tasks: [] })).includes('No agents yet. Press i and ask one.'));
  });

  it('shows the connection state, including a failure', () => {
    assert.ok(text(loaded({ conn: 'connecting' })).includes('◌ connecting'));
    assert.ok(text(loaded({ conn: 'offline', connError: 'cannot reach the server' })).includes('✕ offline: cannot reach the server'));
  });

  it('falls back to one panel on a narrow terminal', () => {
    const t = text(loaded({ cols: 60, rows: 24 }));
    assert.ok(t.includes('Agents'));
    assert.ok(!t.includes('Budget'));
  });

  it('says the terminal is too small instead of drawing', () => {
    const t = text(loaded({ cols: MIN_COLS - 1, rows: MIN_ROWS }));
    assert.ok(t.startsWith(' Terminal too small'));
  });
});

describe('screens', () => {
  it('lists approvals and unknown operations, with the selected one in detail', () => {
    const t = text(loaded({ screen: 'waiting', rows: 30 }));
    for (const want of ['APPROVAL', 'db.migrate', '{"target":"prod"}', 'UNKNOWN', 'payments.charge', 'timeout', 'REQUEST']) assert.ok(t.includes(want), want);
    assert.ok(text(loaded({ screen: 'waiting', approvals: [], operations: [] })).includes('Nothing is waiting on you.'));
  });

  it('shows the selected task in detail beside the list on a wide terminal', () => {
    const t = text(loaded({ screen: 'agents', sel: { home: 0, agents: 4, waiting: 0, releases: 0, envs: 0, events: 0, refinements: 0 } }));
    assert.ok(t.includes('summarize the incident'));
    assert.ok(t.includes('The outage lasted 12 minutes.'));
    const failed = text(loaded({ screen: 'agents', sel: { home: 0, agents: 5, waiting: 0, releases: 0, envs: 0, events: 0, refinements: 0 } }));
    assert.ok(failed.includes('HALTED TOOL_FAILED') && failed.includes('vault refused'));
  });

  it('shows the sub-agent tree of the selected task when it is loaded', () => {
    const tree = { rootTaskId: 'task_4', truncated: false, nodes: [{ taskId: 'task_4', depth: 0, status: 'queued' }, { taskId: 'child_1', depth: 1, status: 'running', workerRole: 'coder' }] };
    const t = text(loaded({ screen: 'agents', trees: { task_4: tree } }));
    assert.ok(t.includes('SUB-AGENTS') && t.includes('child_1'));
  });

  it('lists releases with canary progress and environments with their open tasks', () => {
    const r = text(loaded({ screen: 'releases' }));
    assert.ok(r.includes('triage@v4') && r.includes('canary') && r.includes('25% · samples 12 · failures 1'));
    const e = text(loaded({ screen: 'envs', envName: 'web-app', rows: 36 }));
    assert.ok(e.includes('/work/web-app') && e.includes('1 open') && e.includes('idle') && e.includes('PROMPT LAUNCHES IN WEB-APP'));
    assert.ok(text(loaded({ screen: 'envs', envs: [] })).includes('Press e to create the first one.'));
  });

  it('shows events newest at the bottom, honouring the scroll offset', () => {
    const events = Array.from({ length: 30 }, (_, i) => ({ seq: i, at: '2026-11-30T12:00:00Z', type: 'task.changed', taskId: `t${i}`, text: `n=${i}` }));
    const bottom = text(loaded({ screen: 'events', events, rows: 20 }));
    assert.ok(bottom.includes('n=29') && !bottom.includes('n=0 '));
    const scrolled = text(loaded({ screen: 'events', events, rows: 20, eventScroll: 10, followEvents: false }));
    assert.ok(!scrolled.includes('n=29') && scrolled.includes('n=19') && scrolled.includes('PAUSED'));
  });

  it('lists harness-refinement refinements with detail panel (note content & proposal diff) and empty state', () => {
    const r = text(loaded({ screen: 'refinements', cols: 120, rows: 32 }));
    for (const want of [
      'Refinements',
      'href_1',
      'applied',
      'prompt_note:retry-schema',
      'sess-alpha',
      'pnote_1',
      'NOTE CONTENT (ACTIVE)',
      'Validate ERP payload keys',
      'Always pass iso_date (YYYY-MM-DD)',
      'Validate payload schema',
      'run_6',
      'def_1',
    ]) {
      assert.ok(r.includes(want), `missing "${want}" in:\n${r}`);
    }
    const rGlobal = text(loaded({ screen: 'refinements', cols: 120, rows: 32, sel: { ...loaded().sel, refinements: 1 } }));
    for (const want of ['PROPOSAL DIFF', '- Retry immediately.', '+ Retry with exponential backoff.']) {
      assert.ok(rGlobal.includes(want), `missing "${want}" in:\n${rGlobal}`);
    }
    const modalText = text(loaded({ modal: { kind: 'refinement', refinementId: 'href_1', scroll: 0 }, cols: 120, rows: 32 }));
    assert.ok(modalText.includes('PROMPT NOTE') && modalText.includes('Always pass iso_date (YYYY-MM-DD)'));
    const empty = text(loaded({ screen: 'refinements', refinements: [] }));
    assert.ok(empty.includes('No harness-refinement refinements recorded.'));
  });
});

describe('dialogs', () => {
  const confirm: Modal = { kind: 'confirm', title: 'Roll back triage?', body: ['triage@v4 is canary.'], danger: true, effects: [] };

  it('draws a confirmation over the screen', () => {
    const t = text(loaded({ modal: confirm }));
    assert.ok(t.includes('Roll back triage?') && t.includes('enter / y confirm'));
  });

  it('draws the task dialog with prompt, output and halt reason, scrolled', () => {
    const t = text(loaded({ modal: { kind: 'task', taskId: 'task_6', scroll: 0 } }));
    assert.ok(t.includes('rotate the keys') && t.includes('HALTED TOOL_FAILED') && t.includes('vault refused'));
    assert.ok(!t.includes('NOT ACCEPTED'));
    assert.ok(text(loaded({ modal: { kind: 'task', taskId: 'gone', scroll: 0 } })).includes('This task is gone.'));
  });

  it("shows a refused answer in the task dialog, marked as not the task's result", () => {
    const refusedAnswer = { output: 'I could not run the tests.', code: 'TASK_CRITERIA_UNMET', reason: 'no test run', at: '2026-11-30T12:00:00Z' };
    const tasks = TASKS.map((t) => (t.id === 'task_6' ? { ...t, refusedAnswer } : t));
    const t = text(loaded({ tasks, modal: { kind: 'task', taskId: 'task_6', scroll: 0 } }));
    assert.ok(t.includes('ANSWER, NOT ACCEPTED AS THE RESULT') && t.includes('I could not run the tests.'));
  });

  it('puts the cursor in the field being typed into', () => {
    const typing = view(loaded({ prompt: { text: 'abc', cursor: 3, focused: true } }));
    assert.deepEqual(typing.cursor, { x: 1 + 2 + 3, y: typing.screen.rows - 2 });
    assert.equal(view(loaded()).cursor, undefined);
    const form = view(loaded({ modal: { kind: 'form', form: 'new-env', title: 'New environment', focus: 1, fields: [
      { id: 'name', label: 'Name', value: 'x', cursor: 1 },
      { id: 'workspace', label: 'Folder', value: 'abcd', cursor: 2, required: true },
    ] } }));
    assert.ok(form.cursor !== undefined);
    assert.ok(form.screen.lines().some((l) => l.includes('Folder*') && l.includes('abcd')));
    const palette = view(loaded({ modal: { kind: 'palette', query: 'kil', index: 0 } }));
    assert.ok(palette.screen.lines().some((l) => l.includes('Toggle kill switch')));
    assert.ok(palette.cursor !== undefined);
  });

  it('shows the help text', () => {
    const t = text(loaded({ modal: { kind: 'help' } }));
    assert.ok(t.includes('command palette') && t.includes('quit'));
  });

  it('draws the run trace dialog with spans, harness refs, defects, audit, and events', () => {
    const trace = {
      tenantId: 'default',
      runId: 'run_6',
      taskId: 'task_6',
      traceId: 'tr_6',
      summary: { status: 'failed', haltCode: 'TOOL_FAILED', steps: 2, refusals: 1, costUsd: 0.0123, inputTokens: 120, outputTokens: 30 },
      feedback: [],
      defects: [{ id: 'd1', defectId: 'tool.failure', source: 'rule', summary: 'vault refused' }],
      trajectory: {
        format: 'neusym-trajectory/1',
        mode: 'live',
        status: 'failed',
        haltCode: 'TOOL_FAILED',
        activeHarnessRefs: [{ kind: 'skill', id: 'ops-runbook', version: 2, step: 0, untrusted: false }],
        messages: [{ role: 'user', content: 'rotate the keys' }],
      },
      spans: [{ traceId: 'tr_6', spanId: 'sp1', name: 'task.run', startedAt: new Date(NOW).toISOString(), durationMs: 42, status: 'error' as const, errorMessage: 'vault refused' }],
      spanTree: [{ span: { traceId: 'tr_6', spanId: 'sp1', name: 'task.run', startedAt: new Date(NOW).toISOString(), durationMs: 42, status: 'error' as const, errorMessage: 'vault refused' }, children: [] }],
      events: [{ seq: 9, type: 'task.changed', source: 'tasks', occurredAt: new Date(NOW).toISOString() }],
      audit: { valid: true, count: 412, entriesCount: 3 },
    };
    const t = text(loaded({ traces: { run_6: trace }, modal: { kind: 'trace', runId: 'run_6', scroll: 0 } }));
    for (const want of ['Trace · run_6', 'ACTIVE HARNESS REFS', 'skill:ops-runbook@v2', 'DEFECTS', 'tool.failure', 'SPANS', 'task.run (42ms)', 'EVENTS', '#9']) {
      assert.ok(t.includes(want), `missing "${want}" in:\n${t}`);
    }
    assert.ok(text(loaded({ modal: { kind: 'trace', runId: 'run_pending', scroll: 0 } })).includes('Loading trace for run_pending'));
  });
});

describe('safety', () => {
  it('cannot be made to emit a terminal control sequence by task, event or approval text', () => {
    const evil = 'x\x1b[2J\x1b]0;pwned\x07\x1b[?1049l';
    const m = loaded({
      tasks: [{ id: 'task_x', status: 'running', prompt: evil, output: evil, haltReason: evil, createdAt: new Date(NOW).toISOString(), updatedAt: new Date(NOW).toISOString() }],
      approvals: [{ id: 'a', status: 'pending', toolName: evil, args: { v: evil } }],
      events: [{ seq: 1, at: new Date(NOW).toISOString(), type: evil, taskId: evil, text: evil }],
      refinements: [{
        id: evil,
        scope: 'session',
        sessionId: evil,
        layer: 'prompt_note',
        targetKey: evil,
        status: 'applied',
        triggerKind: evil,
        triggerEvidence: { runIds: [evil], defectIds: [evil], reason: evil },
        createdAt: new Date(NOW).toISOString(),
        updatedAt: new Date(NOW).toISOString(),
      }],
      toast: { text: evil, kind: 'error', atMs: NOW },
      where: evil,
    });
    for (const screen of SCREENS) {
      const frame = view({ ...m, screen: screen.id }).screen;
      const out = renderDiff(new Screen(frame.cols, frame.rows), frame, 24);
      const withoutOurs = out.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
      assert.ok(!withoutOurs.includes('\x1b'), `${screen.id}: stray ESC`);
      assert.ok(!withoutOurs.includes('\x07'), `${screen.id}: stray BEL`);
      assert.ok(!out.includes('\x1b[?1049l') && !out.includes('\x1b[2Jx'), `${screen.id}: injected sequence`);
    }
  });
});

describe('every screen and dialog fits every size', () => {
  const modals: (Modal | undefined)[] = [
    undefined,
    { kind: 'confirm', title: 'T', body: ['a', 'b'], danger: false, effects: [] },
    { kind: 'help' },
    { kind: 'task', taskId: 'task_1', scroll: 3 },
    { kind: 'trace', runId: 'run_6', scroll: 0 },
    { kind: 'palette', query: '', index: 2 },
    { kind: 'form', form: 'new-agent', title: 'New agent definition', focus: 0, error: 'Name is required.', fields: [
      { id: 'name', label: 'Name', value: '', cursor: 0, hint: 'h', required: true },
      { id: 'instructions', label: 'Instructions', value: 'a\nb', cursor: 3 },
    ] },
  ];
  for (const [cols, rows] of SIZES) {
    it(`${cols}x${rows}`, () => {
      for (const screen of SCREENS) {
        for (const modal of modals) {
          for (const data of [loaded({ cols, rows, screen: screen.id, ...(modal !== undefined ? { modal } : {}) }), loaded({ cols, rows, screen: screen.id, tasks: [], approvals: [], operations: [], releases: [], envs: [], events: [], refinements: [], ledger: undefined, snapshot: undefined, ...(modal !== undefined ? { modal } : {}) })]) {
            const frame = view(data);
            assert.equal(frame.screen.cols, cols);
            assert.equal(frame.screen.rows, rows);
            if (frame.cursor !== undefined) {
              assert.ok(frame.cursor.x >= 0 && frame.cursor.x < cols && frame.cursor.y >= 0 && frame.cursor.y < rows, `cursor out of bounds on ${screen.id}`);
            }
            for (const line of frame.screen.lines()) assert.equal([...line].length <= cols, true);
          }
        }
      }
    });
  }
});
