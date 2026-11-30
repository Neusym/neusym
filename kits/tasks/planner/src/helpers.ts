import { StoreError } from '@neusym/sdk';

export function codedError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

export function isCasConflict(err: unknown): boolean {
  if (err instanceof StoreError && err.code === 'CAS_CONFLICT') return true;
  return (err as { code?: unknown } | null)?.code === 'CAS_CONFLICT';
}
