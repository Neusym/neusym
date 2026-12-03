import type { StoreErrorCode } from '@neusym/sdk';

// Store error codes kits branch on. They are `@neusym/sdk`'s `StoreErrorCode` values, named here
// because a kit may not depend on `@neusym/contract-store`, and a string a kit writes by hand can
// drift from the store's.

/** A write expected a document version that has since moved on (compare-and-swap lost). */
export const CODE_CAS_CONFLICT = 'CAS_CONFLICT' as const satisfies StoreErrorCode;
/** A write carried a fence a newer holder has since superseded (another worker took the run over). */
export const CODE_FENCE_STALE = 'FENCE_STALE' as const satisfies StoreErrorCode;
/** The store is in restore mode and refuses writes until the operator ends it. */
export const CODE_RESTORE_MODE_BLOCKED = 'RESTORE_MODE_BLOCKED' as const satisfies StoreErrorCode;

/**
 * The code a store error carries, read from the error and not its class: in a kit running in a
 * worker isolate, a store error comes back over the isolate's channel as a plain `Error` carrying
 * the code, never a `StoreError`, so `err instanceof StoreError` misses it there.
 */
export function storeErrorCodeOf(err: unknown): string | undefined {
  const code = (err as { code?: unknown } | null | undefined)?.code;
  return typeof code === 'string' ? code : undefined;
}

/**
 * True when `err` is a stale fence (`FENCE_STALE`): the writer's claim was superseded, so it must
 * stop rather than retry. Read by code, like `isCasConflict`.
 */
export function isFenceStale(err: unknown): boolean {
  return storeErrorCodeOf(err) === CODE_FENCE_STALE;
}
