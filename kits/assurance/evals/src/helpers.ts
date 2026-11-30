import type { EvalSuiteKind, EvalSuiteSummary } from '@neusym/contract-evals';
import { StoreError } from '@neusym/sdk';
import type { StoredSuite } from './types.js';

export function resolvedSuiteKind(suite: StoredSuite | undefined): EvalSuiteKind {
  return suite?.suiteKind ?? 'replay';
}

export function codedError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

export function isCasConflict(err: unknown): boolean {
  return err instanceof StoreError && err.code === 'CAS_CONFLICT';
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
