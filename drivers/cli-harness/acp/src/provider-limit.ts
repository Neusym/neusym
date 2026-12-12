import type { CliProviderLimit } from '@neusym/contract-cli-harness';
import type { JsonRpcRemoteError } from './json-rpc-stdio.js';

/**
 * How an adapter's agent says its model provider refused the turn for a usage or rate limit, as the
 * operator configures it: each agent reports it differently, so nothing here is built in. Only the
 * error the agent answers the prompt request with is looked at, never the text of its messages: a
 * model can write any text, and a match makes every run for the adapter wait.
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
