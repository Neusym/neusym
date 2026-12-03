import { charWidth, sanitize } from './text.js';

/** A color as 0xRRGGBB. */
export type Rgb = number;

export interface Style {
  readonly fg?: Rgb;
  readonly bg?: Rgb;
  readonly bold?: boolean;
  readonly dim?: boolean;
  readonly italic?: boolean;
  readonly underline?: boolean;
  readonly inverse?: boolean;
}

export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

/** 24 = truecolor, 8 = the 256-color palette, 0 = attributes only (no color). */
export type ColorDepth = 24 | 8 | 0;

interface Cell {
  /** The character drawn here; `''` marks the second column of a wide character. */
  readonly ch: string;
  readonly style: Style;
  readonly key: string;
}

function styleKey(st: Style): string {
  return `${st.fg ?? ''}|${st.bg ?? ''}|${st.bold ? 'b' : ''}${st.dim ? 'd' : ''}${st.italic ? 'i' : ''}${st.underline ? 'u' : ''}${st.inverse ? 'r' : ''}`;
}

/** A fixed-size grid of styled cells: the whole screen is drawn into one, then diffed against the last frame. */
export class Screen {
  readonly cols: number;
  readonly rows: number;
  private readonly base: Style;
  private readonly cells: Cell[];

  constructor(cols: number, rows: number, base: Style = {}) {
    this.cols = Math.max(1, Math.floor(cols));
    this.rows = Math.max(1, Math.floor(rows));
    this.base = base;
    const blank: Cell = { ch: ' ', style: base, key: styleKey(base) };
    this.cells = new Array<Cell>(this.cols * this.rows).fill(blank);
  }

  get(x: number, y: number): Cell | undefined {
    if (x < 0 || y < 0 || x >= this.cols || y >= this.rows) return undefined;
    return this.cells[y * this.cols + x];
  }

  private set(x: number, y: number, ch: string, st: Style): void {
    if (x < 0 || y < 0 || x >= this.cols || y >= this.rows) return;
    const merged: Style = { ...this.base, ...st };
    this.cells[y * this.cols + x] = { ch, style: merged, key: styleKey(merged) };
  }

  /**
   * Draws `text` at (x, y), clipped to the screen and, when given, to `clip`. Text is sanitized, so
   * control characters never reach the terminal. Returns the columns used.
   */
  put(x: number, y: number, text: string, st: Style = {}, clip?: Rect): number {
    const left = Math.max(0, clip?.x ?? 0);
    const right = Math.min(this.cols, clip ? clip.x + clip.w : this.cols);
    const top = Math.max(0, clip?.y ?? 0);
    const bottom = Math.min(this.rows, clip ? clip.y + clip.h : this.rows);
    if (y < top || y >= bottom) return 0;
    let cx = Math.floor(x);
    let used = 0;
    for (const ch of sanitize(text)) {
      const w = charWidth(ch.codePointAt(0)!);
      if (w === 0) continue;
      if (cx + w > right) break;
      if (cx >= left) {
        this.set(cx, y, ch, st);
        if (w === 2) this.set(cx + 1, y, '', st);
      } else if (cx + w > left && w === 2) {
        this.set(left, y, ' ', st);
      }
      cx += w;
      used += w;
    }
    return used;
  }

  /** Fills a rectangle with one character and style. */
  fill(r: Rect, st: Style = {}, ch = ' '): void {
    for (let yy = r.y; yy < r.y + r.h; yy++) for (let xx = r.x; xx < r.x + r.w; xx++) this.set(xx, yy, ch, st);
  }

  hline(x: number, y: number, w: number, ch: string, st: Style = {}): void {
    for (let i = 0; i < w; i++) this.set(x + i, y, ch, st);
  }

  vline(x: number, y: number, h: number, ch: string, st: Style = {}): void {
    for (let i = 0; i < h; i++) this.set(x, y + i, ch, st);
  }

  /** The screen as plain text, one string per row, trailing spaces kept (for tests and snapshots). */
  lines(): string[] {
    const out: string[] = [];
    for (let y = 0; y < this.rows; y++) {
      let line = '';
      for (let x = 0; x < this.cols; x++) line += this.cells[y * this.cols + x]!.ch;
      out.push(line);
    }
    return out;
  }
}

const CSI = '\x1b[';

/** The nearest entry of the xterm 256-color palette for a 0xRRGGBB color. */
export function rgbTo256(rgb: Rgb): number {
  const r = (rgb >> 16) & 0xff;
  const g = (rgb >> 8) & 0xff;
  const b = rgb & 0xff;
  if (Math.abs(r - g) < 10 && Math.abs(g - b) < 10) {
    const avg = (r + g + b) / 3;
    if (avg < 4) return 16;
    if (avg > 246) return 231;
    return 232 + Math.min(23, Math.round(((avg - 8) / 247) * 24));
  }
  const q = (v: number) => (v < 48 ? 0 : v < 115 ? 1 : Math.min(5, Math.floor((v - 35) / 40)));
  return 16 + 36 * q(r) + 6 * q(g) + q(b);
}

function sgr(st: Style, depth: ColorDepth): string {
  const codes: string[] = ['0'];
  if (st.bold) codes.push('1');
  if (st.dim) codes.push('2');
  if (st.italic) codes.push('3');
  if (st.underline) codes.push('4');
  if (st.inverse) codes.push('7');
  if (depth === 24) {
    if (st.fg !== undefined) codes.push(`38;2;${(st.fg >> 16) & 0xff};${(st.fg >> 8) & 0xff};${st.fg & 0xff}`);
    if (st.bg !== undefined) codes.push(`48;2;${(st.bg >> 16) & 0xff};${(st.bg >> 8) & 0xff};${st.bg & 0xff}`);
  } else if (depth === 8) {
    if (st.fg !== undefined) codes.push(`38;5;${rgbTo256(st.fg)}`);
    if (st.bg !== undefined) codes.push(`48;5;${rgbTo256(st.bg)}`);
  }
  return `${CSI}${codes.join(';')}m`;
}

/**
 * The terminal bytes that turn what `prev` shows into `next`: only the changed span of each changed
 * row is written. With no `prev` (or another size) the whole screen is cleared and redrawn. The frame
 * is wrapped in synchronized-output markers, which terminals that do not know them ignore.
 */
export function renderDiff(prev: Screen | undefined, next: Screen, depth: ColorDepth): string {
  const full = prev === undefined || prev.cols !== next.cols || prev.rows !== next.rows;
  let out = `${CSI}?2026h`;
  if (full) out += `${CSI}0m${CSI}2J`;
  let current = '';
  for (let y = 0; y < next.rows; y++) {
    let first = -1;
    let last = -1;
    for (let x = 0; x < next.cols; x++) {
      const a = next.get(x, y)!;
      const b = full ? undefined : prev.get(x, y);
      if (b === undefined || a.ch !== b.ch || a.key !== b.key) {
        if (first < 0) first = x;
        last = x;
      }
    }
    if (first < 0) continue;
    // A change inside a wide character redraws the whole character.
    if (first > 0 && next.get(first, y)!.ch === '') first -= 1;
    out += `${CSI}${y + 1};${first + 1}H`;
    for (let x = first; x <= last; x++) {
      const cell = next.get(x, y)!;
      if (cell.ch === '') continue;
      if (cell.key !== current) {
        out += sgr(cell.style, depth);
        current = cell.key;
      }
      out += cell.ch;
    }
  }
  out += `${CSI}0m${CSI}?2026l`;
  return out;
}

/** Moves the cursor to a 0-based column and row and shows it. */
export function showCursor(x: number, y: number): string {
  return `${CSI}${y + 1};${x + 1}H${CSI}?25h`;
}

export const HIDE_CURSOR = `${CSI}?25l`;
/** Switches to the alternate screen, hides the cursor, enables bracketed paste and mouse wheel reporting. */
export const ENTER_TERMINAL = `${CSI}?1049h${CSI}?25l${CSI}?2004h${CSI}?1000h${CSI}?1006h`;
/** Undoes `ENTER_TERMINAL` and restores the cursor and colors. */
export const LEAVE_TERMINAL = `${CSI}?1006l${CSI}?1000l${CSI}?2004l${CSI}?25h${CSI}0m${CSI}?1049l`;

/** How many colors the terminal shows, from the environment (`NO_COLOR`, `COLORTERM`, `TERM`). */
export function detectColorDepth(env: Readonly<Record<string, string | undefined>>): ColorDepth {
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== '') return 0;
  const ct = (env.COLORTERM ?? '').toLowerCase();
  if (ct.includes('truecolor') || ct.includes('24bit')) return 24;
  const term = (env.TERM ?? '').toLowerCase();
  if (term === 'dumb') return 0;
  if (term.includes('256color') || term.includes('direct')) return term.includes('direct') ? 24 : 8;
  return env.TERM_PROGRAM !== undefined ? 24 : 8;
}
