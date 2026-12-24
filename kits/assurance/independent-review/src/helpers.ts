import type { ReviewRequestRecord } from '@neusym/contract-review';
import { toolRefusal, type ToolRefusal } from '@neusym/contract-tools';
import { compareText, StoreError } from '@neusym/sdk';
import { REVIEW_TIMEOUT_TIMER_PREFIX } from './constants.js';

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

export const pickLatestForBinding = (records: readonly ReviewRequestRecord[]): ReviewRequestRecord | undefined => {
  if (records.length === 0) return undefined;
  return [...records].sort(
    (a, b) => compareText(b.updatedAt, a.updatedAt) || compareText(b.createdAt, a.createdAt) || compareText(b.id, a.id)
  )[0];
};

/**
 * The id of a review's timeout timer. The first is `review-timeout:<reviewId>`; a deadline moved later
 * (a replacement reviewer, a reviewer waiting for a provider's limit) gets a timer of its own, since a
 * scheduler keeps one timer per id. A timer that fires before the review's current deadline only makes
 * sure that deadline has its timer.
 */
export const timeoutTimerId = (reviewId: string, dueAtMs?: number): string =>
  dueAtMs === undefined ? `${REVIEW_TIMEOUT_TIMER_PREFIX}${reviewId}` : `${REVIEW_TIMEOUT_TIMER_PREFIX}${reviewId}@${dueAtMs}`;

/** The review a timeout timer is for, or undefined for another timer. */
export const reviewIdOfTimer = (timerRef: string): string | undefined =>
  timerRef.startsWith(REVIEW_TIMEOUT_TIMER_PREFIX)
    ? timerRef.slice(REVIEW_TIMEOUT_TIMER_PREFIX.length).replace(/@\d+$/, '')
    : undefined;
