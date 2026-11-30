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
} from '@neusym/tui';
import type { Model } from './state.js';
import { firstSentence } from './tools.js';

export const MIN_COLS = 60;
export const MIN_ROWS = 16;
/** From this width the chat and the board sit side by side; below it the focused one fills the body. */
export const SPLIT_COLS = 100;

const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'] as const;

export interface Frame {
  readonly screen: Screen;
  readonly cursor?: { readonly x: number; readonly y: number };
}

function spin(m: Model): string {
  return SPINNER[Math.floor(m.nowMs / 100) % SPINNER.length]!;
}

function planStatus(m: Model): { text: string; style: Style } {
  if (m.planning) return { text: `${spin(m)} planning`, style: STYLES.muted };
  if (m.plan === undefined) return { text: '', style: STYLES.muted };
  if (m.plan.ok) return { text: `✓ plan passes · ${m.plan.kits.length} kits`, style: STYLES.ok };
  const n = m.plan.errors.length;
  return { text: `✕ plan: ${n} error${n === 1 ? '' : 's'}`, style: STYLES.dangerBold };
}

function titleBar(s: Screen, m: Model): void {
  s.fill({ x: 0, y: 0, w: s.cols, h: 1 }, { bg: COLORS.panelBg });
  const bg = { bg: COLORS.panelBg };
  let x = 1;
  x += s.put(x, 0, '◆ neusym build', { ...STYLES.accentBold, ...bg });
  const status = planStatus(m);
  const sw = displayWidth(status.text);
  const where = `  ${m.folder} · ${m.draft.level} · ${m.draft.profile}`;
  s.put(x, 0, truncate(where, Math.max(1, s.cols - x - sw - 3)), { ...STYLES.muted, ...bg });
  if (sw > 0) s.put(s.cols - sw - 1, 0, status.text, { ...status.style, ...bg });
}

interface Row {
  readonly text: string;
  readonly style: Style;
  readonly glyph?: string;
  readonly glyphStyle?: Style;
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
  const busy = m.agent.t === 'busy';
  const right =
    m.agent.t === 'busy'
      ? `${spin(m)} ${m.agent.stopping ? 'stopping' : 'working'} ${formatDuration(m.nowMs - m.agent.sinceMs)}`
      : m.agent.t === 'opening'
        ? `${spin(m)} starting`
        : m.agent.t === 'off'
          ? 'off'
          : 'ready';
  const inner = panel(s, r, {
    title: 'Builder',
    sub: 'describe the job · ? asks without changes',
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
    if (row.glyph !== undefined) s.put(inner.x, inner.y + i, row.glyph, row.glyphStyle ?? STYLES.text, inner);
    s.put(inner.x + 2, inner.y + i, row.text, row.style, inner);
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

function kitsPanel(s: Screen, m: Model, r: Rect): void {
  const inDraft = new Set(m.draft.kitIds);
  const required = new Set(m.required);
  const missing = m.required.filter((id) => !inDraft.has(id)).length;
  const inner = panel(s, r, {
    title: 'Kits',
    sub: `${m.draft.level} needs ${m.required.length}${missing > 0 ? ` · ${missing} missing` : ''} · ${m.draft.kitIds.length} in draft`,
    right: `${m.draft.kitIds.length}/${m.kits.length}`,
    rightStyle: missing > 0 ? STYLES.warn : STYLES.strong,
    icon: '▦',
    focused: m.focus === 'kits',
  });
  if (inner.h <= 0) return;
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
    const tag = [kit.edition === 'ee' ? 'EE' : '', kit.minLevel === 'review' ? '' : kit.minLevel].filter(Boolean).join(' ');
    const idW = Math.min(20, Math.max(10, Math.floor(inner.w * 0.4)));
    listRow(s, inner.x, y, inner.w, m.focus === 'kits' && row.index === m.sel, [
      { text: look.glyph, width: 1, style: look.style },
      { text: kit.id, width: idW, style: inDraft.has(kit.id) ? STYLES.strong : STYLES.text },
      { text: tag, width: 10, style: STYLES.muted },
      { text: firstSentence(kit.summary, 200), width: 0, style: STYLES.dim },
    ]);
  });
  const kit = m.kits[m.sel];
  if (detailH > 0 && kit) {
    const y = inner.y + listH;
    s.hline(inner.x, y, inner.w, '─', STYLES.rule);
    const head = `${kit.id} · ${kit.section} · from ${kit.minLevel}${kit.edition === 'ee' ? ' · Enterprise Edition' : ''}`;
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
  const grants = Object.entries(m.draft.grants).filter(([, v]) => (v ?? []).length > 0);
  if (grants.length > 0) add(`grants: ${grants.map(([g, ids]) => `${g} → ${(ids ?? []).join(', ')}`).join(' · ')}`, STYLES.muted);
  if (m.draft.unknown.length > 0) add(`not installed here: ${m.draft.unknown.join(', ')}`, STYLES.warn);
  if (m.draft.otherFields.length > 0) add(`kept as they were: ${m.draft.otherFields.join(', ')}`, STYLES.dim);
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
  const planH = Math.max(5, Math.min(want, Math.floor(r.h * 0.4)));
  kitsPanel(s, m, { x: r.x, y: r.y, w: r.w, h: r.h - planH });
  planPanel(s, m, { x: r.x, y: r.y + r.h - planH, w: r.w, h: planH });
}

function placeholder(m: Model): string {
  switch (m.agent.t) {
    case 'ready':
      return 'describe the job, or start with ? to ask without changing anything';
    case 'busy':
      return 'the builder is working · esc stops it';
    case 'opening':
      return 'starting the builder…';
    case 'off':
      return 'builder off · tab moves to the kit board';
  }
}

function footer(s: Screen, m: Model): void {
  const y = s.rows - 1;
  const hints =
    m.focus === 'prompt'
      ? 'enter send · esc/tab board · ↑↓ scroll · ctrl+c quit'
      : 'space add/remove · l/L level · f fill level · p plan · tab chat · ? keys · q quit';
  s.put(1, y, truncate(hints, s.cols - 2), STYLES.muted);
}

const HELP = [
  'Chat (focus with tab, i or /)',
  '  enter        send to the builder; start with ? to only ask',
  '  esc          stop the builder while it works, else go to the board',
  '  ↑ ↓  wheel   scroll the conversation',
  'Kit board',
  '  ↑ ↓  j k     move          ← → pgup pgdn   previous / next section',
  '  space enter  add or remove the kit (written and planned at once)',
  '  l  L         next / previous level   f  add what the level needs',
  '  p            plan the file again (after editing it elsewhere)',
  'Glyphs: ◆ in, level needs it · ● in · ◇ level needs it, missing · ○ out',
  'ctrl+c or q quits; the workspace file stays as last written.',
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
    const left = Math.floor(m.cols * 0.48);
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
    dialog(s, 'Keys', HELP, 'any key closes', { width: 76 });
    return { screen: s };
  }
  return m.focus === 'prompt' && m.agent.t !== 'off' ? { screen: s, cursor: { x: cx, y: py } } : { screen: s };
}
