import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Key } from '@neusym/lib-tui-primitives';
import { EVENT_RING, type Effect, type Model, type Msg } from '../src/model.js';
import { agentChoices, editText, filterCommands, onKey, update, type Update } from '../src/update.js';
import { APPROVALS, ENVS, NOW, OPERATIONS, REFINEMENTS, loaded } from './fixtures.js';

const ch = (text: string): Key => ({ name: 'text', text });
const k = (name: string, extra: Partial<Key> = {}): Key => ({ name, ...extra });

/** Feeds keys one after another, collecting every effect. */
function press(start: Model, ...keys: Key[]): { model: Model; effects: Effect[] } {
  let model = start;
  const effects: Effect[] = [];
  for (const key of keys) {
    const r: Update = onKey(model, key);
    model = r.model;
    effects.push(...r.effects);
  }
  return { model, effects };
}
const typed = (s: string): Key[] => [...s].map((c) => ch(c));

describe('navigation', () => {
  it('switches screens by number and by tab', () => {
    assert.equal(press(loaded(), ch('3')).model.screen, 'waiting');
    assert.equal(press(loaded(), ch('6')).model.screen, 'events');
    assert.equal(press(loaded(), ch('7')).model.screen, 'refinements');
    assert.equal(press(loaded(), k('tab')).model.screen, 'agents');
    assert.equal(press(loaded(), k('tab', { shift: true })).model.screen, 'refinements');
    assert.equal(press(loaded({ screen: 'refinements' }), k('tab')).model.screen, 'home');
  });

  it('moves the selection within the list and clamps it', () => {
    const m = press(loaded(), k('down'), k('down')).model;
    assert.equal(m.sel.home, 2);
    assert.equal(press(loaded(), k('up')).model.sel.home, 0);
    assert.equal(press(loaded(), k('end')).model.sel.home, 5);
    assert.equal(press(loaded(), k('pagedown'), k('pagedown')).model.sel.home, 5);
    assert.equal(press(loaded({ sel: { home: 4, agents: 0, waiting: 0, releases: 0, envs: 0, events: 0, refinements: 0 } }), ch('g')).model.sel.home, 0);
  });

  it('quits on q and on ctrl+c, even inside a dialog', () => {
    assert.deepEqual(press(loaded(), ch('q')).effects, [{ t: 'quit' }]);
    const dialog = press(loaded(), ch('k')).model;
    assert.ok(dialog.modal !== undefined);
    assert.deepEqual(onKey(dialog, k('c', { ctrl: true })).effects, [{ t: 'quit' }]);
  });
});

describe('the kill switch and cancel', () => {
  it('asks before turning the kill switch on, then sends it', () => {
    const asked = press(loaded(), ch('k'));
    assert.equal(asked.model.modal?.kind, 'confirm');
    assert.equal(asked.model.modal?.kind === 'confirm' && asked.model.modal.danger, true);
    assert.deepEqual(asked.effects, []);
    assert.deepEqual(press(asked.model, k('enter')).effects, [{ t: 'killSwitch', enabled: true }]);
    assert.deepEqual(press(asked.model, k('escape')).effects, []);
    assert.equal(press(asked.model, k('escape')).model.modal, undefined);
  });

  it('turns it off from the on state, and says so when the server has none', () => {
    const off = press(loaded({ killSwitch: true }), ch('k'), ch('y'));
    assert.deepEqual(off.effects, [{ t: 'killSwitch', enabled: false }]);
    const none = press(loaded({ killSwitch: undefined }), ch('k')).model;
    assert.equal(none.modal, undefined);
    assert.equal(none.toast?.kind, 'error');
  });

  it('cancels the selected open task after confirming, and refuses a finished one', () => {
    const cancel = press(loaded(), ch('c'), k('enter'));
    // Tasks are listed newest first: task_4 (queued, 10s old) leads.
    assert.deepEqual(cancel.effects, [{ t: 'cancelTask', id: 'task_4' }]);
    const finished = press(loaded({ sel: { home: 5, agents: 0, waiting: 0, releases: 0, envs: 0, events: 0, refinements: 0 } }), ch('c'));
    assert.equal(finished.model.modal, undefined);
    assert.match(finished.model.toast?.text ?? '', /already finished/);
  });

  it('opens the trace modal on t for a task with an activeRunId and toasts when none exists', () => {
    // task_4 (sel 0, queued) has no activeRunId yet; task_2 (sel 1) has activeRunId run_2.
    const noRun = press(loaded({ screen: 'agents' }), ch('t'));
    assert.equal(noRun.model.modal, undefined);
    assert.match(noRun.model.toast?.text ?? '', /no recorded run/);

    const withRun = press(loaded({ screen: 'agents', sel: { home: 0, agents: 1, waiting: 0, releases: 0, envs: 0, events: 0, refinements: 0 } }), ch('t'));
    assert.deepEqual(withRun.model.modal, { kind: 'trace', runId: 'run_2', scroll: 0 });
    assert.deepEqual(withRun.effects, [{ t: 'loadTrace', runId: 'run_2' }]);
    const scrolled = press(withRun.model, k('down')).model.modal;
    assert.ok(scrolled?.kind === 'trace' && scrolled.scroll === 1);
    assert.equal(press(withRun.model, k('escape')).model.modal, undefined);
  });
});

describe('the waiting screen', () => {
  const waiting = () => loaded({ screen: 'waiting' });

  it('reads a bound approval\'s current target state, shows it, and approves with the hash of what was shown', () => {
    // APPROVALS[0] is bound to its target's state: approving first reads it.
    const reading = press(waiting(), ch('a'));
    assert.equal(reading.model.modal, undefined);
    assert.deepEqual(reading.effects, [{ t: 'reviewTarget', approval: APPROVALS[0] }]);
    const shown = update(reading.model, {
      t: 'targetState',
      approval: APPROVALS[0]!,
      view: { state: { schema: 'v7' }, hash: 'live-hash', changed: false },
    });
    assert.equal(shown.model.modal?.kind, 'confirm');
    assert.ok(shown.model.modal?.kind === 'confirm' && shown.model.modal.body.some((l) => l.includes('"schema": "v7"')));
    assert.deepEqual(press(shown.model, k('enter')).effects, [
      { t: 'decide', approval: APPROVALS[0], decision: 'approved', currentTargetStateHash: 'live-hash' },
    ]);
    // A state that changed is shown as such; one that cannot be read is never approved blind.
    const changed = update(reading.model, { t: 'targetState', approval: APPROVALS[0]!, view: { state: {}, hash: 'h2', changed: true } });
    assert.ok(changed.model.modal?.kind === 'confirm' && changed.model.modal.danger);
    const unreadable = update(reading.model, { t: 'targetState', approval: APPROVALS[0]!, view: undefined });
    assert.equal(unreadable.model.modal, undefined);
    assert.equal(unreadable.model.toast?.kind, 'error');
  });

  it('approves an unbound approval after showing it', () => {
    const asked = press(waiting(), k('down'), ch('a'));
    assert.equal(asked.model.modal?.kind, 'confirm');
    assert.deepEqual(press(asked.model, k('enter')).effects, [{ t: 'decide', approval: APPROVALS[1], decision: 'approved' }]);
  });

  it('rejects the second approval and reconciles an operation', () => {
    assert.deepEqual(press(waiting(), k('down'), ch('x'), k('enter')).effects, [{ t: 'decide', approval: APPROVALS[1], decision: 'rejected' }]);
    assert.deepEqual(press(waiting(), k('down'), k('down'), ch('a'), k('enter')).effects, [{ t: 'reconcile', opKey: OPERATIONS[0]!.opKey, status: 'CONFIRMED' }]);
    assert.deepEqual(press(waiting(), k('down'), k('down'), ch('x'), k('enter')).effects, [{ t: 'reconcile', opKey: OPERATIONS[0]!.opKey, status: 'REJECTED' }]);
  });

  it('sweeps UNKNOWN operations after confirming', () => {
    assert.deepEqual(press(waiting(), ch('s'), k('enter')).effects, [{ t: 'sweep' }]);
  });

  it('opens the waiting screen from home with a', () => {
    assert.equal(press(loaded(), ch('a')).model.screen, 'waiting');
  });

  it('says so when nothing waits', () => {
    const m = press(loaded({ screen: 'waiting', approvals: [], operations: [] }), ch('a')).model;
    assert.equal(m.modal, undefined);
    assert.match(m.toast?.text ?? '', /Nothing is waiting/);
  });
});

describe('releases and environments', () => {
  it('rolls back an active or canary release only', () => {
    const r = loaded({ screen: 'releases' });
    assert.deepEqual(press(r, ch('b'), k('enter')).effects, [{ t: 'rollback', name: 'triage' }]);
    const draft = press(r, k('down'), k('down'), ch('b')).model;
    assert.equal(draft.modal, undefined);
    assert.match(draft.toast?.text ?? '', /active or canary/);
  });

  it('selects an environment for the prompt with enter, and clears it with enter again', () => {
    const m = press(loaded({ screen: 'envs' }), k('enter')).model;
    assert.equal(m.envName, 'web-app');
    assert.equal(press(m, k('enter')).model.envName, undefined);
  });

  it('deletes an environment after confirming and saves the rest', () => {
    const r = press(loaded({ screen: 'envs' }), ch('d'), k('enter'));
    assert.deepEqual(r.effects, [{ t: 'saveEnvs', envs: [ENVS[1]] }]);
  });

  it('rolls back an applied refinement after confirming, and refuses one already reverted', () => {
    const r = loaded({ screen: 'refinements' });
    const asked = press(r, ch('b'));
    assert.equal(asked.model.modal?.kind, 'confirm');
    assert.equal(asked.model.modal?.kind === 'confirm' && asked.model.modal.danger, true);
    assert.deepEqual(asked.effects, []);
    assert.deepEqual(press(asked.model, k('enter')).effects, [{ t: 'rollbackRefinement', refinement: REFINEMENTS[0] }]);
    const reverted = press(r, k('down'), ch('b')).model;
    assert.equal(reverted.modal, undefined);
    assert.match(reverted.toast?.text ?? '', /already reverted/);
  });

  it('opens refinement detail modal on enter, loads uncached proposal diffs, and supports rollback from modal', () => {
    const r = loaded({ screen: 'refinements', proposals: {} });
    const openedNote = press(r, k('enter'));
    assert.deepEqual(openedNote.model.modal, { kind: 'refinement', refinementId: 'href_1', scroll: 0 });
    assert.deepEqual(openedNote.effects, []);
    const rbFromModal = press(openedNote.model, ch('b'));
    assert.equal(rbFromModal.model.modal?.kind, 'confirm');
    assert.deepEqual(press(rbFromModal.model, k('enter')).effects, [{ t: 'rollbackRefinement', refinement: REFINEMENTS[0] }]);

    const openedGlobal = press(r, k('down'), k('enter'));
    assert.deepEqual(openedGlobal.model.modal, { kind: 'refinement', refinementId: 'href_2', scroll: 0 });
    assert.deepEqual(openedGlobal.effects, [{ t: 'loadProposal', proposalId: 'prop_7' }]);
  });
});

describe('the prompt', () => {
  it('types, edits and sends a task with the default agent and no environment', () => {
    const r = press(loaded(), ch('i'), ...typed('fix it!'), k('backspace'), k('enter'));
    assert.deepEqual(r.effects, [{ t: 'createTask', prompt: 'fix it' }]);
    assert.equal(r.model.prompt.text, '');
    assert.equal(r.model.prompt.focused, false);
  });

  it('does not treat shortcut letters as shortcuts while typing', () => {
    const r = press(loaded(), ch('i'), ...typed('quit 3'));
    assert.equal(r.effects.length, 0);
    assert.equal(r.model.prompt.text, 'quit 3');
    assert.equal(r.model.screen, 'home');
  });

  it('launches in the chosen environment: its folder, agent, role and scope', () => {
    const r = press(loaded({ envName: 'web-app' }), ch('i'), ...typed('go'), k('enter'));
    assert.deepEqual(r.effects, [
      { t: 'createTask', prompt: 'go', agentDefId: 'agt_3', scopeId: 'scope-a', procedureInput: { session: { workspace: '/work/web-app' } } },
    ]);
    const scratch = press(loaded({ envName: 'scratch' }), ch('i'), ...typed('go'), k('enter'));
    assert.deepEqual(scratch.effects, [{ t: 'createTask', prompt: 'go', procedureInput: { session: { workspace: '/tmp/scratch', baseDir: 'src' } } }]);
  });

  it('lets an agent picked with [ ] win over the environment agent', () => {
    const picked = press(loaded({ envName: 'web-app' }), ch(']')).model;
    assert.equal(picked.agentDefId, 'agt_3');
    const r = press({ ...picked, agentDefId: 'agt_2' }, ch('i'), ...typed('x'), k('enter'));
    assert.equal((r.effects[0] as Extract<Effect, { t: 'createTask' }>).agentDefId, 'agt_2');
  });

  it('cycles through the newest version of each agent and back to the default', () => {
    assert.deepEqual(agentChoices(loaded()).map((d) => d.id), ['agt_3', 'agt_2']);
    let m = loaded();
    const seen: (string | undefined)[] = [];
    for (let i = 0; i < 3; i++) {
      m = press(m, ch(']')).model;
      seen.push(m.agentDefId);
    }
    assert.deepEqual(seen, ['agt_3', 'agt_2', undefined]);
    assert.equal(press(loaded(), ch('[')).model.agentDefId, 'agt_2');
    assert.match(press(loaded({ agentDefs: [] }), ch(']')).model.toast?.text ?? '', /No agent definitions/);
  });

  it('escape stops typing and keeps the text; an empty send just stops typing', () => {
    const m = press(loaded(), ch('i'), ...typed('abc'), k('escape')).model;
    assert.equal(m.prompt.focused, false);
    assert.equal(m.prompt.text, 'abc');
    assert.deepEqual(press(loaded(), ch('i'), k('enter')).effects, []);
  });
});

describe('forms', () => {
  it('creates an environment: validates, saves, and selects it when it is the first', () => {
    const empty = loaded({ envs: [], envName: undefined });
    let m = press(empty, ch('e')).model;
    assert.equal(m.modal?.kind, 'form');
    // Presses enter until the form saves (it closes) or complains (it shows an error).
    const submit = (s: Model) => {
      let r = { model: s, effects: [] as Effect[] };
      for (let i = 0; i < 10; i++) {
        const cur = r.model.modal;
        if (cur?.kind !== 'form' || cur.error !== undefined) break;
        const next = press(r.model, k('enter'));
        r = { model: next.model, effects: [...r.effects, ...next.effects] };
      }
      return r;
    };
    // Required fields first.
    assert.match((submit(m).model.modal as { error?: string }).error ?? '', /Name is required/);
    m = press(m, ...typed('my env!'), k('enter'), ...typed('/work/x')).model;
    assert.match(((submit(m).model.modal as { error?: string }).error) ?? '', /Name may use/);
    // Fix the name: go back to the first field and clear it.
    m = press(m, k('tab', { shift: true }), k('u', { ctrl: true }), ...typed('my-env'), k('enter')).model;
    const done = submit(m);
    assert.equal(done.model.modal, undefined);
    assert.deepEqual(done.effects, [{ t: 'saveEnvs', envs: [{ name: 'my-env', workspace: '/work/x' }] }]);
    assert.equal(done.model.envName, 'my-env');
  });

  it('refuses a duplicate environment name', () => {
    let m = press(loaded(), ch('e'), ...typed('web-app'), k('enter'), ...typed('/x')).model;
    m = press(m, k('enter'), k('enter'), k('enter'), k('enter'), k('enter')).model;
    assert.match((m.modal as { error?: string }).error ?? '', /already exists/);
  });

  it('creates an agent definition with tools and max steps', () => {
    let m = press(loaded(), ch('n')).model;
    m = press(m, ...typed('triage'), k('enter'), ...typed('Sort tickets.'), k('j', { ctrl: true }), ...typed('Be brief.'), k('enter'), ...typed('read, write ,'), k('enter'), ...typed('12')).model;
    const done = press(m, k('enter'));
    assert.equal(done.model.modal, undefined);
    assert.deepEqual(done.effects, [{ t: 'registerAgent', name: 'triage', instructions: 'Sort tickets.\nBe brief.', toolAllowlist: ['read', 'write'], maxSteps: 12 }]);
  });

  it('rejects a bad max steps value and escape closes the form', () => {
    let m = press(loaded(), ch('n'), ...typed('a'), k('enter'), ...typed('b'), k('enter'), k('enter'), ...typed('0')).model;
    m = press(m, k('enter')).model;
    assert.match((m.modal as { error?: string }).error ?? '', /Max steps/);
    assert.equal(press(m, k('escape')).model.modal, undefined);
  });
});

describe('the palette', () => {
  it('opens with ctrl+p, filters, and runs the chosen command', () => {
    const m = press(loaded(), k('p', { ctrl: true }), ...typed('kil')).model;
    assert.equal(m.modal?.kind, 'palette');
    assert.deepEqual(filterCommands('kil').map((c) => c.id), ['kill']);
    const r = press(m, k('enter'));
    assert.equal(r.model.modal?.kind, 'confirm');
    assert.equal(press(loaded(), k('p', { ctrl: true }), ...typed('go to wait'), k('enter')).model.screen, 'waiting');
  });

  it('does not match a command that is not there, and closes on enter', () => {
    assert.equal(filterCommands('zzz').length, 0);
    assert.equal(press(loaded(), k('p', { ctrl: true }), ...typed('zzz'), k('enter')).model.modal, undefined);
  });

  it('works from inside the prompt too', () => {
    const m = press(loaded(), ch('i'), k('p', { ctrl: true })).model;
    assert.equal(m.modal?.kind, 'palette');
    assert.equal(m.prompt.focused, false);
  });
});

describe('the task dialog', () => {
  it('opens on enter, asks for the sub-agent tree, scrolls, and closes', () => {
    const r = press(loaded(), k('enter'));
    assert.deepEqual(r.model.modal, { kind: 'task', taskId: 'task_4', scroll: 0 });
    assert.deepEqual(r.effects, [{ t: 'loadTree', taskId: 'task_4' }]);
    assert.equal((press(r.model, k('down'), k('down')).model.modal as { scroll: number }).scroll, 2);
    assert.equal((press(r.model, k('up')).model.modal as { scroll: number }).scroll, 0);
    assert.equal(press(r.model, k('escape')).model.modal, undefined);
  });
});

describe('messages', () => {
  const run = (m: Model, msg: Msg) => update(m, msg);

  it('keeps the newest events in a ring and asks for a refresh only when something changed', () => {
    let m = loaded();
    const base = { occurredAt: '2026-11-30T12:00:00Z', source: 's' };
    const a = run(m, { t: 'event', event: { seq: 1, type: 'task.changed', taskId: 't', payload: { status: 'running' }, ...base } });
    assert.deepEqual(a.effects, [{ t: 'refresh' }]);
    assert.equal(a.model.events[0]?.text, 'status=running');
    assert.deepEqual(run(m, { t: 'event', event: { seq: 2, type: 'harness.refined', ...base } }).effects, [{ t: 'refresh' }]);
    assert.deepEqual(run(m, { t: 'event', event: { seq: 3, type: 'model.called', ...base } }).effects, []);
    for (let i = 0; i < EVENT_RING + 20; i++) m = run(m, { t: 'event', event: { seq: i, type: 'model.called', ...base } }).model;
    assert.equal(m.events.length, EVENT_RING);
    assert.equal(m.events.at(-1)?.seq, EVENT_RING + 19);
  });

  it('keeps the reading position when scrolled up, and leaves follow mode', () => {
    let m = loaded({ screen: 'events', followEvents: true });
    const base = { occurredAt: '2026-11-30T12:00:00Z', source: 's', type: 'model.called' };
    for (let i = 0; i < 10; i++) m = run(m, { t: 'event', event: { seq: i, ...base } }).model;
    m = press(m, k('up'), k('up')).model;
    assert.equal(m.followEvents, false);
    assert.equal(m.eventScroll, 2);
    m = run(m, { t: 'event', event: { seq: 11, ...base } }).model;
    assert.equal(m.eventScroll, 3, 'the view stays on the same lines as new ones arrive');
    assert.equal(press(m, ch('f')).model.followEvents, true);
    assert.equal(press(m, ch('f')).model.eventScroll, 0);
  });

  it('clamps selections when data shrinks and drops an agent that is gone', () => {
    const m = loaded({ sel: { home: 5, agents: 5, waiting: 2, releases: 2, envs: 1, events: 0, refinements: 1 }, agentDefId: 'agt_3' });
    const r = run(m, { t: 'data', patch: { tasks: [], approvals: [], operations: [], releases: [], agentDefs: [], refinements: [] } }).model;
    assert.deepEqual(r.sel, { home: 0, agents: 0, waiting: 0, releases: 0, envs: 1, events: 0, refinements: 0 });
    assert.equal(r.agentDefId, undefined);
  });

  it('shows a load error once, on the first load only', () => {
    const first = run(loaded({ loadedOnce: false }), { t: 'data', patch: {}, errors: ['Releases: forbidden'] }).model;
    assert.equal(first.toast?.text, 'Releases: forbidden');
    const later = run(loaded(), { t: 'data', patch: {}, errors: ['Releases: forbidden'] }).model;
    assert.equal(later.toast, undefined);
  });

  it('expires a toast after a few seconds', () => {
    const m = run(loaded(), { t: 'toast', text: 'hi', kind: 'ok' }).model;
    assert.equal(run(m, { t: 'tick', nowMs: NOW + 1000 }).model.toast?.text, 'hi');
    assert.equal(run(m, { t: 'tick', nowMs: NOW + 5000 }).model.toast, undefined);
  });

  it('forgets an environment that was removed elsewhere', () => {
    const m = run(loaded({ envName: 'web-app' }), { t: 'envs', envs: [ENVS[1]!] }).model;
    assert.equal(m.envName, undefined);
    assert.equal(m.envs.length, 1);
  });

  it('records process output as log lines', () => {
    const m = run(loaded(), { t: 'log', text: 'worker tick failed' }).model;
    assert.deepEqual([m.events.at(-1)?.type, m.events.at(-1)?.text], ['log', 'worker tick failed']);
  });
});

describe('editText', () => {
  it('inserts, deletes and moves by code point', () => {
    assert.deepEqual(editText('ab', 1, ch('X')), { text: 'aXb', cursor: 2 });
    assert.deepEqual(editText('a😀b', 2, k('backspace')), { text: 'ab', cursor: 1 });
    assert.deepEqual(editText('abc', 3, k('left')), { text: 'abc', cursor: 2 });
    assert.deepEqual(editText('abc', 1, k('delete')), { text: 'ac', cursor: 1 });
    assert.deepEqual(editText('abc', 1, k('end')), { text: 'abc', cursor: 3 });
  });

  it('deletes words and lines', () => {
    assert.deepEqual(editText('one two three', 13, k('w', { ctrl: true })), { text: 'one two ', cursor: 8 });
    assert.deepEqual(editText('one two', 7, k('u', { ctrl: true })), { text: '', cursor: 0 });
    assert.deepEqual(editText('one two', 3, k('k', { ctrl: true })), { text: 'one', cursor: 3 });
    assert.deepEqual(editText('one two three', 13, k('left', { ctrl: true })), { text: 'one two three', cursor: 8 });
  });

  it('flattens a pasted newline in a single-line field and keeps it in a multi-line one', () => {
    assert.deepEqual(editText('', 0, { name: 'paste', text: 'a\nb\x1bc' }), { text: 'a bc', cursor: 4 });
    assert.deepEqual(editText('', 0, { name: 'paste', text: 'a\nb' }, true), { text: 'a\nb', cursor: 3 });
    assert.equal(editText('', 0, k('enter')), undefined);
  });
});
