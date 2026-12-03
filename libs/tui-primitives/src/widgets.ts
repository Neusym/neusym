import type { Rect, Screen, Style } from './screen.js';
import { COLORS, STYLES } from './theme.js';
import { displayWidth, padEnd, truncate } from './text.js';

export function inset(r: Rect, dx: number, dy = dx): Rect {
  return { x: r.x + dx, y: r.y + dy, w: Math.max(0, r.w - 2 * dx), h: Math.max(0, r.h - 2 * dy) };
}

const LIGHT = { tl: '┌', tr: '┐', bl: '└', br: '┘', h: '─', v: '│' } as const;
const HEAVY = { tl: '┏', tr: '┓', bl: '┗', br: '┛', h: '━', v: '┃' } as const;

/** Draws a border (heavy and in the focus color when `focused`) and returns the rectangle inside it. */
export function box(s: Screen, r: Rect, focused = false): Rect {
  if (r.w < 2 || r.h < 2) return { x: r.x, y: r.y, w: 0, h: 0 };
  const g = focused ? HEAVY : LIGHT;
  const st: Style = focused ? { fg: COLORS.focus } : STYLES.frame;
  s.put(r.x, r.y, g.tl, st);
  s.hline(r.x + 1, r.y, r.w - 2, g.h, st);
  s.put(r.x + r.w - 1, r.y, g.tr, st);
  s.put(r.x, r.y + r.h - 1, g.bl, st);
  s.hline(r.x + 1, r.y + r.h - 1, r.w - 2, g.h, st);
  s.put(r.x + r.w - 1, r.y + r.h - 1, g.br, st);
  s.vline(r.x, r.y + 1, r.h - 2, g.v, st);
  s.vline(r.x + r.w - 1, r.y + 1, r.h - 2, g.v, st);
  return { x: r.x + 1, y: r.y + 1, w: r.w - 2, h: r.h - 2 };
}

export interface PanelOptions {
  readonly title: string;
  /** Small uppercase line under the title. */
  readonly sub?: string;
  /** Short text at the top right (a count, a percentage). */
  readonly right?: string;
  readonly rightStyle?: Style;
  readonly icon?: string;
  readonly focused?: boolean;
}

/**
 * A bordered panel with a header: icon and bold title on the left, the `sub` line below it in small
 * capitals, `right` at the top right. Returns the content rectangle under the header, with a one
 * column margin on both sides.
 */
export function panel(s: Screen, r: Rect, o: PanelOptions): Rect {
  const inner = box(s, r, o.focused === true);
  if (inner.w < 6 || inner.h < 2) return { x: inner.x, y: inner.y, w: 0, h: 0 };
  const pad = inset(inner, 1, 0);
  const iconW = o.icon !== undefined ? displayWidth(o.icon) + 1 : 0;
  const right = o.right ?? '';
  const rightW = displayWidth(right);
  if (o.icon !== undefined) s.put(pad.x, pad.y, o.icon, STYLES.accentBold);
  s.put(pad.x + iconW, pad.y, truncate(o.title, Math.max(1, pad.w - iconW - rightW - 1)), STYLES.strong);
  if (right.length > 0) s.put(pad.x + pad.w - rightW, pad.y, right, o.rightStyle ?? STYLES.strong);
  let used = 1;
  if (o.sub !== undefined) {
    s.put(pad.x + iconW, pad.y + 1, truncate(o.sub.toUpperCase(), Math.max(1, pad.w - iconW)), STYLES.muted);
    used = 2;
  }
  const top = pad.y + used + 1;
  return { x: pad.x, y: top, w: pad.w, h: Math.max(0, inner.y + inner.h - top) };
}

/** A faint rule across `w` columns with an optional small-caps label under it; returns the next free row. */
export function section(s: Screen, x: number, y: number, w: number, label?: string): number {
  s.hline(x, y, w, '─', STYLES.rule);
  if (label === undefined) return y + 1;
  s.put(x, y + 1, truncate(label.toUpperCase(), w), STYLES.label);
  return y + 2;
}

/** `label` on the left in the muted color and `value` right-aligned in `w` columns. */
export function kv(s: Screen, x: number, y: number, w: number, label: string, value: string, valueStyle: Style = STYLES.strong): void {
  const vw = displayWidth(value);
  s.put(x, y, truncate(label, Math.max(1, w - vw - 1)), STYLES.muted);
  s.put(x + Math.max(0, w - vw), y, truncate(value, w), valueStyle);
}

/** Two label/value pairs side by side, the way the battery panel shows size, health, time and charging. */
export function kvRow(
  s: Screen,
  x: number,
  y: number,
  w: number,
  left: readonly [string, string, Style?],
  right: readonly [string, string, Style?]
): void {
  const gap = 3;
  const half = Math.floor((w - gap) / 2);
  kv(s, x, y, half, left[0], left[1], left[2] ?? STYLES.strong);
  kv(s, x + half + gap, y, w - half - gap, right[0], right[1], right[2] ?? STYLES.strong);
}

/** A horizontal meter: the filled part in the accent color, the rest as a dim track, an optional marker tick. */
export function meter(
  s: Screen,
  x: number,
  y: number,
  w: number,
  ratio: number,
  o: { readonly marker?: number; readonly fill?: Style } = {}
): void {
  if (w <= 0) return;
  const r = Math.min(1, Math.max(0, Number.isFinite(ratio) ? ratio : 0));
  const exact = r * w;
  const whole = Math.floor(exact);
  const half = exact - whole >= 0.5;
  const fill = o.fill ?? STYLES.accent;
  s.hline(x, y, w, '━', STYLES.track);
  s.hline(x, y, whole, '━', fill);
  if (half && whole < w) s.put(x + whole, y, '╸', fill);
  if (o.marker !== undefined) {
    const mx = Math.min(w - 1, Math.max(0, Math.floor(Math.min(1, Math.max(0, o.marker)) * w)));
    s.put(x + mx, y, '┃', STYLES.strong);
  }
}

const EIGHTHS = [' ', '▁', '▂', '▃', '▄', '▅', '▆', '▇', '█'] as const;

/**
 * Vertical bars, one per value, `h` rows tall, with a baseline row under them. `muted[i]` draws bar i
 * in the dim color (the battery history grays out the hours the screen was off); `marks[i]` lights
 * a segment of the baseline.
 */
export function barHistory(
  s: Screen,
  x: number,
  y: number,
  w: number,
  h: number,
  values: readonly number[],
  o: { readonly max?: number; readonly muted?: readonly boolean[]; readonly marks?: readonly boolean[] } = {}
): void {
  const n = values.length;
  if (n === 0 || w <= 0 || h <= 0) return;
  const max = o.max ?? Math.max(1, ...values);
  const slot = Math.max(1, Math.floor(w / n));
  const barW = slot > 1 ? slot - 1 : 1;
  const total = Math.min(w, slot * n);
  const offset = Math.floor((w - total) / 2);
  for (let i = 0; i < n; i++) {
    const bx = x + offset + i * slot;
    const v = Math.max(0, values[i] ?? 0);
    const eighths = v === 0 ? 0 : Math.max(1, Math.round((v / max) * h * 8));
    const st: Style = o.muted?.[i] === true ? { fg: COLORS.dim } : { fg: COLORS.accent };
    for (let row = 0; row < h; row++) {
      const fromBottom = h - 1 - row;
      const cellEighths = Math.max(0, Math.min(8, eighths - fromBottom * 8));
      if (cellEighths > 0) s.hline(bx, y + row, barW, EIGHTHS[cellEighths]!, st);
    }
    // A quiet hour keeps a faint stub, so the row of bars reads as a row of hours.
    if (eighths === 0 && o.muted?.[i] === true) s.hline(bx, y + h - 1, barW, '▁', st);
    s.hline(bx, y + h, barW, '▔', o.marks?.[i] === true ? { fg: COLORS.accent } : STYLES.track);
  }
}

/** A 4-column switch: the knob sits left when off (muted) and right when on (accent). */
export function toggle(s: Screen, x: number, y: number, on: boolean, focused = false): void {
  const track: Style = { bg: focused ? COLORS.frame : COLORS.track };
  const knob: Style = { bg: on ? COLORS.accent : COLORS.muted };
  s.put(x, y, '    ', track);
  s.put(on ? x + 2 : x, y, '  ', knob);
}

export interface ButtonSpec {
  readonly label: string;
  readonly icon?: string;
}

/** A row of 3-row bordered buttons that share `w` columns; the selected one is drawn in the accent colors. */
export function buttons(s: Screen, x: number, y: number, w: number, specs: readonly ButtonSpec[], selected: number, focused: boolean): void {
  const gap = 1;
  const bw = Math.max(6, Math.floor((w - gap * (specs.length - 1)) / specs.length));
  specs.forEach((spec, i) => {
    const bx = x + i * (bw + gap);
    const sel = i === selected;
    const edge: Style = sel ? { fg: focused ? COLORS.focus : COLORS.accent } : STYLES.frame;
    const rect: Rect = { x: bx, y, w: bw, h: 3 };
    s.fill(rect, sel ? { bg: COLORS.selectBg } : {});
    s.put(bx, y, `┌${'─'.repeat(bw - 2)}┐`, edge);
    s.put(bx, y + 1, '│', edge);
    s.put(bx + bw - 1, y + 1, '│', edge);
    s.put(bx, y + 2, `└${'─'.repeat(bw - 2)}┘`, edge);
    const text = `${spec.icon !== undefined ? `${spec.icon} ` : ''}${spec.label}`;
    const tw = Math.min(bw - 2, displayWidth(text));
    s.put(bx + 1 + Math.floor((bw - 2 - tw) / 2), y + 1, truncate(text, bw - 2), sel ? STYLES.strong : STYLES.text);
  });
}

const BIG: Readonly<Record<string, readonly [string, string, string]>> = {
  '0': ['┏━┓', '┃ ┃', '┗━┛'],
  '1': [' ╻ ', ' ┃ ', ' ╹ '],
  '2': ['╺━┓', '┏━┛', '┗━╸'],
  '3': ['╺━┓', ' ━┫', '╺━┛'],
  '4': ['╻ ╻', '┗━┫', '  ╹'],
  '5': ['┏━╸', '┗━┓', '╺━┛'],
  '6': ['┏━╸', '┣━┓', '┗━┛'],
  '7': ['╺━┓', '  ┃', '  ╹'],
  '8': ['┏━┓', '┣━┫', '┗━┛'],
  '9': ['┏━┓', '┗━┫', '╺━┛'],
  '%': ['o ╱', ' ╱ ', '╱ o'],
  '.': ['   ', '   ', ' ▪ '],
  '-': ['   ', '╺━╸', '   '],
  ' ': ['   ', '   ', '   '],
};

/** Columns `bigText(text)` takes. */
export function bigWidth(text: string): number {
  return Math.max(0, [...text].length * 4 - 1);
}

/** Three-row digits for a headline number such as "21%"; characters outside 0-9 % . - draw blank. */
export function bigText(s: Screen, x: number, y: number, text: string, st: Style = STYLES.strong): void {
  let cx = x;
  for (const ch of text) {
    const glyph = BIG[ch] ?? BIG[' ']!;
    for (let row = 0; row < 3; row++) s.put(cx, y + row, glyph[row]!, st);
    cx += 4;
  }
}

/**
 * A one-line text input: the text, scrolled so the cursor stays visible, or the placeholder when
 * empty. Returns the screen column the cursor belongs at.
 */
export function inputLine(
  s: Screen,
  x: number,
  y: number,
  w: number,
  value: string,
  cursor: number,
  placeholder: string,
  prompt = '> '
): number {
  s.put(x, y, prompt, STYLES.accentBold);
  const room = Math.max(1, w - displayWidth(prompt));
  const tx = x + displayWidth(prompt);
  if (value.length === 0) {
    s.put(tx, y, truncate(placeholder, room), STYLES.dim);
    return tx;
  }
  const chars = [...value];
  const cur = Math.min(Math.max(0, cursor), chars.length);
  let start = 0;
  while (start < cur && displayWidth(chars.slice(start, cur).join('')) >= room) start++;
  const shown = chars.slice(start).join('');
  s.put(tx, y, truncate(shown, room, ''), STYLES.text);
  return tx + displayWidth(chars.slice(start, cur).join(''));
}

/** Draws a centered dialog (cleared first) with a title, body lines and a hint line; returns its rectangle. */
export function dialog(
  s: Screen,
  title: string,
  body: readonly string[],
  hint: string,
  o: { readonly width?: number; readonly danger?: boolean } = {}
): Rect {
  const w = Math.min(s.cols - 2, Math.max(24, o.width ?? 60));
  const h = Math.min(s.rows - 2, body.length + 5);
  const r: Rect = { x: Math.floor((s.cols - w) / 2), y: Math.floor((s.rows - h) / 2), w, h };
  s.fill(r, { bg: COLORS.panelBg });
  const inner = box(s, r, true);
  const pad = inset(inner, 1, 0);
  s.put(pad.x, pad.y, truncate(title, pad.w), o.danger === true ? STYLES.dangerBold : STYLES.strong);
  body.slice(0, Math.max(0, h - 5)).forEach((line, i) => s.put(pad.x, pad.y + 2 + i, truncate(line, pad.w), STYLES.text));
  s.put(pad.x, inner.y + inner.h - 1, truncate(hint, pad.w), STYLES.muted);
  return r;
}

/** One selectable list row: a marker, then `cells` laid out in fixed-width columns (a width of 0 takes the rest). */
export function listRow(
  s: Screen,
  x: number,
  y: number,
  w: number,
  selected: boolean,
  cells: readonly { readonly text: string; readonly width: number; readonly style?: Style; readonly align?: 'left' | 'right' }[]
): void {
  const rowStyle: Style = selected ? STYLES.select : {};
  s.fill({ x, y, w, h: 1 }, selected ? { bg: COLORS.selectBg } : {});
  s.put(x, y, selected ? '▌' : ' ', { fg: COLORS.focus, ...(selected ? { bg: COLORS.selectBg } : {}) });
  const fixed = cells.reduce((sum, c) => sum + c.width + (c.width > 0 ? 1 : 0), 0);
  let cx = x + 2;
  for (const c of cells) {
    const cw = c.width > 0 ? c.width : Math.max(1, w - 2 - fixed);
    const text = c.align === 'right' ? ' '.repeat(Math.max(0, cw - displayWidth(c.text))) + truncate(c.text, cw) : padEnd(c.text, cw);
    s.put(cx, y, text, { ...(selected ? { bg: COLORS.selectBg } : {}), ...(c.style ?? rowStyle) });
    cx += cw + 1;
    if (cx >= x + w) break;
  }
}
