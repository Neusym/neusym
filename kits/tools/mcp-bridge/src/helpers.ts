import { CODE_MCP_SCHEMA_DRIFT } from '@neusym/contract-mcp-transport';
import { ACTION_OUTCOME_NOT_STARTED, type ToolProbeResult } from '@neusym/contract-tools';
import { readOwnDottedPath } from '@neusym/sdk';
import { CODE_MCP_DECLASSIFY_EXTRACT_FAILED, MAX_ERROR_SUMMARY_CHARS, MAX_VERIFIED_PINS } from './constants.js';
import type { McpProbeReaderConfig } from './types.js';

/**
 * Caches a pin verified at `nowMs` (`cacheMs` > 0) as the newest entry. The map is in the order
 * pins were verified, so the expired ones are at its front and go, and past `MAX_VERIFIED_PINS` the
 * oldest go too: a process serving many tenants keeps no pin forever.
 */
export function rememberVerifiedPin(pins: Map<string, number>, pinKey: string, nowMs: number, cacheMs: number): void {
  pins.delete(pinKey);
  pins.set(pinKey, nowMs);
  for (const [oldKey, verifiedAt] of pins) {
    if (pins.size <= MAX_VERIFIED_PINS && nowMs - verifiedAt < cacheMs) break;
    pins.delete(oldKey);
  }
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Marks a failure that happened before `callTool` ran as `not_started`, so an upstream
 * `operation-journal` drops its `PREPARED` intent instead of locking a write tool `UNKNOWN`.
 */
export function notStarted(err: unknown): Error {
  const message = err instanceof Error ? err.message : String(err);
  const code =
    err && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code
      : undefined;
  return Object.assign(new Error(message, { cause: err }), {
    ...(code !== undefined ? { code } : {}),
    outcome: ACTION_OUTCOME_NOT_STARTED,
  });
}

export function driftError(message: string): Error {
  return Object.assign(new Error(message), {
    code: CODE_MCP_SCHEMA_DRIFT,
    outcome: ACTION_OUTCOME_NOT_STARTED,
  });
}

export function extractMcpErrorSummary(content: readonly unknown[], server: string, remoteName: string): string {
  const parts: string[] = [];
  for (const item of content) {
    if (isPlainRecord(item) && item.type === 'text' && typeof item.text === 'string') {
      const trimmed = item.text.trim();
      if (trimmed.length > 0) parts.push(trimmed);
    }
  }
  if (parts.length === 0) {
    return `MCP tool "${server}/${remoteName}" returned isError: true.`;
  }
  const joined = parts.join(' ');
  return joined.length > MAX_ERROR_SUMMARY_CHARS ? joined.slice(0, MAX_ERROR_SUMMARY_CHARS) : joined;
}

export function extractDeclassifiedObject(
  content: readonly unknown[],
  parseTextJson: boolean,
  toolName: string
): Record<string, unknown> {
  if (content.length !== 1) {
    throw Object.assign(
      new Error(
        `MCP declassifying tool "${toolName}" expected a single content block, got ${content.length}.`
      ),
      { code: CODE_MCP_DECLASSIFY_EXTRACT_FAILED }
    );
  }
  const block = content[0];
  if (isPlainRecord(block)) {
    if (block.type === 'json') {
      const payload = 'json' in block ? block.json : block.data;
      if (isPlainRecord(payload)) {
        return structuredClone(payload);
      }
      throw Object.assign(
        new Error(`MCP declassifying tool "${toolName}" json content block did not contain a plain object.`),
        { code: CODE_MCP_DECLASSIFY_EXTRACT_FAILED }
      );
    }
    if (block.type === 'text' && parseTextJson && typeof block.text === 'string') {
      let parsed: unknown;
      try {
        parsed = JSON.parse(block.text);
      } catch (err) {
        throw Object.assign(
          new Error(
            `MCP declassifying tool "${toolName}" text block is not valid JSON: ${err instanceof Error ? err.message : String(err)}`
          ),
          { code: CODE_MCP_DECLASSIFY_EXTRACT_FAILED }
        );
      }
      if (isPlainRecord(parsed)) {
        return parsed;
      }
      throw Object.assign(
        new Error(`MCP declassifying tool "${toolName}" JSON text did not parse to a plain object.`),
        { code: CODE_MCP_DECLASSIFY_EXTRACT_FAILED }
      );
    }
  }
  throw Object.assign(
    new Error(`MCP declassifying tool "${toolName}" could not extract a structured plain object from content.`),
    { code: CODE_MCP_DECLASSIFY_EXTRACT_FAILED }
  );
}

export function parseTargetStatePayload(content: readonly unknown[]): unknown {
  if (content.length === 1) {
    const block = content[0];
    if (isPlainRecord(block)) {
      if (block.type === 'json') {
        if ('json' in block) return block.json;
        if ('data' in block) return block.data;
      }
      if (block.type === 'text' && typeof block.text === 'string') {
        try {
          return JSON.parse(block.text);
        } catch {
          return { text: block.text };
        }
      }
    }
  }
  return { content: [...content] };
}

export function mapReaderArgs(
  args: Readonly<Record<string, unknown>>,
  argMap: Readonly<Record<string, string>> | undefined
): Record<string, unknown> {
  if (!argMap) {
    return { ...args };
  }
  const mapped: Record<string, unknown> = {};
  for (const [readerParam, sourcePath] of Object.entries(argMap)) {
    if (Object.hasOwn(args, sourcePath)) {
      const val = args[sourcePath];
      if (val !== undefined) mapped[readerParam] = val;
    } else if (sourcePath.includes('.')) {
      const resolved = readOwnDottedPath(args, sourcePath);
      if (resolved.found && resolved.value !== undefined) {
        mapped[readerParam] = resolved.value;
      }
    }
  }
  return mapped;
}

/**
 * What a probe reader's parsed result says about the write: its `statusField` value in
 * `confirmedValues` or `rejectedValues` settles it; any other value (one of `pendingValues`, or one
 * nobody listed) leaves it pending, never guessed. The parsed result is returned as the outcome
 * data (untrusted unless the gateway declassifies it).
 */
export function probeOutcomeOf(parsed: unknown, probe: McpProbeReaderConfig): ToolProbeResult {
  const found = isPlainRecord(parsed) ? readOwnDottedPath(parsed, probe.statusField) : { found: false as const };
  const value = found.found && (typeof found.value === 'string' || typeof found.value === 'number') ? String(found.value) : undefined;
  const data = isPlainRecord(parsed) ? parsed : undefined;
  if (value !== undefined && probe.confirmedValues.includes(value)) {
    return { status: 'CONFIRMED', ...(data !== undefined ? { data } : {}) };
  }
  if (value !== undefined && probe.rejectedValues.includes(value)) {
    return {
      status: 'REJECTED',
      errorCode: 'MCP_REMOTE_REJECTED',
      reason: `The remote reports the operation as "${value}".`,
      ...(data !== undefined ? { data } : {}),
    };
  }
  return {
    status: 'PENDING',
    reason:
      value === undefined
        ? `The probe result has no "${probe.statusField}" status.`
        : probe.pendingValues?.includes(value) === true
          ? `The remote reports the operation as "${value}" (pending).`
          : `The remote reports the operation as "${value}", which is neither confirmed nor rejected.`,
  };
}
