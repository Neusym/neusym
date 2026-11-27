import { CODE_WORKING_STATE_INVALID } from '@nsym/contract-working-state';
import { StoreError } from '@nsym/sdk';

export function codedError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

export function isCasConflict(err: unknown): boolean {
  return err instanceof StoreError && err.code === 'CAS_CONFLICT';
}

export function dedupeStrings(items: readonly string[], maxEntries: number): string[] {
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

export const requireScopeId = (raw: unknown): string => {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw codedError(CODE_WORKING_STATE_INVALID, 'scopeId must be a non-empty string.');
  }
  return raw.trim();
};
