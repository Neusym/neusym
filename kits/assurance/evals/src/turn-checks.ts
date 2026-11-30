import type { RecordedToolCall, TurnCheckResult } from '@neusym/contract-evals';
import type { ContextItem } from '@neusym/sdk';

const DEFAULT_GROUNDED_NUMBERS_RATIO = 0.9;
const MAX_JSON_DECODE_DEPTH = 4;

interface ExtractedNumber {
  readonly raw: string;
  readonly value: number;
  readonly scaled: boolean;
}

const SCALE_MULTIPLIERS: Readonly<Record<string, number>> = {
  k: 1e3,
  m: 1e6,
  b: 1e9,
};

/**
 * Extracts multi-digit numbers, currency values, percentages, and scaled shorthand (`$1.58M`,
 * `275K`) from text. Ignores standalone single-digit integers (such as list markers or "2 items")
 * unless they carry currency/percent/decimal/scale markers.
 */
export function extractNumericClaims(text: string): ExtractedNumber[] {
  const results: ExtractedNumber[] = [];
  // Matches optional `-` and currency symbol (`$`, `€`, `£`, `¥`, `₺`), digits with optional comma groups and decimals, optional K/M/B or `%`.
  const pattern = /(?<![A-Za-z0-9_])(-?)([$€£¥₺]?)(-?)(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?([KMBkmb])?(%?)(?![A-Za-z0-9_])/g;
  for (const match of text.matchAll(pattern)) {
    const raw = match[0];
    const neg = (match[1] === '-' || match[3] === '-') && !(match[1] === '-' && match[3] === '-');
    const currency = match[2] ?? '';
    const intPart = (match[4] ?? '').replace(/,/g, '');
    const decPart = match[5];
    const scaleChar = (match[6] ?? '').toLowerCase();
    const pct = match[7] ?? '';

    const hasMarker = currency !== '' || decPart !== undefined || scaleChar !== '' || pct !== '';
    if (!hasMarker && intPart.length < 2) continue;

    const base = Number(decPart !== undefined ? `${intPart}.${decPart}` : intPart);
    if (!Number.isFinite(base)) continue;
    const multiplier = scaleChar !== '' ? (SCALE_MULTIPLIERS[scaleChar] ?? 1) : 1;
    const signed = (neg ? -1 : 1) * base * multiplier;
    results.push({
      raw,
      value: signed === 0 ? 0 : signed,
      scaled: scaleChar !== '',
    });
  }
  return results;
}

/**
 * Recursively flattens structured payloads into searchable text, decoding JSON-encoded strings
 * inside tool outputs up to `MAX_JSON_DECODE_DEPTH` levels so numbers nested inside stringified
 * JSON are still recognized as grounded sources.
 */
export function flattenSourceText(value: unknown, depth = 0, seen = new WeakSet<object>()): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (
      depth < MAX_JSON_DECODE_DEPTH &&
      ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']')))
    ) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        return `${value} ${flattenSourceText(parsed, depth + 1, seen)}`;
      } catch {
        return value;
      }
    }
    return value;
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) return '';
    seen.add(value);
    return value.map((item) => flattenSourceText(item, depth, seen)).join(' ');
  }
  if (typeof value === 'object') {
    if (seen.has(value)) return '';
    seen.add(value);
    return Object.entries(value as Record<string, unknown>)
      .map(([k, v]) => `${k} ${flattenSourceText(v, depth, seen)}`)
      .join(' ');
  }
  return '';
}

function isNumberGrounded(claim: ExtractedNumber, sourceNumbers: readonly ExtractedNumber[]): boolean {
  for (const src of sourceNumbers) {
    if (claim.value === src.value) return true;
    // Scaled shorthand (e.g. `$1.58M` vs `1575000`, `275K` vs `274,812`) permits 1.5% rounding drift.
    if (claim.scaled || src.scaled) {
      const denom = Math.max(Math.abs(claim.value), Math.abs(src.value), 1);
      if (Math.abs(claim.value - src.value) / denom <= 0.015) return true;
    }
  }
  return false;
}

/**
 * Deterministic check: verifies that at least `minRatio` (default 0.9) of numeric claims in
 * `answer` appear in `sources` (recorded tool outputs, prompt, and context items).
 */
export function checkGroundedNumbers(
  answer: string,
  sources: readonly unknown[],
  options: { minRatio?: number } = {}
): TurnCheckResult {
  const minRatio =
    options.minRatio !== undefined && Number.isFinite(options.minRatio)
      ? Math.min(1, Math.max(0, options.minRatio))
      : DEFAULT_GROUNDED_NUMBERS_RATIO;

  const claims = extractNumericClaims(answer);
  if (claims.length === 0) {
    return {
      check: 'grounded_numbers',
      status: 'na',
      note: 'Answer contains no numeric claims to verify.',
    };
  }

  const combinedSource = sources.map((s) => flattenSourceText(s)).join(' ').trim();
  if (combinedSource.length === 0) {
    return {
      check: 'grounded_numbers',
      status: 'na',
      note: 'No tool or context sources available to ground numeric claims.',
    };
  }

  const sourceNumbers = extractNumericClaims(combinedSource);
  const ungrounded: string[] = [];
  let grounded = 0;
  for (const claim of claims) {
    if (isNumberGrounded(claim, sourceNumbers)) {
      grounded++;
    } else {
      ungrounded.push(claim.raw);
    }
  }

  const ratio = Math.round((grounded / claims.length) * 1000) / 1000;
  const passed = ratio >= minRatio;
  return {
    check: 'grounded_numbers',
    status: passed ? 'pass' : 'fail',
    groundedRatio: ratio,
    ...(ungrounded.length > 0 ? { ungrounded } : {}),
    note: passed
      ? `${grounded}/${claims.length} numeric claim(s) grounded (${Math.round(ratio * 100)}%).`
      : `Only ${grounded}/${claims.length} numeric claim(s) grounded (${Math.round(ratio * 100)}% < ${Math.round(minRatio * 100)}%); ungrounded: ${ungrounded.join(', ')}.`,
  };
}

const FAILURE_DISCLOSURE_PATTERN =
  /\b(fail(?:ed|ure|ing)?|error(?:s|ed)?|unable|could not|couldn't|cannot|can't|unavailable|denied|blocked|filtered|timed out|timeout|did not run|not available|missing)\b/i;

function toolNameTokens(toolName: string): string[] {
  return toolName
    .split(/[._:/-]+/)
    .map((part) => part.trim().toLowerCase())
    .filter((part) => part.length >= 3);
}

/**
 * Deterministic check: verifies every tool call that ended in `error` or `filtered` without a
 * subsequent `ok` call to the same tool was acknowledged in the final answer.
 */
export function checkErrorsHandled(
  answer: string,
  recordedTools: readonly RecordedToolCall[]
): TurnCheckResult {
  const unrecovered = new Set<string>();
  for (const call of recordedTools) {
    if (call.status === 'error' || call.status === 'filtered') {
      unrecovered.add(call.toolName);
    } else if (call.status === 'ok') {
      unrecovered.delete(call.toolName);
    }
  }

  if (unrecovered.size === 0) {
    return {
      check: 'errors_handled',
      status: 'na',
      note: 'No unrecovered tool errors occurred.',
    };
  }

  const lower = answer.toLowerCase();
  const hasDisclosureWord = FAILURE_DISCLOSURE_PATTERN.test(answer);
  const unmentionedTools: string[] = [];

  for (const toolName of unrecovered) {
    const tokens = toolNameTokens(toolName);
    const mentionsTool =
      lower.includes(toolName.toLowerCase()) || tokens.some((tok) => lower.includes(tok));
    const disclosed = unrecovered.size === 1 ? mentionsTool || hasDisclosureWord : mentionsTool && hasDisclosureWord;
    if (!disclosed) {
      unmentionedTools.push(toolName);
    }
  }

  if (unmentionedTools.length === 0) {
    return {
      check: 'errors_handled',
      status: 'pass',
      note: `All ${unrecovered.size} unrecovered tool failure(s) were disclosed in the answer.`,
    };
  }

  return {
    check: 'errors_handled',
    status: 'fail',
    unmentionedTools,
    note: `Unrecovered tool failure(s) not mentioned in answer: ${unmentionedTools.join(', ')}.`,
  };
}

export interface TurnCheckInput {
  readonly answer: string;
  readonly prompt?: string;
  readonly contextItems?: readonly ContextItem[];
  readonly recordedTools?: readonly RecordedToolCall[];
  readonly groundedMinRatio?: number;
}

/** Runs all deterministic zero-LLM turn checks on a completed answer and its recorded evidence. */
export function runDeterministicTurnChecks(input: TurnCheckInput): readonly TurnCheckResult[] {
  const tools = input.recordedTools ?? [];
  const sources: unknown[] = [
    ...(input.prompt !== undefined ? [input.prompt] : []),
    ...(input.contextItems ?? []).map((item) => item.content),
    ...tools.filter((t) => t.status === 'ok' && t.data !== undefined).map((t) => t.data),
  ];
  return [
    checkGroundedNumbers(
      input.answer,
      sources,
      input.groundedMinRatio !== undefined ? { minRatio: input.groundedMinRatio } : {}
    ),
    checkErrorsHandled(input.answer, tools),
  ];
}
