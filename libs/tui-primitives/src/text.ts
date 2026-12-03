/**
 * Text helpers for a terminal grid: how many columns a string takes, how to cut and wrap it, and how
 * to make untrusted text safe to draw. Everything an agent, a task or an event can say reaches the
 * screen through `sanitize`, so control and escape sequences in it never reach the terminal.
 */

/** Replaces C0/C1 control characters (ESC included) and line breaks with a space. */
export function sanitize(text: string): string {
  if (/^[\x20-\x7e]*$/.test(text)) return text;
  let out = '';
  for (const ch of text) {
    const c = ch.codePointAt(0)!;
    out += c < 0x20 || (c >= 0x7f && c <= 0x9f) || c === 0x2028 || c === 0x2029 ? ' ' : ch;
  }
  return out;
}

/** Columns one code point takes: 0 for combining marks and joiners, 2 for East Asian wide and emoji, else 1. */
export function charWidth(cp: number): 0 | 1 | 2 {
  if (cp === 0) return 0;
  if (
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x200b && cp <= 0x200f) ||
    (cp >= 0x20d0 && cp <= 0x20ff) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    cp === 0xfeff
  ) {
    return 0;
  }
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1f64f) ||
    (cp >= 0x1f900 && cp <= 0x1f9ff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

/** Columns `text` takes (sanitized first). */
export function displayWidth(text: string): number {
  let w = 0;
  for (const ch of sanitize(text)) w += charWidth(ch.codePointAt(0)!);
  return w;
}

/** The longest prefix of `text` that fits `width` columns, ending in `…` when it had to cut. */
export function truncate(text: string, width: number, ellipsis = '…'): string {
  const clean = sanitize(text);
  if (width <= 0) return '';
  if (displayWidth(clean) <= width) return clean;
  const room = width - displayWidth(ellipsis);
  if (room <= 0) return ellipsis.slice(0, width);
  let out = '';
  let used = 0;
  for (const ch of clean) {
    const w = charWidth(ch.codePointAt(0)!);
    if (used + w > room) break;
    out += ch;
    used += w;
  }
  return out + ellipsis;
}

/** `text` cut or padded with spaces on the right to exactly `width` columns. */
export function padEnd(text: string, width: number): string {
  const cut = truncate(text, width);
  return cut + ' '.repeat(Math.max(0, width - displayWidth(cut)));
}

/** `text` cut or padded with spaces on the left to exactly `width` columns. */
export function padStart(text: string, width: number): string {
  const cut = truncate(text, width);
  return ' '.repeat(Math.max(0, width - displayWidth(cut))) + cut;
}

/** Word-wraps `text` to `width` columns (long words are split); at most `maxLines` lines, the last ending in `…`. */
export function wrap(text: string, width: number, maxLines = Number.POSITIVE_INFINITY): string[] {
  if (width <= 0) return [];
  const lines: string[] = [];
  for (const paragraph of text.split(/\r?\n/)) {
    let line = '';
    for (const word of sanitize(paragraph).split(/ +/).filter((x) => x.length > 0)) {
      let rest = word;
      while (displayWidth(rest) > width) {
        if (line.length > 0) {
          lines.push(line);
          line = '';
        }
        const piece = truncate(rest, width, '');
        lines.push(piece);
        rest = rest.slice(piece.length);
      }
      if (line.length === 0) line = rest;
      else if (displayWidth(line) + 1 + displayWidth(rest) <= width) line += ` ${rest}`;
      else {
        lines.push(line);
        line = rest;
      }
    }
    lines.push(line);
  }
  if (lines.length > maxLines) {
    const kept = lines.slice(0, maxLines);
    kept[maxLines - 1] = truncate(`${kept[maxLines - 1] ?? ''}…`.replace('……', '…'), width);
    if (!kept[maxLines - 1]!.endsWith('…')) kept[maxLines - 1] = truncate(`${kept[maxLines - 1]}…`, width);
    return kept;
  }
  return lines;
}

/** "2m 10s", "41s", "1h 05m", "3d 4h": a duration in ms in at most two units. */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '-';
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${String(m % 60).padStart(2, '0')}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}
