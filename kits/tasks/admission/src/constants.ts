import type { KitManifest } from '@neusym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const ADMISSION_KIT: KitManifest = kitJson as KitManifest;

export const ADMISSIONS_COLLECTION = 'admissions' as const;
/** One document per tenant: the work holding a place, and each source's starts today. */
export const PLACES_COLLECTION = 'admission_places' as const;
export const PLACES_DOC_ID = 'places' as const;
/** The scheduler@1 timer that moves the queue on when a new day frees sources' daily starts. */
export const DAY_TIMER_PREFIX = 'admission-day:' as const;
/** The scheduler@1 timer that finishes a start whose host stopped, or whose work could not be created yet. */
export const START_TIMER_PREFIX = 'admission-start:' as const;
/** At most this many pieces of work start in one pass, so one pass never runs long. */
export const MAX_STARTS_PER_PASS = 32;
/** Conflicting passes (other processes moving the queue at once) are retried this many times. */
export const MAX_PASS_ATTEMPTS = 8;
/**
 * Work that took its place but whose goal, plan or task was not created after this long (the process
 * that started it stopped in between) is created by the next pass, under the same ids.
 */
export const START_RECOVERY_MS = 60_000;
/** A start that still fails for a reason that may pass (a conflict, a dropped connection) ends as failed after this long. */
export const START_GIVE_UP_MS = 10 * 60_000;
export const DEFAULT_PRIORITY = 50;
