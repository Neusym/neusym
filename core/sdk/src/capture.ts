import type { RuntimeContext } from './context.js';

/**
 * How much of a piece of work the kits that observe and learn (spans, run and session summaries,
 * telemetry export, eval recordings) may keep. Ordered from least to most:
 * - `none`: nothing beyond the platform's own records (tasks, runs, the event log, audit). No spans
 *   are recorded, no summaries are built, and the work carries no session id.
 * - `metadata`: ids, statuses, codes, counts, timings and costs. Never content.
 * - `content`: also content (prompts, tool arguments and results, answers, feedback text), always
 *   redacted through `secrets@1` when it is bound.
 *
 * Safety never depends on it: guards, fencing, the event log and audit run the same at every level.
 */
export type CaptureLevel = 'none' | 'metadata' | 'content';

export const CAPTURE_LEVELS: readonly CaptureLevel[] = ['none', 'metadata', 'content'];

/** Which spans the kernel records: every stage and event delivery, only points and kit spans, or none. */
export type SpanDetail = 'stages' | 'points' | 'off';

export const SPAN_DETAILS: readonly SpanDetail[] = ['stages', 'points', 'off'];

/**
 * A workspace's observation settings (`workspace.json` `observe`). Each one only ever narrows: a
 * tenant's and a request's capture can be lower than the workspace's, never higher.
 */
export interface ObserveSettings {
  /** The most any work in this workspace may capture (default `content`). */
  readonly capture?: CaptureLevel;
  /** Per-tenant ceilings below the workspace's, keyed by tenant id. */
  readonly tenantCapture?: Readonly<Record<string, CaptureLevel>>;
  /** Which spans are recorded (default `stages`). */
  readonly spans?: SpanDetail;
  /** Whether work may carry a session id linking it to other work (default `true`). */
  readonly sessions?: boolean;
}

/** A session id: 1-128 characters, letters, digits and `.`, `_`, `:`, `-`, starting with a letter or digit. */
export const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export function isCaptureLevel(value: unknown): value is CaptureLevel {
  return typeof value === 'string' && (CAPTURE_LEVELS as readonly string[]).includes(value);
}

export function isSpanDetail(value: unknown): value is SpanDetail {
  return typeof value === 'string' && (SPAN_DETAILS as readonly string[]).includes(value);
}

export function isValidSessionId(value: unknown): value is string {
  return typeof value === 'string' && SESSION_ID_PATTERN.test(value);
}

function rank(level: CaptureLevel): number {
  return CAPTURE_LEVELS.indexOf(level);
}

/** The lowest of the levels given (absent ones are ignored); `content` when none is given. */
export function narrowestCapture(...levels: readonly (CaptureLevel | undefined)[]): CaptureLevel {
  let out: CaptureLevel = 'content';
  for (const level of levels) {
    if (level !== undefined && rank(level) < rank(out)) out = level;
  }
  return out;
}

/** Whether `level` (absent means `content`) allows keeping what `needed` describes. */
export function captureAllows(level: CaptureLevel | undefined, needed: CaptureLevel): boolean {
  return rank(level ?? 'content') >= rank(needed);
}

/** What a context may capture: its `capture`, or `content` when it has none. */
export function captureOf(ctx: Pick<RuntimeContext, 'capture'>): CaptureLevel {
  return ctx.capture ?? 'content';
}
