import { toolRefusal, type ToolRefusal } from '@neusym/contract-tools';
import { CODE_WORKING_STATE_INVALID } from '@neusym/contract-working-state';
import { StoreError } from '@neusym/sdk';

/**
 * An error in the kit's own words. Its message holds only the caller's own arguments, ids, counts and
 * settings, never text another agent or an outside system wrote, so a tool call it refuses can be
 * corrected and made again without tainting the run (`toolRefusal`).
 */
export function codedError(code: string, message: string): ToolRefusal {
  return toolRefusal(code, message);
}

export function isCasConflict(err: unknown): boolean {
  return err instanceof StoreError && err.code === 'CAS_CONFLICT';
}

/** Drops case-insensitive repeats (keeping the first) and keeps the first `maxEntries` (default: all). */
export function dedupeStrings(items: readonly string[], maxEntries = Number.POSITIVE_INFINITY): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items) {
    const key = raw.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(raw);
    if (out.length >= maxEntries) break;
  }
  return out;
}

/** Like `dedupeStrings`, but keeps the newest (last) `maxEntries`: the oldest go first, as in `tried`. */
export function dedupeNewest(items: readonly string[], maxEntries: number): string[] {
  const all = dedupeStrings(items);
  return all.length > maxEntries ? all.slice(all.length - maxEntries) : all;
}

export const requireScopeId = (raw: unknown): string => {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw codedError(CODE_WORKING_STATE_INVALID, 'scopeId must be a non-empty string.');
  }
  return raw.trim();
};
