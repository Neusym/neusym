/**
 * Helpers kits share, so each kit stops carrying its own copy: for now the compare-and-swap retry
 * loop around a store write (`withCasRetry`, `isCasConflict`, `casRetryDelay`). Pure code over
 * `@neusym/sdk`: no I/O, and no clock or randomness read.
 */
export { casRetryDelay, isCasConflict, withCasRetry, type CasRetryOptions } from './cas.js';
