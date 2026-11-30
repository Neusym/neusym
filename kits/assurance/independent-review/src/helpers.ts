import type { ReviewRequestRecord } from '@neusym/contract-review';
import { compareText, StoreError } from '@neusym/sdk';

export function codedError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

export function isCasConflict(err: unknown): boolean {
  return err instanceof StoreError && err.code === 'CAS_CONFLICT';
}

export function extractActionArtifactIds(args: Readonly<Record<string, unknown>> | undefined): string[] {
  if (!args) return [];
  const ids: string[] = [];
  if (typeof args.archiveArtifactId === 'string' && args.archiveArtifactId.trim().length > 0) {
    ids.push(args.archiveArtifactId.trim());
  }
  if (Array.isArray(args.archiveArtifactIds)) {
    for (const item of args.archiveArtifactIds) {
      if (typeof item === 'string' && item.trim().length > 0) ids.push(item.trim());
    }
  }
  if (Array.isArray(args.artifactIds)) {
    for (const item of args.artifactIds) {
      if (typeof item === 'string' && item.trim().length > 0) ids.push(item.trim());
    }
  }
  return [...new Set(ids)].sort(compareText);
}

export const pickLatestForBinding = (records: readonly ReviewRequestRecord[]): ReviewRequestRecord | undefined => {
  if (records.length === 0) return undefined;
  return [...records].sort(
    (a, b) => compareText(b.updatedAt, a.updatedAt) || compareText(b.createdAt, a.createdAt) || compareText(b.id, a.id)
  )[0];
};
