import {
  BASE_STYLE,
  COLORS,
  STYLES,
  Screen,
  dialog,
  displayWidth,
  formatDuration,
  inputLine,
  listRow,
  panel,
  truncate,
  wrap,
  type Rect,
  type Style,
} from '@neusym/lib-tui-primitives';
import { RIGHT_TABS, selectedFile, type Model, type RightTab } from './state.js';
import { firstSentence } from './catalog.js';

export const MIN_COLS = 60;
export const MIN_ROWS = 16;
/** From this width the chat and the board sit side by side; below it the focused one fills the body. */
export const SPLIT_COLS = 100;

const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'] as const;
const TAB_LABEL: Readonly<Record<RightTab, string>> = { kits: 'Kits', files: 'Files', settings: 'Settings' };

export interface Frame {
  readonly screen: Screen;
  readonly cursor?: { readonly x: number; readonly y: number };
}

function spin(m: Model): string {
  return SPINNER[Math.floor(m.nowMs / 100) % SPINNER.length]!;
}

function money(usd: number): string {
  return usd < 0.01 && usd > 0 ? '<$0.01' : `$${usd.toFixed(2)}`;
}

function planStatus(m: Model): { text: string; style: Style } {
  if (m.planning) return { text: `${spin(m)} planning`, style: STYLES.muted };
  if (m.plan === undefined) return { text: '', style: STYLES.muted };
  if (m.plan.ok) return { text: `✓ plan passes · ${m.plan.kits.length} kits`, style: STYLES.ok };
  const n = m.plan.errors.length;
  return { text: `✕ plan: ${n} error${n === 1 ? '' : 's'}`, style: STYLES.dangerBold };
}

/** The model in a few words: the model id and where it answers from. */
function modelShort(m: Model): string {
  const t = m.draft.model.text;
  if (!m.draft.model.real) return 'no real model';
  const id = t.split(' ')[0] ?? t;
  if (t.includes('claude CLI')) return `${id} · Claude plan`;
  if (t.includes('AI SDK')) return `${id} · API key`;
  return truncate(t, 40);
}

function titleBar(s: Screen, m: Model): void {
  const bg = { bg: COLORS.panelBg };
  s.fill({ x: 0, y: 0, w: s.cols, h: 1 }, bg);
  let x = 1;
  x += s.put(x, 0, '◆ neusym build', { ...STYLES.accentBold, ...bg });
  const status = planStatus(m);
  const usage = m.usage !== undefined ? `builder ${money(m.usage.usedUsd)}${m.usage.limitUsd !== undefined ? `/${money(m.usage.limitUsd)}` : ''}   ` : '';
  const right = `${usage}${status.text}`;
  const rw = displayWidth(right);
  const where = `  ${m.draft.title ?? m.folder} · ${m.draft.level} · ${m.draft.profile} · ${modelShort(m)}`;
  s.put(x, 0, truncate(where, Math.max(1, s.cols - x - rw - 3)), { ...STYLES.muted, ...bg });
  if (rw > 0) {
    s.put(s.cols - rw - 1, 0, usage, { ...STYLES.muted, ...bg });
    s.put(s.cols - displayWidth(status.text) - 1, 0, status.text, { ...status.style, ...bg });
  }
}

interface Row {
  readonly text: string;
  readonly style: Style;
  readonly glyph?: string;
  readonly glyphStyle?: Style;
  /** Drawn as is, cut at the edge (traces keep their tree shape). */
  readonly raw?: boolean;
}

function logRows(m: Model, w: number): Row[] {
  const rows: Row[] = [];
  const add = (glyph: string, glyphStyle: Style, text: string, style: Style) => {
    wrap(text, Math.max(1, w - 2)).forEach((line, i) => rows.push({ text: line, style, ...(i === 0 ? { glyph, glyphStyle } : {}) }));
  };
  for (const line of m.log) {
    switch (line.who) {
      case 'you':
        if (rows.length > 0) rows.push({ text: '', style: STYLES.text });
        add('›', STYLES.accentBold, line.text, STYLES.strong);
        break;
      case 'builder':
        add('◆', { fg: COLORS.focus, bold: true }, line.text, STYLES.text);
        break;
      case 'env':
        add('▣', STYLES.ok, line.text, STYLES.text);
        break;
      case 'trace':
        rows.push({ text: line.text, style: line.text.includes('✗') || /\b(failed|halted|deny)\b/.test(line.text) ? STYLES.danger : STYLES.dim, raw: true });
        break;
      case 'tool':
        add('▸', line.ok === false ? STYLES.danger : STYLES.muted, line.text, line.ok === false ? STYLES.danger : STYLES.muted);
        break;
      case 'note':
        add('·', STYLES.dim, line.text, STYLES.muted);
        break;
      case 'error':
        add('!', STYLES.dangerBold, line.text, STYLES.danger);
        break;
    }
  }
  if (m.streaming.length > 0) add('◆', { fg: COLORS.focus, bold: true }, m.streaming, STYLES.text);
  return rows;
}

function chatPanel(s: Screen, m: Model, r: Rect): void {
  const right =
    m.trying !== undefined
      ? `${spin(m)} trying ${formatDuration(m.nowMs - m.trying.sinceMs)}`
      : m.agent.t === 'busy'
        ? `${spin(m)} ${m.agent.stopping ? 'stopping' : 'working'} ${formatDuration(m.nowMs - m.agent.sinceMs)}`
        : m.agent.t === 'opening'
          ? `${spin(m)} starting`
          : m.agent.t === 'off'
            ? 'off'
            : 'ready';
  const busy = m.agent.t === 'busy' || m.trying !== undefined;
  const inner = panel(s, r, {
    title: 'Builder',
    sub: 'describe the job · ? asks · /try runs it',
    right,
    rightStyle: busy ? STYLES.accent : m.agent.t === 'off' ? STYLES.muted : STYLES.ok,
    icon: '◆',
    focused: m.focus === 'prompt',
  });
  if (inner.h <= 0) return;
  const rows = logRows(m, inner.w);
  const maxScroll = Math.max(0, rows.length - inner.h);
  const scroll = Math.min(m.logScroll, maxScroll);
  const start = Math.max(0, rows.length - inner.h - scroll);
  rows.slice(start, start + inner.h).forEach((row, i) => {
    const y = inner.y + i;
    if (row.raw) {
      s.put(inner.x + 2, y, truncate(row.text, inner.w - 2), row.style, inner);
      return;
    }
    if (row.glyph !== undefined) s.put(inner.x, y, row.glyph, row.glyphStyle ?? STYLES.text, inner);
    s.put(inner.x + 2, y, row.text, row.style, inner);
  });
  if (scroll > 0) {
    const tag = ` ↓ ${scroll} more `;
    s.put(inner.x + inner.w - displayWidth(tag), inner.y + inner.h - 1, tag, STYLES.select);
  }
}

type BoardRow = { readonly t: 'head'; readonly section: string } | { readonly t: 'kit'; readonly index: number };

function boardRows(m: Model): BoardRow[] {
  const rows: BoardRow[] = [];
  let section: string | undefined;
  m.kits.forEach((k, index) => {
    if (k.section !== section) {
      rows.push({ t: 'head', section: k.section });
      section = k.section;
    }
    rows.push({ t: 'kit', index });
  });
  return rows;
}

function kitGlyph(inDraft: boolean, required: boolean): { glyph: string; style: Style } {
  if (inDraft && required) return { glyph: '◆', style: STYLES.ok };
  if (inDraft) return { glyph: '●', style: STYLES.accentBold };
  if (required) return { glyph: '◇', style: STYLES.warn };
  return { glyph: '○', style: STYLES.dim };
}

/** The tab strip: `1 Kits  2 Files  3 Settings`, the open one highlighted. Returns the next free row. */
function tabStrip(s: Screen, m: Model, x: number, y: number, w: number): number {
  let cx = x;
  RIGHT_TABS.forEach((tab, i) => {
    const label = ` ${i + 1} ${TAB_LABEL[tab]} `;
    const on = m.tab === tab;
    cx += s.put(cx, y, label, on ? STYLES.select : STYLES.muted, { x, y, w, h: 1 }) + 1;
  });
  s.hline(x, y + 1, w, '─', STYLES.rule);
  return y + 2;
}

function kitsTab(s: Screen, m: Model, inner: Rect): void {
  const inDraft = new Set(m.draft.kitIds);
  const required = new Set(m.required);
  const detailH = inner.h >= 12 ? 4 : 0;
  const listH = inner.h - detailH;
  const rows = boardRows(m);
  const selRow = rows.findIndex((row) => row.t === 'kit' && row.index === m.sel);
  const top = Math.max(0, Math.min(rows.length - listH, selRow - Math.floor(listH / 2)));
  rows.slice(top, top + listH).forEach((row, i) => {
    const y = inner.y + i;
    if (row.t === 'head') {
      s.put(inner.x, y, truncate(row.section.toUpperCase(), inner.w), STYLES.label);
      return;
    }
    const kit = m.kits[row.index]!;
    const look = kitGlyph(inDraft.has(kit.id), required.has(kit.id));
    const set = m.draft.kitConfigs[kit.id] !== undefined ? '⚙' : '';
    const tag = [kit.edition === 'ee' ? 'EE' : '', kit.minLevel === 'review' ? '' : kit.minLevel, set].filter(Boolean).join(' ');
    const idW = Math.min(20, Math.max(10, Math.floor(inner.w * 0.4)));
    listRow(s, inner.x, y, inner.w, m.focus === 'kits' && row.index === m.sel, [
      { text: look.glyph, width: 1, style: look.style },
      { text: kit.id, width: idW, style: inDraft.has(kit.id) ? STYLES.strong : STYLES.text },
      { text: tag, width: 12, style: STYLES.muted },
      { text: firstSentence(kit.summary, 200), width: 0, style: STYLES.dim },
    ]);
  });
  const kit = m.kits[m.sel];
  if (detailH > 0 && kit) {
    const y = inner.y + listH;
    s.hline(inner.x, y, inner.w, '─', STYLES.rule);
    const head = `${kit.id} · ${kit.section} · from ${kit.minLevel}${kit.edition === 'ee' ? ' · Enterprise Edition' : ''}${kit.config.length > 0 ? ` · ${kit.config.length} settings (3)` : ''}`;
    s.put(inner.x, y + 1, truncate(head, inner.w), STYLES.strong);
    const ports = [
      kit.provides.length > 0 ? `provides ${kit.provides.join(', ')}` : '',
      kit.requires.length > 0 ? `requires ${kit.requires.join(', ')}` : '',
      kit.grants.length > 0 ? `needs grant ${kit.grants.join(', ')}` : '',
    ].filter(Boolean).join(' · ');
    s.put(inner.x, y + 2, truncate(ports || 'no ports: it adds guards or filters', inner.w), STYLES.muted);
    s.put(inner.x, y + 3, truncate(kit.summary, inner.w), STYLES.dim);
  }
}

function yamlStyle(line: string): Style {
  const t = line.trimStart();
  if (t.startsWith('#') || t.startsWith('<!--')) return STYLES.dim;
  if (t.startsWith('---')) return STYLES.muted;
  if (/^#{1,6} /.test(t)) return STYLES.accentBold;
  if (/^-?\s*"?[A-Za-z0-9_./@-]+"?:( |$)/.test(t)) return STYLES.accent;
  return STYLES.text;
}

function filesTab(s: Screen, m: Model, inner: Rect): void {
  if (m.files.length === 0) {
    s.put(inner.x, inner.y, truncate('No files yet: the first change writes them.', inner.w), STYLES.muted);
    return;
  }
  const listH = Math.max(3, Math.min(m.files.length, Math.floor(inner.h * 0.35)));
  const sel = Math.min(m.fileSel, m.files.length - 1);
  const top = Math.max(0, Math.min(m.files.length - listH, sel - Math.floor(listH / 2)));
  m.files.slice(top, top + listH).forEach((f, i) => {
    const slash = f.path.lastIndexOf('/');
    const dir = slash >= 0 ? f.path.slice(0, slash + 1) : '';
    const name = f.path.slice(slash + 1);
    const y = inner.y + i;
    const selected = m.focus === 'kits' && top + i === sel;
    listRow(s, inner.x, y, inner.w, selected, [
      { text: f.changed ? '●' : ' ', width: 1, style: STYLES.accent },
      { text: `${dir}${name}`, width: 0, style: dir ? STYLES.text : STYLES.strong },
    ]);
  });
  const y0 = inner.y + listH;
  s.hline(inner.x, y0, inner.w, '─', STYLES.rule);
  const f = selectedFile(m);
  const lines = m.preview !== undefined && f !== undefined && m.preview.path === f.path ? m.preview.lines : [];
  const h = inner.h - listH - 2;
  if (f !== undefined) s.put(inner.x, y0 + 1, truncate(`${f.path}${lines.length > h ? `  ·  lines ${Math.min(m.previewScroll + 1, lines.length)}-${Math.min(lines.length, m.previewScroll + h)} of ${lines.length}` : ''}`, inner.w), STYLES.label);
  const start = Math.min(m.previewScroll, Math.max(0, lines.length - h));
  lines.slice(start, start + h).forEach((line, i) => s.put(inner.x, y0 + 2 + i, truncate(line.replace(/\t/g, '  '), inner.w), yamlStyle(line)));
}

function settingsTab(s: Screen, m: Model, inner: Rect): void {
  const kit = m.kits[m.sel];
  if (!kit) return;
  let y = inner.y;
  const inDraft = m.draft.kitIds.includes(kit.id);
  s.put(inner.x, y++, truncate(`${kit.id} · ${inDraft ? 'in the draft' : 'not in the draft'}`, inner.w), STYLES.strong);
  for (const line of wrap(kit.summary, inner.w, 3)) s.put(inner.x, y++, line, STYLES.muted);
  y++;
  if (kit.config.length === 0) {
    s.put(inner.x, y, 'This kit has no settings.', STYLES.muted);
    return;
  }
  const current = m.draft.kitConfigs[kit.id] ?? {};
  const nameW = Math.min(28, Math.max(...kit.config.map((c) => displayWidth(c.name))) + 1);
  for (const opt of kit.config) {
    if (y >= inner.y + inner.h) break;
    const set = Object.hasOwn(current, opt.name);
    const value = set ? JSON.stringify(current[opt.name]) : opt.default !== undefined ? JSON.stringify(opt.default) : '—';
    s.put(inner.x, y, truncate(opt.name, nameW), set ? STYLES.accentBold : STYLES.text);
    s.put(inner.x + nameW + 1, y, truncate(`${value}${set ? '  (set)' : opt.default !== undefined ? '  (default)' : ''}  ${opt.type ?? ''}`, inner.w - nameW - 1), set ? STYLES.accent : STYLES.muted);
    y++;
    if (opt.description && y < inner.y + inner.h) {
      for (const line of wrap(opt.description, inner.w - 2, 2)) {
        if (y >= inner.y + inner.h) break;
        s.put(inner.x + 2, y++, line, STYLES.dim);
      }
    }
  }
}

function boardPanel(s: Screen, m: Model, r: Rect): void {
  const inDraft = new Set(m.draft.kitIds);
  const missing = m.required.filter((id) => !inDraft.has(id)).length;
  const sub =
    m.tab === 'kits'
      ? `${m.draft.level} needs ${m.required.length}${missing > 0 ? ` · ${missing} missing` : ''} · ${m.draft.kitIds.length} in draft`
      : m.tab === 'files'
        ? `${m.files.length} files · ● written now`
        : `settings of ${m.kits[m.sel]?.id ?? '—'}`;
  const inner = panel(s, r, {
    title: TAB_LABEL[m.tab],
    sub,
    right: m.tab === 'kits' ? `${m.draft.kitIds.length} in` : '',
    rightStyle: missing > 0 ? STYLES.warn : STYLES.strong,
    icon: '▦',
    focused: m.focus === 'kits',
  });
  if (inner.h <= 2) return;
  const y = tabStrip(s, m, inner.x, inner.y, inner.w);
  const body: Rect = { x: inner.x, y, w: inner.w, h: inner.h - (y - inner.y) };
  if (m.tab === 'kits') kitsTab(s, m, body);
  else if (m.tab === 'files') filesTab(s, m, body);
  else settingsTab(s, m, body);
}

function planLines(m: Model, w: number): Row[] {
  const rows: Row[] = [];
  const add = (text: string, style: Style, glyph?: string, glyphStyle?: Style) =>
    wrap(text, Math.max(1, w - 2)).forEach((line, i) => rows.push({ text: line, style, ...(i === 0 && glyph ? { glyph, glyphStyle: glyphStyle ?? style } : {}) }));
  const p = m.plan;
  if (p === undefined) add(m.planning ? 'Planning…' : 'Not planned yet.', STYLES.muted);
  else if (p.ok) {
    add(`Passes: ${p.kits.length} kits on profile ${m.draft.profile}.`, STYLES.ok, '✓');
    add(`drivers: ${Object.entries(p.drivers).map(([port, d]) => `${port} ${d}`).join(' · ')}`, STYLES.muted);
  } else for (const e of p.errors) add(e, STYLES.text, '✕', STYLES.danger);
  add(`model: ${m.draft.model.text}`, m.draft.model.real ? STYLES.muted : STYLES.warn);
  const pk = m.draft.pack;
  if (pk !== undefined) add(`pack ${pk.id}: ${pk.terms} terms · ${pk.skills} playbooks · ${pk.agent ? 'agent instructions' : 'no agent instructions'} · ${pk.trials.length} trial cases`, STYLES.muted);
  const grants = Object.entries(m.draft.grants).filter(([, v]) => (v ?? []).length > 0);
  if (grants.length > 0) add(`grants: ${grants.map(([g, ids]) => `${g} → ${(ids ?? []).join(', ')}`).join(' · ')}`, STYLES.muted);
  if (m.draft.unknown.length > 0) add(`not installed here: ${m.draft.unknown.join(', ')}`, STYLES.warn);
  if (m.draft.otherFields.length > 0) add(`kept as they were: ${m.draft.otherFields.join(', ')}`, STYLES.dim);
  if (m.draft.todo.length > 0) {
    add('STILL TO DO', STYLES.label);
    for (const t of m.draft.todo) add(t, STYLES.text, '☐', STYLES.warn);
  }
  return rows;
}

function planPanel(s: Screen, m: Model, r: Rect): void {
  const status = planStatus(m);
  const inner = panel(s, r, { title: 'Plan', right: status.text, rightStyle: status.style, icon: '◎' });
  if (inner.h <= 0) return;
  const rows = planLines(m, inner.w);
  rows.slice(0, inner.h).forEach((row, i) => {
    if (row.glyph !== undefined) s.put(inner.x, inner.y + i, row.glyph, row.glyphStyle ?? row.style, inner);
    s.put(inner.x + 2, inner.y + i, row.text, row.style, inner);
  });
  if (rows.length > inner.h) s.put(inner.x + inner.w - 3, inner.y + inner.h - 1, ' … ', STYLES.select);
}

function boardColumn(s: Screen, m: Model, r: Rect): void {
  const want = planLines(m, r.w - 4).length + 4;
  const planH = Math.max(5, Math.min(want, Math.floor(r.h * 0.42)));
  boardPanel(s, m, { x: r.x, y: r.y, w: r.w, h: r.h - planH });
  planPanel(s, m, { x: r.x, y: r.y + r.h - planH, w: r.w, h: planH });
}

function placeholder(m: Model): string {
  if (m.trying !== undefined) return 'the environment is answering your /try…';
  switch (m.agent.t) {
    case 'ready':
      return 'describe the job · ? asks without changes · /try <question> runs the environment';
    case 'busy':
      return 'the builder is working · esc stops it';
    case 'opening':
      return 'starting the builder… (/try works already)';
    case 'off':
      return 'builder off · /try <question> runs the environment · tab: kit board';
  }
}

function footer(s: Screen, m: Model): void {
  const y = s.rows - 1;
  const hints =
    m.focus === 'prompt'
      ? 'enter send · esc/tab board · ↑↓ scroll · ctrl+c quit'
      : m.tab === 'files'
        ? '↑↓ file · pgup pgdn scroll · 1 2 3 tabs · tab chat · ? keys · q quit'
        : m.tab === 'settings'
          ? '↑↓ kit · 1 2 3 tabs · tab chat · ? keys · q quit'
          : 'space add/remove · l/L level · f fill · p plan · 1 2 3 tabs · tab chat · ? keys · q quit';
  s.put(1, y, truncate(hints, s.cols - 2), STYLES.muted);
}

const HELP = [
  'Chat (focus with tab, i or /)',
  '  enter        send to the builder; start with ? to only ask',
  '  /try <q>     run a question in the environment you are building',
  '  esc          stop the builder while it works, else go to the board',
  '  ↑ ↓  wheel   scroll the conversation',
  'Board: 1 Kits  2 Files  3 Settings',
  '  ↑ ↓  j k     move (kits, files)      ← → pgup pgdn  section / scroll',
  '  space enter  add or remove the kit (written and planned at once)',
  '  l  L  f  p   next / previous level · fill what the level needs · plan',
  'Glyphs: ◆ in, level needs it · ● in · ◇ level needs it · ○ out · ⚙ set',
  'ctrl+c or q quits; the folder keeps what was last written.',
];

/** The whole screen for a state: a pure function of the model and its size. */
export function view(m: Model): Frame {
  const s = new Screen(m.cols, m.rows, BASE_STYLE);
  if (m.cols < MIN_COLS || m.rows < MIN_ROWS) {
    s.put(1, 0, truncate(`neusym build needs at least ${MIN_COLS}×${MIN_ROWS}; this terminal is ${m.cols}×${m.rows}.`, m.cols - 1), STYLES.warn);
    return { screen: s };
  }
  titleBar(s, m);
  const body: Rect = { x: 0, y: 1, w: m.cols, h: m.rows - 3 };
  if (m.cols >= SPLIT_COLS) {
    const left = Math.floor(m.cols * 0.46);
    chatPanel(s, m, { x: 0, y: body.y, w: left, h: body.h });
    boardColumn(s, m, { x: left, y: body.y, w: m.cols - left, h: body.h });
  } else if (m.focus === 'prompt') {
    chatPanel(s, m, body);
  } else {
    boardColumn(s, m, body);
  }
  const py = m.rows - 2;
  const cx = inputLine(s, 1, py, m.cols - 2, m.input, m.cursor, placeholder(m), '› ');
  footer(s, m);
  if (m.help) {
    dialog(s, 'Keys', HELP, 'any key closes', { width: 78 });
    return { screen: s };
  }
  return m.focus === 'prompt' ? { screen: s, cursor: { x: cx, y: py } } : { screen: s };
}
