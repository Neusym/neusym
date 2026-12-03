import type { KitManifest } from '@neusym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const EVALS_KIT: KitManifest = kitJson as KitManifest;

export const SUITES = 'eval_suites';
export const CASES = 'eval_cases';
export const TRIAL_CASES = 'eval_trial_cases';
export const RUNS = 'eval_runs';
export const BINDINGS = 'eval_bindings';
/** One document per live run (keyed by run id): the tool executions recorded while it ran. */
export const RECORDINGS = 'eval_recordings';
export const SUITE_KIND = 'suite';
export const SUITE_NAME = /^[A-Za-z0-9._-]{1,64}$/;
export const MAX_ERROR_CHARS = 300;
export const MAX_CAS_ATTEMPTS = 5;
/**
 * At most this many judge verdicts are kept for `judgeCooldownMs` (one per tenant, candidate and
 * case). Past it the oldest goes first: its case is judged again, which costs a call, not a verdict.
 */
export const MAX_JUDGE_CACHE_ENTRIES = 5_000;

/** Error codes callers (and the auto-capture handler) can tell apart. */
export const CASE_EXISTS = 'EVAL_CASE_EXISTS';
export const SUITE_HELD_OUT_MISMATCH = 'SUITE_HELD_OUT_MISMATCH';
export const RUN_NOT_FOUND = 'EVAL_RUN_NOT_FOUND';
export const EVAL_TRIAL_LIVE_ONLY = 'EVAL_TRIAL_LIVE_ONLY';

export const RECORDING_KIND = 'recording';
export const DAY_MS = 24 * 60 * 60 * 1000;
