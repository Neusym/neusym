import type { CliProviderLimit } from '@neusym/contract-cli-harness';
import type { JsonRpcRemoteError } from './json-rpc-stdio.js';

/**
 * A short final reply that says the provider refused the turn for a limit, for an agent that reports
 * its limit as an ordinary reply and a normal end of turn (see `matchReplyNotice`).
 */
export interface AcpReplyNotice {
  /** A regular expression (case-insensitive) that must match from the start of the trimmed reply. */
  readonly pattern: string;
  /**
   * A regular expression (case-insensitive) that finds the reset in the reply. Its first capture
   * group (else the whole match) is a wait (`4h23m35s`, `45m`, `2 hours 5 minutes`), a time of day
   * (`3pm`, `15:30`, `3:30 PM`, with an IANA time zone in parentheses after it, `3pm (Europe/Istanbul)`,
   * else the host's), or an ISO-8601 timestamp. Without one, or when it reads nothing, the executor's
   * `limitWaitMs` applies.
   */
  readonly resetPattern?: string;
  /** The trimmed reply must be shorter than this many characters (default 400). */
  readonly maxChars?: number;
}

/** The default `AcpReplyNotice.maxChars`. */
export const DEFAULT_REPLY_NOTICE_MAX_CHARS = 400;

/**
 * How an adapter's agent says its model provider refused the turn for a usage or rate limit, as the
 * operator configures it: each agent reports it differently, so nothing here is built in. The error
 * the agent answers the prompt request with is what counts: a match there makes every run for the
 * adapter wait. Reply text is looked at only through `replyNotices`, and a match there holds back
 * only the run that met it, since a model can write any text.
 */
export interface AcpLimitSignals {
  /** JSON-RPC error codes that mean a limit (Claude Code's adapter 0.117: -32003 "Quota exceeded"). */
  readonly errorCodes?: readonly number[];
  /** A field of the error's `data` (dotted path) equal to one of `values` (Claude Code's adapter: `errorKind` `rate_limit`). */
  readonly errorDataFields?: readonly { readonly path: string; readonly values: readonly string[] }[];
  /** Case-insensitive substrings of the error's message. */
  readonly errorMessages?: readonly string[];
  /**
   * Dotted paths in the error's `data` holding when the limit resets, tried in order: an ISO-8601
   * time, or a number of epoch seconds (below 10^11) or milliseconds.
   */
  readonly resetTimeFields?: readonly string[];
  /**
   * Short final replies that mean a limit (`AcpReplyNotice`). A reply is one only when its turn
   * ended normally (stop reason `end_turn`) with no tool call, the whole trimmed reply is shorter
   * than `maxChars`, and `pattern` matches from its start. Checked before the run's final-reply check.
   */
  readonly replyNotices?: readonly AcpReplyNotice[];
}

/** The value at a dotted `path` of `root` (object keys only), or undefined. */
function valueAt(root: unknown, path: string): unknown {
  let at: unknown = root;
  for (const key of path.split('.')) {
    if (at === null || typeof at !== 'object' || Array.isArray(at) || !Object.hasOwn(at, key)) return undefined;
    at = (at as Record<string, unknown>)[key];
  }
  return at;
}

/** Epoch milliseconds from an ISO-8601 string, or from epoch seconds or milliseconds. */
function resetTimeMs(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value < 1e11 ? Math.round(value * 1000) : Math.round(value);
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const asNumber = Number(value);
    if (Number.isFinite(asNumber)) return resetTimeMs(asNumber);
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

/**
 * The provider limit `err` (the agent's error answer to the prompt request) reports under `signals`,
 * or undefined when none of them matches (or none are configured).
 */
export function matchProviderLimit(signals: AcpLimitSignals | undefined, err: JsonRpcRemoteError): CliProviderLimit | undefined {
  if (signals === undefined) return undefined;
  let signal: string | undefined;
  if (signals.errorCodes?.includes(err.rpcCode)) {
    signal = `rpc-code:${err.rpcCode}`;
  }
  for (const field of signals.errorDataFields ?? []) {
    if (signal !== undefined) break;
    const value = valueAt(err.rpcData, field.path);
    if (typeof value === 'string' && field.values.includes(value)) signal = `error-data:${field.path}=${value}`;
  }
  if (signal === undefined) {
    const message = err.message.toLowerCase();
    if ((signals.errorMessages ?? []).some((s) => s.length > 0 && message.includes(s.toLowerCase()))) signal = 'error-message';
  }
  if (signal === undefined) return undefined;
  for (const path of signals.resetTimeFields ?? []) {
    const at = resetTimeMs(valueAt(err.rpcData, path));
    if (at !== undefined) return { signal, resetsAtMs: at };
  }
  return { signal };
}

/**
 * Refuses, with the adapter named, reply notice patterns that do not compile: a broken pattern must
 * fail when the driver is created, not let every notice through as an ordinary reply.
 */
export function assertReplyNoticesCompile(adapter: string, signals: AcpLimitSignals | undefined): void {
  for (const [i, notice] of (signals?.replyNotices ?? []).entries()) {
    for (const [field, source] of [
      ['pattern', notice.pattern],
      ['resetPattern', notice.resetPattern],
    ] as const) {
      if (source === undefined) continue;
      try {
        new RegExp(source, 'i');
      } catch (err) {
        throw new Error(
          `ACP adapter "${adapter}": limitSignals.replyNotices[${i}].${field} is not a valid regular expression (${err instanceof Error ? err.message : String(err)}).`
        );
      }
    }
  }
}

/**
 * The limit a turn's final reply announces under `signals.replyNotices`, or undefined. The caller
 * asks only for a turn that ended normally, made no tool call, and kept its whole reply. The limit
 * says it came from reply text (`fromReplyText`), so the executor holds back only this run; a reset
 * is given as a wait from `nowMs` (`resetsInMs`).
 */
export function matchReplyNotice(signals: AcpLimitSignals | undefined, reply: string, nowMs: number): CliProviderLimit | undefined {
  const notices = signals?.replyNotices ?? [];
  const text = reply.trim();
  if (notices.length === 0 || text.length === 0) return undefined;
  for (const [i, notice] of notices.entries()) {
    if (text.length >= (notice.maxChars ?? DEFAULT_REPLY_NOTICE_MAX_CHARS)) continue;
    if (!new RegExp(`^(?:${notice.pattern})`, 'i').test(text)) continue;
    const resetsInMs = notice.resetPattern !== undefined ? replyResetWaitMs(text, notice.resetPattern, nowMs) : undefined;
    return { signal: `reply-notice:${i}`, fromReplyText: true, ...(resetsInMs !== undefined ? { resetsInMs } : {}) };
  }
  return undefined;
}

/** The wait until the reset `resetPattern` finds in `text`, in ms from `nowMs`, or undefined. */
export function replyResetWaitMs(text: string, resetPattern: string, nowMs: number): number | undefined {
  const match = new RegExp(resetPattern, 'i').exec(text);
  if (match === null) return undefined;
  const said = (match[1] ?? match[0]).trim().replace(/[.,;!]+$/, '').trim();
  if (said.length === 0) return undefined;
  const waitMs = durationMs(said) ?? timeOfDayWaitMs(said, nowMs) ?? timestampWaitMs(said, nowMs);
  return waitMs !== undefined && waitMs <= MAX_RESET_WAIT_MS ? waitMs : undefined;
}

const DURATION =
  /^(?:(\d+)\s*d(?:ays?)?\s*)?(?:(\d+)\s*h(?:ours?|rs?)?\s*)?(?:(\d+)\s*m(?:in(?:ute)?s?)?\s*)?(?:(\d+)\s*s(?:ec(?:ond)?s?)?)?$/i;

/** `4h23m35s`, `45m`, `2 hours 5 minutes`, `1d 2h` as milliseconds; undefined for anything else. */
function durationMs(said: string): number | undefined {
  const match = DURATION.exec(said.replace(/,|\band\b/gi, ' ').replace(/\s+/g, ' ').trim());
  if (match === null || match.slice(1).every((part) => part === undefined)) return undefined;
  const [days, hours, minutes, seconds] = match.slice(1).map((part) => (part === undefined ? 0 : Number(part)));
  return (((days! * 24 + hours!) * 60 + minutes!) * 60 + seconds!) * 1000;
}

// The last dot of `p.m.` may be gone: it also ends a sentence, whose punctuation is taken off first.
const TIME_OF_DAY = /^(\d{1,2})(?::(\d{2}))?\s*(am|pm|a\.m\.?|p\.m\.?)?\s*(?:\(([^()]+)\))?$/i;

/**
 * A time of day that passed this recently is the reset itself, not tomorrow's: the notice took a
 * moment to arrive, or the clocks differ. The run asks again after `JUST_RESET_WAIT_MS`; still
 * refused, it reads the next notice.
 */
const JUST_RESET_MS = 10 * 60_000;
const JUST_RESET_WAIT_MS = 60_000;

/** The longest wait or furthest reset read: past it, what was read is not a limit's reset. */
const MAX_RESET_WAIT_MS = 366 * 86_400_000;

/**
 * The wait until the next `3pm`, `15:30` or `3:30 PM`, in the IANA zone named after it in
 * parentheses or else the host's own; undefined for anything else (a bare number is no time).
 */
function timeOfDayWaitMs(said: string, nowMs: number): number | undefined {
  const match = TIME_OF_DAY.exec(said);
  if (match === null) return undefined;
  const [, h, m, meridiem, zone] = match;
  if (m === undefined && meridiem === undefined) return undefined;
  let hour = Number(h);
  const minute = m === undefined ? 0 : Number(m);
  if (minute > 59) return undefined;
  if (meridiem !== undefined) {
    if (hour < 1 || hour > 12) return undefined;
    const pm = meridiem.toLowerCase().startsWith('p');
    hour = (hour % 12) + (pm ? 12 : 0);
  } else if (hour > 23) {
    return undefined;
  }
  const nowSeconds = secondsOfDayIn(nowMs, zone?.trim());
  if (nowSeconds === undefined) return undefined;
  let wait = hour * 3600 + minute * 60 - nowSeconds;
  if (wait < 0 && wait * 1000 > -JUST_RESET_MS) return JUST_RESET_WAIT_MS;
  if (wait <= 0) wait += 86_400;
  return wait * 1000;
}

/** The time of day at `nowMs` on the wall clock of `timeZone` (the host's when undefined), in seconds. */
function secondsOfDayIn(nowMs: number, timeZone: string | undefined): number | undefined {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      ...(timeZone !== undefined ? { timeZone } : {}),
      hourCycle: 'h23',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).formatToParts(new Date(nowMs));
    const part = (type: string): number => Number(parts.find((p) => p.type === type)?.value ?? NaN);
    const seconds = part('hour') * 3600 + part('minute') * 60 + part('second');
    return Number.isFinite(seconds) ? seconds : undefined;
  } catch {
    // An unknown time zone: the reset cannot be read.
    return undefined;
  }
}

/** The wait until an ISO-8601 timestamp (with a date), at least 0; undefined for anything else. */
function timestampWaitMs(said: string, nowMs: number): number | undefined {
  if (!/^\d{4}-\d{2}-\d{2}/.test(said)) return undefined;
  const at = Date.parse(said);
  return Number.isFinite(at) ? Math.max(0, at - nowMs) : undefined;
}
