import { isChar, type Key } from '@neusym/lib-tui-primitives';
import type { AgentDefRow } from '@neusym/lib-server-protocol';
import {
  EVENT_RING,
  SCREENS,
  initialModel,
  sortedTasks,
  toEventLine,
  waitingRows,
  type Effect,
  type Environment,
  type FormField,
  type FormKind,
  type Model,
  type Modal,
  type Msg,
  type ScreenId,
} from './model.js';

export interface Update {
  readonly model: Model;
  readonly effects: readonly Effect[];
}

const same = (model: Model): Update => ({ model, effects: [] });

const TOAST_MS = 4500;
const OPEN_STATUSES = ['queued', 'running', 'waiting', 'reconciling'];
/** Event types that mean something on screen changed and the data should be re-read. */
const REFRESH_EVENT = /^(task|approval|operation|release|kill_switch|budget|signal|plan|guard|delegation|harness)\b/;

export function listLength(m: Model, screen: ScreenId): number {
  switch (screen) {
    case 'home':
    case 'agents':
      return m.tasks.length;
    case 'waiting':
      return m.approvals.length + m.operations.length;
    case 'releases':
      return m.releases.length;
    case 'envs':
      return m.envs.length;
    case 'events':
      return m.events.length;
    case 'refinements':
      return m.refinements.length;
  }
}

function clamp(n: number, len: number): number {
  return Math.max(0, Math.min(Math.max(0, len - 1), n));
}

function withSel(m: Model, screen: ScreenId, idx: number): Model {
  return { ...m, sel: { ...m.sel, [screen]: clamp(idx, listLength(m, screen)) } };
}

function clampAll(m: Model): Model {
  const sel = { ...m.sel };
  for (const s of SCREENS) sel[s.id] = clamp(sel[s.id], listLength(m, s.id));
  return { ...m, sel };
}

export function toast(m: Model, text: string, kind: 'info' | 'ok' | 'error' = 'info'): Model {
  return { ...m, toast: { text, kind, atMs: m.nowMs } };
}

/** The newest version of each agent definition name, the ones a person picks between. */
export function agentChoices(m: Model): readonly AgentDefRow[] {
  const best = new Map<string, AgentDefRow>();
  for (const d of m.agentDefs) {
    const cur = best.get(d.name);
    if (cur === undefined || d.version > cur.version) best.set(d.name, d);
  }
  return [...best.values()].sort((a, b) => (a.name < b.name ? -1 : 1));
}

export function selectedTask(m: Model, screen: ScreenId = m.screen) {
  return sortedTasks(m)[m.sel[screen]];
}

// ---------------------------------------------------------------------------------------------
// Text editing (prompt box and form fields)
// ---------------------------------------------------------------------------------------------

export interface Edited {
  readonly text: string;
  readonly cursor: number;
}

/** Applies an editing key to `text` at `cursor` (in code points); undefined when the key is not an edit. */
export function editText(text: string, cursor: number, key: Key, multiline = false): Edited | undefined {
  const chars = [...text];
  const cur = Math.min(Math.max(0, cursor), chars.length);
  const set = (next: string[], at: number): Edited => ({ text: next.join(''), cursor: at });
  if (key.name === 'text' && key.text !== undefined && key.alt !== true) {
    const ins = [...key.text];
    return set([...chars.slice(0, cur), ...ins, ...chars.slice(cur)], cur + ins.length);
  }
  if (key.name === 'paste' && key.text !== undefined) {
    const raw = multiline ? key.text : key.text.replace(/\n/g, ' ');
    const ins = [...raw.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '')];
    return set([...chars.slice(0, cur), ...ins, ...chars.slice(cur)], cur + ins.length);
  }
  if (key.name === 'j' && key.ctrl === true && multiline) return set([...chars.slice(0, cur), '\n', ...chars.slice(cur)], cur + 1);
  if (key.name === 'backspace') return cur === 0 ? { text, cursor: cur } : set([...chars.slice(0, cur - 1), ...chars.slice(cur)], cur - 1);
  if (key.name === 'delete' || (key.name === 'd' && key.ctrl === true)) return cur >= chars.length ? { text, cursor: cur } : set([...chars.slice(0, cur), ...chars.slice(cur + 1)], cur);
  if (key.name === 'left' && key.ctrl !== true && key.alt !== true) return { text, cursor: Math.max(0, cur - 1) };
  if (key.name === 'right' && key.ctrl !== true && key.alt !== true) return { text, cursor: Math.min(chars.length, cur + 1) };
  if (key.name === 'home' || (key.name === 'a' && key.ctrl === true)) return { text, cursor: 0 };
  if (key.name === 'end' || (key.name === 'e' && key.ctrl === true)) return { text, cursor: chars.length };
  if (key.name === 'u' && key.ctrl === true) return set(chars.slice(cur), 0);
  if (key.name === 'k' && key.ctrl === true) return set(chars.slice(0, cur), cur);
  if ((key.name === 'w' && key.ctrl === true) || (key.name === 'backspace' && key.alt === true)) {
    let i = cur;
    while (i > 0 && /\s/.test(chars[i - 1]!)) i--;
    while (i > 0 && !/\s/.test(chars[i - 1]!)) i--;
    return set([...chars.slice(0, i), ...chars.slice(cur)], i);
  }
  if ((key.name === 'left' && (key.ctrl === true || key.alt === true)) || (key.name === 'b' && key.alt === true)) {
    let i = cur;
    while (i > 0 && /\s/.test(chars[i - 1]!)) i--;
    while (i > 0 && !/\s/.test(chars[i - 1]!)) i--;
    return { text, cursor: i };
  }
  if ((key.name === 'right' && (key.ctrl === true || key.alt === true)) || (key.name === 'f' && key.alt === true)) {
    let i = cur;
    while (i < chars.length && /\s/.test(chars[i]!)) i++;
    while (i < chars.length && !/\s/.test(chars[i]!)) i++;
    return { text, cursor: i };
  }
  return undefined;
}

// ---------------------------------------------------------------------------------------------
// Forms
// ---------------------------------------------------------------------------------------------

const field = (id: string, label: string, hint: string, required = false): FormField => ({ id, label, value: '', cursor: 0, hint, ...(required ? { required } : {}) });

export function openForm(m: Model, form: FormKind): Model {
  const modal: Modal =
    form === 'new-agent'
      ? {
          kind: 'form',
          form,
          title: 'New agent definition',
          focus: 0,
          fields: [
            field('name', 'Name', 'for example: triage', true),
            field('instructions', 'Instructions', 'what this agent does (ctrl+j adds a line)', true),
            field('toolAllowlist', 'Tools', 'comma-separated tool names; empty = the workspace default'),
            field('maxSteps', 'Max steps', 'a whole number; empty = the default'),
          ],
        }
      : {
          kind: 'form',
          form,
          title: 'New environment',
          focus: 0,
          fields: [
            field('name', 'Name', 'letters, digits, . _ -', true),
            field('workspace', 'Folder', 'host folder the agent session starts from', true),
            field('baseDir', 'Base dir', 'a sub-folder inside it; empty = the folder itself'),
            field('agentDefId', 'Agent', 'agent definition id; empty = the default'),
            field('workerRole', 'Worker role', 'empty = any worker'),
            field('scopeId', 'Budget scope', 'charges spending here; operators only'),
          ],
        };
  return { ...m, modal, prompt: { ...m.prompt, focused: false } };
}

function formValue(fields: readonly FormField[], id: string): string {
  return (fields.find((f) => f.id === id)?.value ?? '').trim();
}

const ENV_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;

function submitForm(m: Model, modal: Extract<Modal, { kind: 'form' }>): Update {
  const fail = (error: string): Update => same({ ...m, modal: { ...modal, error } });
  for (const f of modal.fields) {
    if (f.required === true && f.value.trim().length === 0) {
      return same({ ...m, modal: { ...modal, error: `${f.label} is required.`, focus: modal.fields.indexOf(f) } });
    }
  }
  if (modal.form === 'new-agent') {
    const maxRaw = formValue(modal.fields, 'maxSteps');
    if (maxRaw.length > 0 && !/^[1-9]\d{0,5}$/.test(maxRaw)) return fail('Max steps must be a positive whole number.');
    const tools = formValue(modal.fields, 'toolAllowlist')
      .split(',')
      .map((t) => t.trim())
      .filter((t) => t.length > 0);
    const instructions = modal.fields.find((f) => f.id === 'instructions')!.value.trim();
    return {
      model: { ...m, modal: undefined },
      effects: [
        {
          t: 'registerAgent',
          name: formValue(modal.fields, 'name'),
          instructions,
          ...(tools.length > 0 ? { toolAllowlist: tools } : {}),
          ...(maxRaw.length > 0 ? { maxSteps: Number(maxRaw) } : {}),
        },
      ],
    };
  }
  const name = formValue(modal.fields, 'name');
  if (!ENV_NAME_RE.test(name)) return fail('Name may use letters, digits, ".", "_" and "-" (up to 40, starting with a letter or digit).');
  if (m.envs.some((e) => e.name === name)) return fail(`An environment named "${name}" already exists.`);
  const opt = (id: string): string | undefined => {
    const v = formValue(modal.fields, id);
    return v.length > 0 ? v : undefined;
  };
  const env: Environment = {
    name,
    workspace: formValue(modal.fields, 'workspace'),
    ...(opt('baseDir') !== undefined ? { baseDir: opt('baseDir')! } : {}),
    ...(opt('agentDefId') !== undefined ? { agentDefId: opt('agentDefId')! } : {}),
    ...(opt('workerRole') !== undefined ? { workerRole: opt('workerRole')! } : {}),
    ...(opt('scopeId') !== undefined ? { scopeId: opt('scopeId')! } : {}),
  };
  const envs = [...m.envs, env];
  return {
    model: toast({ ...m, modal: undefined, envs, envName: m.envName ?? name }, `Environment "${name}" created.`, 'ok'),
    effects: [{ t: 'saveEnvs', envs }],
  };
}

function formKey(m: Model, modal: Extract<Modal, { kind: 'form' }>, key: Key): Update {
  const n = modal.fields.length;
  const go = (focus: number): Update => same({ ...m, modal: { ...modal, focus: ((focus % n) + n) % n } });
  if (key.name === 'escape') return same({ ...m, modal: undefined });
  if (key.name === 'tab') return go(modal.focus + (key.shift === true ? -1 : 1));
  if (key.name === 'down') return go(modal.focus + 1);
  if (key.name === 'up') return go(modal.focus - 1);
  if (key.name === 'enter') return modal.focus >= n - 1 ? submitForm(m, modal) : go(modal.focus + 1);
  const f = modal.fields[modal.focus]!;
  const edited = editText(f.value, f.cursor, key, f.id === 'instructions');
  if (edited === undefined) return same(m);
  const fields = modal.fields.map((x, i) => (i === modal.focus ? { ...x, value: edited.text, cursor: edited.cursor } : x));
  const { error: _drop, ...rest } = modal;
  return same({ ...m, modal: { ...rest, fields } });
}

// ---------------------------------------------------------------------------------------------
// Commands (shared by keys and the palette)
// ---------------------------------------------------------------------------------------------

export interface Command {
  readonly id: string;
  readonly label: string;
  readonly keys: string;
}

export const COMMANDS: readonly Command[] = [
  ...SCREENS.map((s, i) => ({ id: `go:${s.id}`, label: `Go to ${s.label}`, keys: String(i + 1) })),
  { id: 'ask', label: 'Ask an agent', keys: 'i' },
  { id: 'new-agent', label: 'New agent definition', keys: 'n' },
  { id: 'new-env', label: 'New environment', keys: 'e' },
  { id: 'kill', label: 'Toggle kill switch', keys: 'k' },
  { id: 'cancel', label: 'Cancel the selected task', keys: 'c' },
  { id: 'trace', label: 'Inspect selected run trace', keys: 't' },
  { id: 'sweep', label: 'Sweep UNKNOWN operations', keys: 's' },
  { id: 'refresh', label: 'Refresh now', keys: 'r' },
  { id: 'follow', label: 'Follow live events on/off', keys: 'f' },
  { id: 'help', label: 'Show keys', keys: '?' },
  { id: 'quit', label: 'Quit', keys: 'q' },
];

export function filterCommands(query: string): readonly Command[] {
  const q = query.trim().toLowerCase();
  if (q.length === 0) return COMMANDS;
  return COMMANDS.filter((c) => {
    const hay = c.label.toLowerCase();
    let at = 0;
    for (const ch of q) {
      at = hay.indexOf(ch, at);
      if (at < 0) return false;
      at += 1;
    }
    return true;
  });
}

function confirm(m: Model, title: string, body: readonly string[], effects: readonly Effect[], danger: boolean): Update {
  return same({ ...m, modal: { kind: 'confirm', title, body, danger, effects } });
}

function runCommand(m: Model, id: string): Update {
  if (id.startsWith('go:')) return same({ ...m, screen: id.slice(3) as ScreenId, modal: undefined });
  switch (id) {
    case 'ask':
      return same({ ...m, modal: undefined, prompt: { ...m.prompt, focused: true } });
    case 'new-agent':
      return same(openForm({ ...m, modal: undefined }, 'new-agent'));
    case 'new-env':
      return same(openForm({ ...m, modal: undefined }, 'new-env'));
    case 'kill': {
      if (m.killSwitch === undefined) return same(toast({ ...m, modal: undefined }, 'The kill switch is not available on this server.', 'error'));
      const enable = !m.killSwitch;
      return confirm(
        m,
        enable ? 'Turn the kill switch ON?' : 'Turn the kill switch off?',
        enable ? ['Every write is halted until you turn it off again.'] : ['Agents may write again.'],
        [{ t: 'killSwitch', enabled: enable }],
        enable
      );
    }
    case 'cancel': {
      const t = selectedTask(m, m.screen === 'agents' ? 'agents' : 'home');
      if (t === undefined) return same(toast({ ...m, modal: undefined }, 'No task selected.', 'error'));
      if (!OPEN_STATUSES.includes(t.status)) return same(toast({ ...m, modal: undefined }, 'That task has already finished.', 'info'));
      return confirm(m, 'Cancel this task?', [t.prompt.slice(0, 200), `status: ${t.status}`], [{ t: 'cancelTask', id: t.id }], true);
    }
    case 'trace': {
      const t = selectedTask(m, m.screen === 'agents' ? 'agents' : 'home');
      if (t === undefined) return same(toast({ ...m, modal: undefined }, 'No task selected.', 'error'));
      if (t.activeRunId === undefined) return same(toast({ ...m, modal: undefined }, 'That task has no recorded run yet.', 'info'));
      return {
        model: { ...m, modal: { kind: 'trace', runId: t.activeRunId, scroll: 0 } },
        effects: [{ t: 'loadTrace', runId: t.activeRunId }],
      };
    }
    case 'sweep':
      return confirm(m, 'Sweep UNKNOWN operations?', ['Probes every UNKNOWN operation and settles those it can verify.'], [{ t: 'sweep' }], false);
    case 'refresh':
      return { model: toast({ ...m, modal: undefined }, 'Refreshing…'), effects: [{ t: 'refresh' }] };
    case 'follow':
      return same({ ...m, modal: undefined, followEvents: !m.followEvents, eventScroll: 0 });
    case 'help':
      return same({ ...m, modal: { kind: 'help' } });
    case 'quit':
      return { model: m, effects: [{ t: 'quit' }] };
  }
  return same({ ...m, modal: undefined });
}

// ---------------------------------------------------------------------------------------------
// Keys
// ---------------------------------------------------------------------------------------------

function promptSubmit(m: Model): Update {
  const text = m.prompt.text.trim();
  if (text.length === 0) return same({ ...m, prompt: { ...m.prompt, focused: false } });
  const env = m.envs.find((e) => e.name === m.envName);
  const agentDefId = m.agentDefId ?? env?.agentDefId;
  const model = toast({ ...m, prompt: { text: '', cursor: 0, focused: false } }, `Starting${env !== undefined ? ` in ${env.name}` : ''}…`);
  return {
    model,
    effects: [
      {
        t: 'createTask',
        prompt: text,
        ...(agentDefId !== undefined ? { agentDefId } : {}),
        ...(env?.workerRole !== undefined ? { workerRole: env.workerRole } : {}),
        ...(env?.scopeId !== undefined ? { scopeId: env.scopeId } : {}),
        ...(env !== undefined ? { procedureInput: { session: { workspace: env.workspace, ...(env.baseDir !== undefined ? { baseDir: env.baseDir } : {}) } } } : {}),
      },
    ],
  };
}

function promptKey(m: Model, key: Key): Update {
  if (key.name === 'escape') return same({ ...m, prompt: { ...m.prompt, focused: false } });
  if (key.name === 'enter') return promptSubmit(m);
  if (key.name === 'p' && key.ctrl === true) return same({ ...m, prompt: { ...m.prompt, focused: false }, modal: { kind: 'palette', query: '', index: 0 } });
  const edited = editText(m.prompt.text, m.prompt.cursor, key);
  if (edited === undefined) return same(m);
  return same({ ...m, prompt: { ...m.prompt, text: edited.text, cursor: edited.cursor } });
}

function modalKey(m: Model, modal: Modal, key: Key): Update {
  switch (modal.kind) {
    case 'confirm':
      if (key.name === 'enter' || isChar(key, 'y')) return { model: { ...m, modal: undefined }, effects: modal.effects };
      if (key.name === 'escape' || isChar(key, 'n') || isChar(key, 'q')) return same({ ...m, modal: undefined });
      return same(m);
    case 'help':
      return key.name === 'escape' || key.name === 'enter' || isChar(key, 'q') || isChar(key, '?') ? same({ ...m, modal: undefined }) : same(m);
    case 'form':
      return formKey(m, modal, key);
    case 'task':
      if (key.name === 'escape' || key.name === 'enter' || isChar(key, 'q')) return same({ ...m, modal: undefined });
      if (key.name === 'up' || key.name === 'wheelup') return same({ ...m, modal: { ...modal, scroll: Math.max(0, modal.scroll - 1) } });
      if (key.name === 'down' || key.name === 'wheeldown') return same({ ...m, modal: { ...modal, scroll: modal.scroll + 1 } });
      if (key.name === 'pageup') return same({ ...m, modal: { ...modal, scroll: Math.max(0, modal.scroll - 10) } });
      if (key.name === 'pagedown') return same({ ...m, modal: { ...modal, scroll: modal.scroll + 10 } });
      if (isChar(key, 'c')) return runCommand({ ...m, modal: undefined, screen: m.screen }, 'cancel');
      if (isChar(key, 't')) {
        const task = m.tasks.find((x) => x.id === modal.taskId);
        if (task?.activeRunId === undefined) {
          return same(toast(m, 'That task has no recorded run yet.', 'info'));
        }
        return {
          model: { ...m, modal: { kind: 'trace', runId: task.activeRunId, scroll: 0 } },
          effects: [{ t: 'loadTrace', runId: task.activeRunId }],
        };
      }
      return same(m);
    case 'trace':
      if (key.name === 'escape' || key.name === 'enter' || isChar(key, 'q')) return same({ ...m, modal: undefined });
      if (key.name === 'up' || key.name === 'wheelup') return same({ ...m, modal: { ...modal, scroll: Math.max(0, modal.scroll - 1) } });
      if (key.name === 'down' || key.name === 'wheeldown') return same({ ...m, modal: { ...modal, scroll: modal.scroll + 1 } });
      if (key.name === 'pageup') return same({ ...m, modal: { ...modal, scroll: Math.max(0, modal.scroll - 10) } });
      if (key.name === 'pagedown') return same({ ...m, modal: { ...modal, scroll: modal.scroll + 10 } });
      return same(m);
    case 'refinement': {
      if (key.name === 'escape' || key.name === 'enter' || isChar(key, 'q')) return same({ ...m, modal: undefined });
      if (key.name === 'up' || key.name === 'wheelup') return same({ ...m, modal: { ...modal, scroll: Math.max(0, modal.scroll - 1) } });
      if (key.name === 'down' || key.name === 'wheeldown') return same({ ...m, modal: { ...modal, scroll: modal.scroll + 1 } });
      if (key.name === 'pageup') return same({ ...m, modal: { ...modal, scroll: Math.max(0, modal.scroll - 10) } });
      if (key.name === 'pagedown') return same({ ...m, modal: { ...modal, scroll: modal.scroll + 10 } });
      if (isChar(key, 'b')) {
        const ref = m.refinements.find((r) => r.id === modal.refinementId);
        if (ref === undefined) return same({ ...m, modal: undefined });
        if (ref.status !== 'applied' && ref.status !== 'proposed' && ref.status !== 'queued') {
          return same(toast(m, `Refinement ${ref.id} is already ${ref.status}.`, 'info'));
        }
        const note = ref.noteId !== undefined ? m.promptNotes.find((n) => n.id === ref.noteId) : undefined;
        const target = `${ref.scope} · ${ref.layer}:${ref.targetKey}`;
        const artifact = ref.noteId ?? ref.releaseId ?? ref.proposalId ?? ref.afterRef;
        return confirm(
          { ...m, modal: undefined },
          `Roll back refinement ${ref.id}?`,
          [
            target,
            ...(artifact !== undefined ? [`artifact: ${artifact}`] : []),
            ...(note !== undefined ? [`note: ${note.content.slice(0, 140)}`] : []),
            ref.triggerEvidence.reason.slice(0, 160),
          ],
          [{ t: 'rollbackRefinement', refinement: ref }],
          true
        );
      }
      return same(m);
    }
    case 'palette': {
      const items = filterCommands(modal.query);
      if (key.name === 'escape') return same({ ...m, modal: undefined });
      if (key.name === 'up') return same({ ...m, modal: { ...modal, index: Math.max(0, modal.index - 1) } });
      if (key.name === 'down') return same({ ...m, modal: { ...modal, index: Math.min(items.length - 1, modal.index + 1) } });
      if (key.name === 'enter') {
        const chosen = items[Math.min(modal.index, items.length - 1)];
        return chosen === undefined ? same({ ...m, modal: undefined }) : runCommand({ ...m, modal: undefined }, chosen.id);
      }
      const edited = editText(modal.query, [...modal.query].length, key);
      if (edited === undefined) return same(m);
      return same({ ...m, modal: { ...modal, query: edited.text, index: 0 } });
    }
  }
}

function move(m: Model, delta: number): Model {
  if (m.screen === 'events') {
    // eventScroll counts lines back from the newest; scrolling up leaves follow mode.
    const scroll = Math.max(0, Math.min(Math.max(0, m.events.length - 1), m.eventScroll - delta));
    return { ...m, eventScroll: scroll, followEvents: scroll === 0 ? m.followEvents : false };
  }
  return withSel(m, m.screen, m.sel[m.screen] + delta);
}

function cycleAgent(m: Model, dir: 1 | -1): Update {
  const choices = agentChoices(m);
  if (choices.length === 0) return same(toast(m, 'No agent definitions yet. Press n to create one.', 'info'));
  const ids: (string | undefined)[] = [undefined, ...choices.map((c) => c.id)];
  const at = ids.indexOf(m.agentDefId);
  const next = ids[(at + dir + ids.length) % ids.length];
  const label = next === undefined ? 'the default agent' : (choices.find((c) => c.id === next)?.name ?? next);
  return same(toast({ ...m, agentDefId: next }, `Prompt runs ${label}.`));
}

function normalKey(m: Model, key: Key): Update {
  if (key.name === 'p' && key.ctrl === true) return same({ ...m, modal: { kind: 'palette', query: '', index: 0 } });
  if (key.name === 'tab') {
    const i = SCREENS.findIndex((s) => s.id === m.screen);
    return same({ ...m, screen: SCREENS[(i + (key.shift === true ? SCREENS.length - 1 : 1)) % SCREENS.length]!.id });
  }
  if (key.name === 'up' || key.name === 'wheelup') return same(move(m, -1));
  if (key.name === 'down' || key.name === 'wheeldown') return same(move(m, 1));
  if (key.name === 'pageup') return same(move(m, -8));
  if (key.name === 'pagedown') return same(move(m, 8));
  if (key.name === 'home') return same(m.screen === 'events' ? { ...m, eventScroll: Math.max(0, m.events.length - 1), followEvents: false } : withSel(m, m.screen, 0));
  if (key.name === 'end') return same(m.screen === 'events' ? { ...m, eventScroll: 0 } : withSel(m, m.screen, Number.MAX_SAFE_INTEGER));
  if (key.name === 'enter') {
    if (m.screen === 'home' || m.screen === 'agents') {
      const t = selectedTask(m);
      if (t === undefined) return same(m);
      return { model: { ...m, modal: { kind: 'task', taskId: t.id, scroll: 0 } }, effects: [{ t: 'loadTree', taskId: t.id }] };
    }
    if (m.screen === 'envs') {
      const e = m.envs[m.sel.envs];
      if (e === undefined) return same(m);
      const next = m.envName === e.name ? undefined : e.name;
      return same(toast({ ...m, envName: next }, next === undefined ? 'Prompt runs without an environment.' : `Prompt launches in ${e.name}.`));
    }
    if (m.screen === 'refinements') {
      const ref = m.refinements[m.sel.refinements];
      if (ref === undefined) return same(m);
      const effects: Effect[] =
        ref.proposalId !== undefined && m.proposals[ref.proposalId] === undefined
          ? [{ t: 'loadProposal', proposalId: ref.proposalId }]
          : [];
      return { model: { ...m, modal: { kind: 'refinement', refinementId: ref.id, scroll: 0 } }, effects };
    }
    return same(m);
  }
  if (key.name !== 'text' || key.text === undefined || key.alt === true) return same(m);
  const ch = key.text;
  const digit = Number(ch);
  if (ch.length === 1 && digit >= 1 && digit <= SCREENS.length) return same({ ...m, screen: SCREENS[digit - 1]!.id });
  switch (ch) {
    case 'q':
      return { model: m, effects: [{ t: 'quit' }] };
    case '?':
      return runCommand(m, 'help');
    case 'i':
    case '/':
      return runCommand(m, 'ask');
    case 'r':
      return runCommand(m, 'refresh');
    case 'k':
      return runCommand(m, 'kill');
    case 'e':
      return runCommand(m, 'new-env');
    case 'n':
      return runCommand(m, 'new-agent');
    case 'f':
      return m.screen === 'events' ? runCommand(m, 'follow') : same(m);
    case 'c':
      return m.screen === 'home' || m.screen === 'agents' ? runCommand(m, 'cancel') : same(m);
    case 't':
      return m.screen === 'home' || m.screen === 'agents' ? runCommand(m, 'trace') : same(m);
    case 's':
      return m.screen === 'waiting' || m.screen === 'home' ? runCommand(m, 'sweep') : same(m);
    case '[':
      return cycleAgent(m, -1);
    case ']':
      return cycleAgent(m, 1);
    case 'g':
      return same(withSel(m, m.screen, 0));
    case 'G':
      return same(withSel(m, m.screen, Number.MAX_SAFE_INTEGER));
    case 'a':
    case 'x': {
      if (m.screen === 'home' && ch === 'a') return same({ ...m, screen: 'waiting' });
      if (m.screen !== 'waiting') return same(m);
      const row = waitingRows(m)[m.sel.waiting];
      if (row === undefined) return same(toast(m, 'Nothing is waiting on you.', 'info'));
      if (row.kind === 'approval') {
        const a = row.approval;
        const decision = ch === 'a' ? 'approved' : 'rejected';
        // An approval bound to its target's state is approved for the state the person sees now:
        // read it first, and confirm with it on screen (the `targetState` message).
        if (decision === 'approved' && a.targetStateHash !== undefined) {
          return { model: toast(m, `Reading the current state of what ${a.toolName} would change…`, 'info'), effects: [{ t: 'reviewTarget', approval: a }] };
        }
        const args = a.args !== undefined ? JSON.stringify(a.args).slice(0, 300) : '';
        return confirm(
          m,
          `${decision === 'approved' ? 'Approve' : 'Reject'} ${a.toolName}?`,
          [args, a.targetStateHash !== undefined ? 'bound to the current target state' : '', `requires ${a.requiredApprovers ?? 1} approver(s)`].filter((l) => l.length > 0),
          [{ t: 'decide', approval: a, decision }],
          false
        );
      }
      const o = row.operation;
      const status = ch === 'a' ? 'CONFIRMED' : 'REJECTED';
      return confirm(
        m,
        `Mark ${o.toolName} ${status.toLowerCase()}?`,
        ['Check the external system first: this settles an operation whose outcome the system could not tell.', `op: ${o.opKey}`],
        [{ t: 'reconcile', opKey: o.opKey, status }],
        status === 'CONFIRMED'
      );
    }
    case 'b': {
      if (m.screen === 'releases') {
        const r = m.releases[m.sel.releases];
        if (r === undefined) return same(m);
        if (r.state !== 'active' && r.state !== 'canary') return same(toast(m, 'Only active or canary releases can be rolled back.', 'info'));
        return confirm(m, `Roll back ${r.name}?`, [`${r.name}@v${r.version} is ${r.state}.`], [{ t: 'rollback', name: r.name }], true);
      }
      if (m.screen === 'refinements') {
        const ref = m.refinements[m.sel.refinements];
        if (ref === undefined) return same(m);
        if (ref.status !== 'applied' && ref.status !== 'proposed' && ref.status !== 'queued') {
          return same(toast(m, `Refinement ${ref.id} is already ${ref.status}.`, 'info'));
        }
        const note = ref.noteId !== undefined ? m.promptNotes.find((n) => n.id === ref.noteId) : undefined;
        const target = `${ref.scope} · ${ref.layer}:${ref.targetKey}`;
        const artifact = ref.noteId ?? ref.releaseId ?? ref.proposalId ?? ref.afterRef;
        return confirm(
          m,
          `Roll back refinement ${ref.id}?`,
          [
            target,
            ...(artifact !== undefined ? [`artifact: ${artifact}`] : []),
            ...(note !== undefined ? [`note: ${note.content.slice(0, 140)}`] : []),
            ref.triggerEvidence.reason.slice(0, 160),
          ],
          [{ t: 'rollbackRefinement', refinement: ref }],
          true
        );
      }
      return same(m);
    }
    case 'd': {
      if (m.screen !== 'envs') return same(m);
      const e = m.envs[m.sel.envs];
      if (e === undefined) return same(m);
      const envs = m.envs.filter((x) => x.name !== e.name);
      return confirm(m, `Delete environment ${e.name}?`, ['Only the saved preset is removed; the folder is untouched.'], [{ t: 'saveEnvs', envs }], true);
    }
    case 'u':
      return m.screen === 'envs' ? normalKey(m, { name: 'enter' }) : same(m);
  }
  return same(m);
}

export function onKey(m: Model, key: Key): Update {
  if (key.ctrl === true && key.name === 'c') return { model: m, effects: [{ t: 'quit' }] };
  if (m.modal !== undefined) return modalKey(m, m.modal, key);
  if (m.prompt.focused) return promptKey(m, key);
  return normalKey(m, key);
}

// ---------------------------------------------------------------------------------------------
// The reducer
// ---------------------------------------------------------------------------------------------

export function update(m: Model, msg: Msg): Update {
  switch (msg.t) {
    case 'key':
      return onKey(m, msg.key);
    case 'resize':
      return same({ ...m, cols: msg.cols, rows: msg.rows });
    case 'tick': {
      const expired = m.toast !== undefined && msg.nowMs - m.toast.atMs > TOAST_MS;
      return same({ ...m, nowMs: msg.nowMs, ...(expired ? { toast: undefined } : {}) });
    }
    case 'data': {
      let next = clampAll({ ...m, ...msg.patch, loadedOnce: true });
      if (msg.errors !== undefined && msg.errors.length > 0 && !m.loadedOnce) next = toast(next, msg.errors[0]!, 'error');
      if (next.agentDefId !== undefined && !next.agentDefs.some((d) => d.id === next.agentDefId)) next = { ...next, agentDefId: undefined };
      return same(next);
    }
    case 'event': {
      const line = toEventLine(msg.event);
      const events = [...m.events, line];
      if (events.length > EVENT_RING) events.splice(0, events.length - EVENT_RING);
      const eventScroll = m.followEvents ? 0 : Math.min(m.eventScroll + 1, events.length - 1);
      return { model: { ...m, events, eventScroll }, effects: REFRESH_EVENT.test(msg.event.type) ? [{ t: 'refresh' }] : [] };
    }
    case 'conn':
      return same({ ...m, conn: msg.state, ...(msg.error !== undefined ? { connError: msg.error } : {}) });
    case 'toast':
      return same(toast(m, msg.text, msg.kind));
    case 'tree': {
      if (msg.view === undefined) return same(m);
      return same({ ...m, trees: { ...m.trees, [msg.taskId]: msg.view } });
    }
    case 'trace': {
      if (msg.view === undefined) {
        return same(
          m.modal?.kind === 'trace' && m.modal.runId === msg.runId
            ? toast(m, `No trace recorded for run ${msg.runId}.`, 'info')
            : m
        );
      }
      return same({ ...m, traces: { ...m.traces, [msg.runId]: msg.view } });
    }
    case 'proposal': {
      if (msg.view === undefined) return same(m);
      return same({ ...m, proposals: { ...m.proposals, [msg.proposalId]: msg.view } });
    }
    case 'pickAgent':
      return same(toast({ ...m, agentDefId: msg.id }, `Prompt runs ${msg.name}.`, 'ok'));
    case 'targetState': {
      const a = msg.approval;
      if (msg.view === undefined) {
        return same(toast(m, `The state of what ${a.toolName} would change cannot be read now, so it cannot be approved yet.`, 'error'));
      }
      const shown = JSON.stringify(msg.view.state, null, 2) ?? 'null';
      const lines = shown.split('\n');
      return confirm(
        m,
        `Approve ${a.toolName} for this state?`,
        [
          ...(a.args !== undefined ? [JSON.stringify(a.args).slice(0, 300)] : []),
          msg.view.changed
            ? 'It CHANGED since the request was made: approving marks this request stale, and the call asks again.'
            : 'Current state of what it would change:',
          ...lines.slice(0, 12),
          ...(lines.length > 12 ? [`… ${lines.length - 12} more line(s)`] : []),
          `state ${msg.view.hash.slice(0, 12)} · requires ${a.requiredApprovers ?? 1} approver(s)`,
        ],
        [{ t: 'decide', approval: a, decision: 'approved', currentTargetStateHash: msg.view.hash }],
        msg.view.changed
      );
    }
    case 'log': {
      const events = [...m.events, { seq: 0, at: new Date(m.nowMs).toISOString(), type: 'log', text: msg.text }];
      if (events.length > EVENT_RING) events.splice(0, events.length - EVENT_RING);
      return same({ ...m, events, eventScroll: m.followEvents ? 0 : m.eventScroll });
    }
    case 'envs': {
      const envName = m.envName !== undefined && msg.envs.some((e) => e.name === m.envName) ? m.envName : undefined;
      return same(clampAll({ ...m, envs: msg.envs, envName }));
    }
  }
}

export { initialModel };
