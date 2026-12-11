import type { ReviewRequestRecord } from '@neusym/contract-review';
import { compareText, StoreError } from '@neusym/sdk';

export function codedError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

export function isCasConflict(err: unknown): boolean {
  return err instanceof StoreError && err.code === 'CAS_CONFLICT';
}

export const pickLatestForBinding = (records: readonly ReviewRequestRecord[]): ReviewRequestRecord | undefined => {
  if (records.length === 0) return undefined;
  return [...records].sort(
    (a, b) => compareText(b.updatedAt, a.updatedAt) || compareText(b.createdAt, a.createdAt) || compareText(b.id, a.id)
  )[0];
};
