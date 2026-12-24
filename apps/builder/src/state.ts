import type { Key } from '@neusym/lib-tui-primitives';
import type { AuthorityLevel } from '@neusym/sdk';
import { LEVELS, levelBaseline, type GrantName, type KitCatalog, type KitInfo } from './catalog.js';
import { draftKitIds } from './draft.js';
import { describeModel } from './models.js';
import type { PlanResult } from './plan.js';
import type { Project } from './session.js';
import type { TurnResult } from './agent.js';
import type { ToolNote } from './tools.js';

/** One entry of the conversation log. */
export interface LogLine {
  readonly who: 'you' | 'builder' | 'tool' | 'note' | 'error' | 'env' | 'trace';
  readonly text: string;
  readonly ok?: boolean;
}

export type AgentState =
  | { readonly t: 'opening' }
  | { readonly t: 'ready'; readonly label?: string }
  | { readonly t: 'busy'; readonly sinceMs: number; readonly stopping?: boolean }
  | { readonly t: 'off'; readonly why: string };

export interface DraftView {
  readonly file: string;
  readonly level: AuthorityLevel;
  readonly profile: string;
  readonly kitIds: readonly string[];
  /** Workspace `kits` entries no installed kit matches. */
  readonly unknown: readonly string[];
  readonly grants: Readonly<Partial<Record<GrantName, readonly string[]>>>;
  readonly kitConfigs: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  /** What answers for the environment's agent, and whether it is a real model. */
  readonly model: { readonly text: string; readonly real: boolean };
  readonly pack?: { readonly id: string; readonly terms: number; readonly skills: number; readonly agent: boolean; readonly trials: readonly string[] };
  readonly title?: string;
  readonly todo: readonly string[];
  readonly otherFields: readonly string[];
}

export interface FileEntry {
  /** Path relative to the environment folder. */
  readonly path: string;
  /** Written in this session. */
  readonly changed: boolean;
}

export type RightTab = 'kits' | 'files' | 'settings';
export const RIGHT_TABS: readonly RightTab[] = ['kits', 'files', 'settings'];

export interface Model {
  readonly cols: number;
  readonly rows: number;
  readonly folder: string;
  readonly kits: readonly KitInfo[];
  readonly draft: DraftView;
  /** Kit ids the draft's level requires (its baseline, executor not included). */
  readonly required: readonly string[];
  readonly plan: PlanResult | undefined;
  readonly planning: boolean;
  readonly focus: 'prompt' | 'kits';
  readonly input: string;
  readonly cursor: number;
  /** Index into `kits` of the selected kit. */
  readonly sel: number;
  readonly log: readonly LogLine[];
  /** Lines scrolled up from the bottom of the log (0 follows new lines). */
  readonly logScroll: number;
  /** What the builder has streamed of its current answer. */
  readonly streaming: string;
  readonly agent: AgentState;
  readonly help: boolean;
  readonly nowMs: number;
  readonly tab: RightTab;
  readonly files: readonly FileEntry[];
  readonly fileSel: number;
  readonly preview?: { readonly path: string; readonly lines: readonly string[] };
  readonly previewScroll: number;
  /** Set while `/try` runs a question in the environment being built. */
  readonly trying?: { readonly sinceMs: number; readonly prompt: string };
  /** What the builder's own session has used of its budget. */
  readonly usage?: { readonly usedUsd: number; readonly limitUsd?: number };
}

export type Msg =
  | { readonly t: 'key'; readonly key: Key }
  | { readonly t: 'resize'; readonly cols: number; readonly rows: number }
  | { readonly t: 'tick'; readonly nowMs: number }
  | { readonly t: 'draft'; readonly view: DraftView; readonly required: readonly string[]; readonly plan: PlanResult | undefined; readonly files?: readonly FileEntry[] }
  | { readonly t: 'preview'; readonly path: string; readonly text: string }
  | { readonly t: 'usage'; readonly usedUsd: number; readonly limitUsd?: number }
  | { readonly t: 'tried'; readonly lines: readonly LogLine[] }
  | { readonly t: 'planning' }
  | { readonly t: 'backup'; readonly path: string }
  | { readonly t: 'note'; readonly note: ToolNote }
  | { readonly t: 'stream'; readonly delta: string }
  | { readonly t: 'turn'; readonly result: TurnResult }
  | { readonly t: 'turn-error'; readonly message: string }
  | { readonly t: 'agent'; readonly state: AgentState }
  | { readonly t: 'error'; readonly message: string }
  /** Something the process printed (kits and drivers logging): kept in the log, never drawn over the screen. */
  | { readonly t: 'log'; readonly text: string };

export type Effect =
  | { readonly t: 'toggle'; readonly id: string }
  | { readonly t: 'level'; readonly level: AuthorityLevel }
  | { readonly t: 'fill' }
  | { readonly t: 'replan' }
  | { readonly t: 'send'; readonly text: string }
  | { readonly t: 'try'; readonly prompt: string }
  | { readonly t: 'preview'; readonly path: string }
  | { readonly t: 'stop' }
  | { readonly t: 'quit' };

const MAX_LOG = 500;

/** Kit ids `level` requires: its baseline without an executor. */
export function requiredKits(catalog: KitCatalog, level: AuthorityLevel): string[] {
  return levelBaseline(catalog, level).kits.map((k) => k.id);
}

export function draftView(project: Project, catalog: KitCatalog): DraftView {
  const { draft, pack, notes } = project;
  const model = describeModel(draft);
  return {
    file: draft.file,
    level: draft.level,
    profile: draft.profile,
    kitIds: draftKitIds(draft, catalog),
    unknown: draft.kits.filter((s) => catalog.bySpec(s) === undefined),
    grants: draft.grants,
    kitConfigs: draft.kitConfigs,
    model,
    ...(pack !== undefined
      ? { pack: { id: pack.id, terms: pack.terms.length, skills: pack.skills.length, agent: pack.agent !== undefined, trials: pack.trials.map((t) => t.prompt) } }
      : {}),
    ...(notes.title !== undefined ? { title: notes.title } : {}),
    todo: [...(notes.todo ?? []), ...(model.real ? [] : ['Bind a real model (the builder can: "use my Claude plan").'])],
    otherFields: Object.keys(draft.extra),
  };
}

export interface InitOptions {
  readonly cols: number;
  readonly rows: number;
  readonly folder: string;
  readonly catalog: KitCatalog;
  readonly project: Project;
  readonly plan?: PlanResult;
  readonly agent: AgentState;
  readonly nowMs: number;
  readonly files?: readonly FileEntry[];
}

export function initialModel(o: InitOptions): Model {
  const draft = draftView(o.project, o.catalog);
  const agentUp = o.agent.t !== 'off';
  return {
    cols: o.cols,
    rows: o.rows,
    folder: o.folder,
    kits: o.catalog.kits,
    draft,
    required: requiredKits(o.catalog, draft.level),
    plan: o.plan,
    planning: o.plan === undefined,
    focus: agentUp ? 'prompt' : 'kits',
    input: '',
    cursor: 0,
    sel: 0,
    log: [
      {
        who: 'note',
        text: o.project.draft.existed
          ? `Opened the environment in ${o.folder}. Your changes and the builder's are written to the folder and planned at once.`
          : `No environment in ${o.folder} yet; the first change writes workspace.yaml, the README and package.json there and starts a git repository if it is in none.`,
      },
      ...(o.agent.t === 'off' ? [{ who: 'note' as const, text: `Builder agent off: ${o.agent.why} The kit board works without it.` }] : []),
    ],
    logScroll: 0,
    streaming: '',
    agent: o.agent,
    help: false,
    nowMs: o.nowMs,
    tab: 'kits',
    files: o.files ?? [],
    fileSel: 0,
    previewScroll: 0,
  };
}

/** The file the files tab shows, if any. */
export function selectedFile(m: Model): FileEntry | undefined {
  return m.files[Math.min(m.fileSel, m.files.length - 1)];
}

function previewEffect(m: Model): Effect[] {
  const f = selectedFile(m);
  return f !== undefined && m.preview?.path !== f.path ? [{ t: 'preview', path: f.path }] : [];
}

function pushLog(m: Model, ...lines: LogLine[]): Model {
  const log = [...m.log, ...lines];
  return { ...m, log: log.length > MAX_LOG ? log.slice(log.length - MAX_LOG) : log, logScroll: 0 };
}

function insert(m: Model, text: string): Model {
  const clean = text.replace(/[\r\n\t]+/g, ' ');
  const chars = [...m.input];
  chars.splice(m.cursor, 0, ...clean);
  return { ...m, input: chars.join(''), cursor: m.cursor + [...clean].length };
}

function promptKey(m: Model, key: Key): [Model, Effect[]] {
  const len = [...m.input].length;
  switch (key.name) {
    case 'text':
    case 'paste':
      return [insert(m, key.text ?? ''), []];
    case 'backspace': {
      if (m.cursor === 0) return [m, []];
      const chars = [...m.input];
      chars.splice(m.cursor - 1, 1);
      return [{ ...m, input: chars.join(''), cursor: m.cursor - 1 }, []];
    }
    case 'delete': {
      const chars = [...m.input];
      chars.splice(m.cursor, 1);
      return [{ ...m, input: chars.join('') }, []];
    }
    case 'left':
      return [{ ...m, cursor: Math.max(0, m.cursor - 1) }, []];
    case 'right':
      return [{ ...m, cursor: Math.min(len, m.cursor + 1) }, []];
    case 'home':
      return [{ ...m, cursor: 0 }, []];
    case 'end':
      return [{ ...m, cursor: len }, []];
    case 'a':
      return key.ctrl ? [{ ...m, cursor: 0 }, []] : [m, []];
    case 'e':
      return key.ctrl ? [{ ...m, cursor: len }, []] : [m, []];
    case 'u':
      return key.ctrl ? [{ ...m, input: '', cursor: 0 }, []] : [m, []];
    case 'up':
      return [{ ...m, logScroll: m.logScroll + 1 }, []];
    case 'down':
      return [{ ...m, logScroll: Math.max(0, m.logScroll - 1) }, []];
    case 'escape':
      if (m.agent.t === 'busy') return [{ ...m, agent: { ...m.agent, stopping: true } }, [{ t: 'stop' }]];
      return [{ ...m, focus: 'kits' }, []];
    case 'enter': {
      const text = m.input.trim();
      if (text.length === 0) return [m, []];
      const isTry = text === '/try' || text.startsWith('/try ');
      if (m.agent.t === 'off' && !isTry) return [pushLog(m, { who: 'error', text: `The builder agent is off: ${m.agent.why}` }), []];
      if (m.agent.t === 'opening' && !isTry) return [pushLog(m, { who: 'note', text: 'The builder is still starting; try again in a moment.' }), []];
      if (m.agent.t === 'busy') return [pushLog(m, { who: 'note', text: 'The builder is still working on your last message (esc stops it).' }), []];
      if (m.trying !== undefined) return [pushLog(m, { who: 'note', text: 'The environment is still answering the last /try.' }), []];
      if (isTry) {
        const prompt = text.slice(4).trim() || m.draft.pack?.trials[0] || '';
        const cleared = { ...m, input: '', cursor: 0 };
        if (prompt.length === 0) return [pushLog(cleared, { who: 'note', text: 'Write a question after /try, for example: /try what can you do?' }), []];
        if (m.plan?.ok !== true) return [pushLog(cleared, { who: 'error', text: 'The environment does not plan yet; /try runs it once the plan passes.' }), []];
        return [pushLog({ ...cleared, trying: { sinceMs: m.nowMs, prompt } }, { who: 'you', text: `/try ${prompt}` }), [{ t: 'try', prompt }]];
      }
      const next = pushLog({ ...m, input: '', cursor: 0, streaming: '', agent: { t: 'busy', sinceMs: m.nowMs } }, { who: 'you', text });
      return [next, [{ t: 'send', text }]];
    }
    default:
      return [m, []];
  }
}

/** Board edits wait while the builder is working, so the two never write over each other. */
function boardLocked(m: Model): Model | undefined {
  return m.agent.t === 'busy' ? pushLog(m, { who: 'note', text: 'The builder is editing the draft; wait for it, or press esc in the prompt to stop it.' }) : undefined;
}

function kitsChar(m: Model, ch: string): [Model, Effect[]] {
  const kit = m.kits[m.sel];
  switch (ch) {
    case 'j':
      return [{ ...m, sel: Math.min(m.kits.length - 1, m.sel + 1) }, []];
    case 'k':
      return [{ ...m, sel: Math.max(0, m.sel - 1) }, []];
    case ' ':
      if (!kit) return [m, []];
      return boardLocked(m) ? [boardLocked(m)!, []] : [{ ...m, planning: true }, [{ t: 'toggle', id: kit.id }]];
    case 'l':
    case 'L': {
      if (boardLocked(m)) return [boardLocked(m)!, []];
      const i = LEVELS.indexOf(m.draft.level);
      const level = LEVELS[(i + (ch === 'l' ? 1 : LEVELS.length - 1)) % LEVELS.length]!;
      return [{ ...m, planning: true }, [{ t: 'level', level }]];
    }
    case 'f':
      return boardLocked(m) ? [boardLocked(m)!, []] : [{ ...m, planning: true }, [{ t: 'fill' }]];
    case 'p':
      return [{ ...m, planning: true }, [{ t: 'replan' }]];
    case 'i':
    case '/':
      return [{ ...m, focus: 'prompt' }, []];
    case '?':
      return [{ ...m, help: !m.help }, []];
    case '1':
    case '2':
    case '3': {
      const tab = RIGHT_TABS[Number(ch) - 1]!;
      const next = { ...m, tab };
      return [next, tab === 'files' ? previewEffect(next) : []];
    }
    case 'q':
      return [m, [{ t: 'quit' }]];
    default:
      return [m, []];
  }
}

/** The first kit of the next (or previous) section. */
function jumpSection(m: Model, dir: 1 | -1): number {
  const cur = m.kits[m.sel]?.section;
  let i = m.sel;
  while (i >= 0 && i < m.kits.length && m.kits[i]!.section === cur) i += dir;
  if (i < 0 || i >= m.kits.length) return m.sel;
  if (dir === -1) {
    const target = m.kits[i]!.section;
    while (i > 0 && m.kits[i - 1]!.section === target) i--;
  }
  return i;
}

function filesKey(m: Model, key: Key): [Model, Effect[]] | undefined {
  if (m.tab !== 'files') return undefined;
  const move = (fileSel: number): [Model, Effect[]] => {
    const next = { ...m, fileSel: Math.max(0, Math.min(m.files.length - 1, fileSel)), previewScroll: 0 };
    return [next, previewEffect(next)];
  };
  switch (key.name) {
    case 'up':
      return move(m.fileSel - 1);
    case 'down':
      return move(m.fileSel + 1);
    case 'home':
      return move(0);
    case 'end':
      return move(m.files.length - 1);
    case 'pageup':
    case 'left':
      return [{ ...m, previewScroll: Math.max(0, m.previewScroll - 10) }, []];
    case 'pagedown':
    case 'right':
      return [{ ...m, previewScroll: m.previewScroll + 10 }, []];
    case 'enter':
      return [m, []];
    case 'text':
      if (key.text === 'j') return move(m.fileSel + 1);
      if (key.text === 'k') return move(m.fileSel - 1);
      if (key.text === ' ') return [{ ...m, previewScroll: m.previewScroll + 10 }, []];
      return undefined;
    default:
      return undefined;
  }
}

function kitsKey(m: Model, key: Key): [Model, Effect[]] {
  const inFiles = filesKey(m, key);
  if (inFiles !== undefined) return inFiles;
  switch (key.name) {
    case 'up':
      return [{ ...m, sel: Math.max(0, m.sel - 1) }, []];
    case 'down':
      return [{ ...m, sel: Math.min(m.kits.length - 1, m.sel + 1) }, []];
    case 'pageup':
    case 'left':
      return [{ ...m, sel: jumpSection(m, -1) }, []];
    case 'pagedown':
    case 'right':
      return [{ ...m, sel: jumpSection(m, 1) }, []];
    case 'home':
      return [{ ...m, sel: 0 }, []];
    case 'end':
      return [{ ...m, sel: m.kits.length - 1 }, []];
    case 'enter':
      return kitsChar(m, ' ');
    case 'escape':
      return [{ ...m, focus: 'prompt' }, []];
    case 'text': {
      let cur = m;
      const effects: Effect[] = [];
      for (const ch of key.text ?? '') {
        const [next, fx] = kitsChar(cur, ch);
        cur = next;
        effects.push(...fx);
      }
      return [cur, effects];
    }
    default:
      return [m, []];
  }
}

function describeTurn(r: TurnResult): LogLine {
  if (r.status === 'completed') return { who: 'builder', text: r.output ?? '(no answer)' };
  if (r.haltCode === 'TASK_CANCELLED') return { who: 'note', text: 'Stopped.' };
  const why = `The builder stopped (${r.haltCode ?? r.status}): ${r.haltReason ?? 'no reason given.'}`;
  return { who: 'error', text: r.refusedAnswer === undefined ? why : `${why}\nIts answer (not accepted): ${r.refusedAnswer}` };
}

/** The reducer: the next state and the effects the runtime should carry out. */
export function update(m: Model, msg: Msg): { readonly model: Model; readonly effects: readonly Effect[] } {
  const done = (model: Model, effects: readonly Effect[] = []) => ({ model, effects });
  switch (msg.t) {
    case 'resize':
      return done({ ...m, cols: msg.cols, rows: msg.rows });
    case 'tick':
      return done({ ...m, nowMs: msg.nowMs });
    case 'planning':
      return done({ ...m, planning: true });
    case 'draft': {
      const files = msg.files ?? m.files;
      const next = { ...m, draft: msg.view, required: msg.required, plan: msg.plan, planning: false, files, fileSel: Math.min(m.fileSel, Math.max(0, files.length - 1)) };
      // A file on screen may have changed: read it again.
      const f = selectedFile(next);
      return done(next, m.tab === 'files' && f !== undefined ? [{ t: 'preview', path: f.path }] : []);
    }
    case 'preview':
      return done({ ...m, preview: { path: msg.path, lines: msg.text.replace(/\r/g, '').split('\n') }, previewScroll: m.preview?.path === msg.path ? m.previewScroll : 0 });
    case 'usage':
      return done({ ...m, usage: { usedUsd: msg.usedUsd, ...(msg.limitUsd !== undefined ? { limitUsd: msg.limitUsd } : {}) } });
    case 'tried':
      return done(pushLog({ ...m, trying: undefined }, ...msg.lines));
    case 'backup':
      return done(pushLog(m, { who: 'note', text: `Saved the file as it was before to ${msg.path}.` }));
    case 'note':
      return done(pushLog(m, { who: 'tool', text: `${msg.note.tool}  ${msg.note.text}`, ok: msg.note.ok }));
    case 'stream':
      return done({ ...m, streaming: m.streaming + msg.delta, logScroll: 0 });
    case 'turn':
      return done(pushLog({ ...m, streaming: '', agent: { t: 'ready' } }, describeTurn(msg.result)));
    case 'turn-error':
      return done(pushLog({ ...m, streaming: '', agent: { t: 'ready' } }, { who: 'error', text: msg.message }));
    case 'agent': {
      const next = { ...m, agent: msg.state };
      if (msg.state.t === 'off' && m.agent.t !== 'off') return done(pushLog(next, { who: 'note', text: `Builder agent off: ${msg.state.why} The kit board works without it.` }));
      if (msg.state.t === 'ready' && m.agent.t === 'opening') {
        const via = msg.state.label !== undefined ? ` (${msg.state.label})` : '';
        return done(pushLog(next, { who: 'note', text: `Builder ready${via}. Describe the job; start with ? to ask without changing anything.` }));
      }
      return done(next);
    }
    case 'error':
      return done(pushLog({ ...m, planning: false }, { who: 'error', text: msg.message }));
    case 'log':
      return done(pushLog(m, { who: 'note', text: msg.text }));
    case 'key': {
      const key = msg.key;
      if (key.ctrl && key.name === 'c') return done(m, [{ t: 'quit' }]);
      if (m.help) return done({ ...m, help: false });
      if (key.name === 'tab') return done({ ...m, focus: m.focus === 'prompt' ? 'kits' : 'prompt' });
      if (key.name === 'wheelup') return done({ ...m, logScroll: m.logScroll + 3 });
      if (key.name === 'wheeldown') return done({ ...m, logScroll: Math.max(0, m.logScroll - 3) });
      const [model, effects] = m.focus === 'prompt' ? promptKey(m, key) : kitsKey(m, key);
      return done(model, effects);
    }
  }
}
