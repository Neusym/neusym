import type { KitManifest } from '@neusym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const INDEPENDENT_REVIEW_KIT: KitManifest = kitJson as KitManifest;

export const COLLECTION = 'review_requests' as const;
export const REVIEW_GOAL_ID = '__independent_review__' as const;
export const REVIEW_TIMEOUT_TIMER_PREFIX = 'review-timeout:' as const;
export const MAX_CAS_ATTEMPTS = 6;
export const VALID_SUBJECT_KINDS: ReadonlySet<string> = new Set(['task', 'action', 'artifact']);

/** Longest `requesterNotes` text a reviewer sees. */
export const MAX_REQUESTER_NOTES_CHARS = 4_000;
