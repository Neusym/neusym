import type { Style } from './screen.js';

/** Colors read off the reference panel: a near-black blue ground, warm peach ink, a periwinkle focus frame. */
export const COLORS = {
  bg: 0x050a1c,
  panelBg: 0x070c20,
  text: 0xf0c9a9,
  strong: 0xffe0c8,
  muted: 0x8c7f78,
  dim: 0x4a4048,
  track: 0x23283f,
  rule: 0x232842,
  frame: 0x3b3f66,
  focus: 0x7b80e0,
  accent: 0xe8b79a,
  selectBg: 0x151a35,
  ok: 0xa3d9a0,
  warn: 0xf2c35d,
  danger: 0xff7b6e,
} as const;

export const BASE_STYLE: Style = { fg: COLORS.text, bg: COLORS.bg };

export const STYLES = {
  text: { fg: COLORS.text },
  strong: { fg: COLORS.strong, bold: true },
  muted: { fg: COLORS.muted },
  dim: { fg: COLORS.dim },
  accent: { fg: COLORS.accent },
  accentBold: { fg: COLORS.accent, bold: true },
  label: { fg: COLORS.muted, bold: true },
  ok: { fg: COLORS.ok },
  warn: { fg: COLORS.warn },
  danger: { fg: COLORS.danger },
  dangerBold: { fg: COLORS.danger, bold: true },
  rule: { fg: COLORS.rule },
  frame: { fg: COLORS.frame },
  focus: { fg: COLORS.focus, bold: true },
  select: { fg: COLORS.strong, bg: COLORS.selectBg, bold: true },
  track: { fg: COLORS.track },
} as const satisfies Record<string, Style>;

/** Glyph and color for a task status, so every screen draws a status the same way. */
export function statusLook(status: string): { glyph: string; style: Style; label: string } {
  switch (status) {
    case 'running':
      return { glyph: '●', style: STYLES.ok, label: 'running' };
    case 'queued':
      return { glyph: '○', style: STYLES.muted, label: 'queued' };
    case 'waiting':
      return { glyph: '◐', style: STYLES.warn, label: 'needs you' };
    case 'reconciling':
      return { glyph: '◐', style: STYLES.warn, label: 'reconciling' };
    case 'completed':
      return { glyph: '✓', style: STYLES.accent, label: 'done' };
    case 'failed':
      return { glyph: '✕', style: STYLES.danger, label: 'failed' };
    case 'halted':
      return { glyph: '■', style: STYLES.warn, label: 'halted' };
    case 'blocked_output':
      return { glyph: '■', style: STYLES.danger, label: 'blocked' };
    default:
      return { glyph: '·', style: STYLES.muted, label: status };
  }
}
