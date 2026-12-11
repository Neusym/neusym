import type { EvalSuiteKind, EvalSuiteSummary } from '@neusym/contract-evals';
import { StoreError } from '@neusym/sdk';
import { MAX_JUDGE_CACHE_ENTRIES } from './constants.js';
import type { JudgeCacheEntry, StoredSuite } from './types.js';

export function resolvedSuiteKind(suite: StoredSuite | undefined): EvalSuiteKind {
  return suite?.suiteKind ?? 'replay';
}

export function codedError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

export function isCasConflict(err: unknown): boolean {
  return (
    (err instanceof StoreError && err.code === 'CAS_CONFLICT') ||
    (typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'CAS_CONFLICT')
  );
}

/**
 * Keeps a judge verdict for the cooldown (`cooldownMs` > 0), as the newest entry. The map is in the
 * order verdicts were given, so the expired ones are at its front and go, and past
 * `MAX_JUDGE_CACHE_ENTRIES` the oldest go too: a long-lived process keeps no verdict forever.
 */
export function rememberJudgeVerdict(
  cache: Map<string, JudgeCacheEntry>,
  key: string,
  entry: JudgeCacheEntry,
  cooldownMs: number
): void {
  cache.delete(key);
  cache.set(key, entry);
  for (const [oldKey, old] of cache) {
    if (cache.size <= MAX_JUDGE_CACHE_ENTRIES && entry.atMs - old.atMs < cooldownMs) break;
    cache.delete(oldKey);
  }
}

export function round(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}

export const toSuiteSummary = (data: StoredSuite): EvalSuiteSummary => ({
  suite: data.suite,
  ...(data.suiteKind !== undefined ? { kind: data.suiteKind } : {}),
  cases: data.cases,
  baselinePassed: data.baselinePassed,
  ...(data.heldOut !== undefined ? { heldOut: data.heldOut } : {}),
  ...(data.locked === true ? { locked: true } : {}),
  ...(data.description !== undefined ? { description: data.description } : {}),
  ...(data.lastRun !== undefined ? { lastRun: data.lastRun } : {}),
});
