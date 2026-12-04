/**
 * Incremental sliding-window redactor for streamed model deltas.
 *
 * Instead of re-redacting the full accumulated response from index 0 on every token (which is
 * O(N^2) and corrupts emitted offsets whenever a completed secret shrinks to `[REDACTED]`), each
 * channel retains only the unemitted raw tail (`pending`):
 *
 * 1. Holdback size scales dynamically with the tenant's longest known secret (`minHoldback()`),
 *    never below `MIN_STREAM_REDACT_LOOKBEHIND` and capped at `MAX_STREAM_HOLDBACK_CHARS` so buffer
 *    growth stays bounded.
 * 2. Cut points never split an unfinished non-whitespace token (up to `MAX_TOKEN_HOLDBACK_CHARS`,
 *    protecting JWTs, OAuth/AWS tokens, and variable-length API keys like `sk-proj-...`) or an open
 *    PEM private-key block (`-----BEGIN ...` without a closing `-----END ...-----`, up to
 *    `MAX_PEM_HOLDBACK_CHARS`).
 * 3. Before emitting `pending.slice(0, cut)`, we verify `redact(head) + redact(tail) === redact(all)`
 *    so any multi-word secret straddling `cut` is held until it closes cleanly, while the retained
 *    `pending` tail stays raw and unmutated so partial regex matches never corrupt subsequent chunks.
 */

export const MIN_STREAM_REDACT_LOOKBEHIND = 128;
export const MAX_TOKEN_HOLDBACK_CHARS = 8_192;
export const MAX_PEM_HOLDBACK_CHARS = 16_384;
export const MAX_STREAM_HOLDBACK_CHARS = 65_536;

const PEM_BEGIN_MARKER = '-----BEGIN';
const PEM_END_MARKER = '-----END';
const MAX_STRADDLE_CANDIDATES = 128;

const isWhitespaceChar = (ch: string): boolean => ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v';

const isDelimiterChar = (ch: string): boolean =>
  ch === '"' || ch === "'" || ch === ',' || ch === ';' || ch === '}' || ch === ']' || ch === ')' || ch === '>';

function computeSafeCut(pending: string, holdback: number): number {
  let cut = pending.length - holdback;
  if (cut <= 0) return 0;

  // Hold back any open PEM block (`-----BEGIN` without a completed `-----END ...-----` after it).
  const lastBegin = pending.lastIndexOf(PEM_BEGIN_MARKER);
  if (lastBegin >= 0 && pending.length - lastBegin <= MAX_PEM_HOLDBACK_CHARS) {
    const endIdx = pending.indexOf(PEM_END_MARKER, lastBegin + PEM_BEGIN_MARKER.length);
    const hasClosedEnd = endIdx >= 0 && pending.indexOf('-----', endIdx + PEM_END_MARKER.length) >= 0;
    if (!hasClosedEnd) {
      cut = Math.min(cut, lastBegin);
    }
  }
  if (cut <= 0) return 0;

  // Avoid cutting in the middle of a contiguous non-whitespace token (JWTs, API keys, session tokens).
  if (cut < pending.length && !isWhitespaceChar(pending[cut - 1]!) && !isWhitespaceChar(pending[cut]!)) {
    const minBack = Math.max(0, pending.length - MAX_TOKEN_HOLDBACK_CHARS);
    let back = cut - 1;
    while (back > minBack && !isWhitespaceChar(pending[back - 1]!)) {
      back--;
    }
    if (back === 0 && pending.length <= MAX_TOKEN_HOLDBACK_CHARS) {
      return 0;
    }
    if (back > 0 && isWhitespaceChar(pending[back - 1]!)) {
      return back;
    }
    // Unbroken run exceeded MAX_TOKEN_HOLDBACK_CHARS: prefer a punctuation delimiter before `cut` if nearby.
    for (let d = cut - 1; d > minBack; d--) {
      if (isDelimiterChar(pending[d - 1]!)) return d;
    }
  }
  return cut;
}

function lastSafeSplitLimit(pending: string): number {
  for (let i = pending.length - 1; i >= 0; i--) {
    const ch = pending[i]!;
    if (isWhitespaceChar(ch) || isDelimiterChar(ch)) {
      return i + 1;
    }
  }
  return 0;
}

function findCleanSplitAfter(
  pending: string,
  cut: number,
  limit: number,
  redactedAll: string,
  redactText: (text: string) => string
): number | undefined {
  if (limit <= cut) return undefined;
  const tested = new Set<number>();
  const probe = (k: number): boolean => {
    if (k <= cut || k > limit || tested.has(k)) return false;
    tested.add(k);
    return redactText(pending.slice(0, k)) + redactText(pending.slice(k)) === redactedAll;
  };

  let checks = 0;
  for (let i = cut; i < limit && checks < MAX_STRADDLE_CANDIDATES; i++) {
    const ch = pending[i]!;
    if (isWhitespaceChar(ch) || isDelimiterChar(ch)) {
      // Split right before or after a delimiter/whitespace boundary to cleanly terminate a straddling secret.
      if (i > cut && probe(i)) return i;
      checks++;
      if (probe(i + 1)) return i + 1;
      checks++;
    }
  }
  if (probe(limit)) return limit;
  return undefined;
}

export interface StreamChannelRedactor {
  push(delta: string): string;
  flush(): string;
}

export function createStreamChannelRedactor(
  redactText: (text: string) => string,
  getMinHoldback: () => number = () => 0
): StreamChannelRedactor {
  let pending = '';

  return {
    push(delta: string): string {
      if (delta.length === 0) return '';
      pending += delta;
      const requestedHoldback = Math.max(MIN_STREAM_REDACT_LOOKBEHIND, Math.floor(getMinHoldback()));
      const holdback = Math.min(MAX_STREAM_HOLDBACK_CHARS, requestedHoldback);
      if (pending.length <= holdback) return '';

      let cut = computeSafeCut(pending, holdback);
      if (cut <= 0) {
        if (pending.length < MAX_STREAM_HOLDBACK_CHARS) return '';
        // Hard buffer ceiling reached: retain at most `holdback` chars (or half the cap) and flush the rest.
        const keep = Math.min(holdback, Math.floor(MAX_STREAM_HOLDBACK_CHARS / 2));
        cut = Math.max(1, pending.length - keep);
      }

      const rawHead = pending.slice(0, cut);
      const rawTail = pending.slice(cut);
      const redactedHead = redactText(rawHead);
      const redactedTail = redactText(rawTail);
      const redactedAll = redactText(pending);
      if (redactedAll === redactedHead + redactedTail) {
        pending = rawTail;
        return redactedHead;
      }

      // A secret straddles `cut`: advance past its closing boundary without mutating any unfinished trailing token.
      const limit = pending.length >= MAX_STREAM_HOLDBACK_CHARS ? pending.length - 1 : lastSafeSplitLimit(pending);
      const cleanSplit = findCleanSplitAfter(pending, cut, limit, redactedAll, redactText);
      if (cleanSplit !== undefined) {
        const out = redactText(pending.slice(0, cleanSplit));
        pending = pending.slice(cleanSplit);
        return out;
      }

      if (pending.length >= MAX_STREAM_HOLDBACK_CHARS) {
        pending = '';
        return redactedAll;
      }
      return '';
    },

    flush(): string {
      if (pending.length === 0) return '';
      const out = redactText(pending);
      pending = '';
      return out;
    },
  };
}
