/**
 * Helpers kits share, so each kit stops carrying its own copy: the compare-and-swap retry loop
 * around a store write (`withCasRetry`, `isCasConflict`, `casRetryDelay`) and the store error codes
 * kits branch on (`isFenceStale`, `CODE_CAS_CONFLICT`, ...). Pure code over `@neusym/sdk`: no I/O,
 * and no clock or randomness read.
 */
export { casRetryDelay, isCasConflict, withCasRetry, type CasRetryOptions } from './cas.js';
export {
  CODE_CAS_CONFLICT,
  CODE_FENCE_STALE,
  CODE_RESTORE_MODE_BLOCKED,
  isFenceStale,
  storeErrorCodeOf,
} from './store-codes.js';
