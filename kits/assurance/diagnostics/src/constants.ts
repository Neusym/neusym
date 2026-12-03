import {
  CODE_COMPLETION_BLOCKED,
  CODE_COMPLETION_DENIED,
  CODE_EMPTY_OUTPUT,
  CODE_EVIDENCE_NOT_OBSERVED,
} from '@neusym/contract-tasks';
import type { KitManifest } from '@neusym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const DIAGNOSTICS_KIT: KitManifest = kitJson as KitManifest;

export const RUNS = 'run_summaries';
export const FEEDBACK = 'feedback_records';
export const SESSIONS = 'session_summaries';
export const DEFECT_DEFINITIONS = 'defect_definitions';
export const RUN_DEFECTS = 'run_defects';
/** Every summary carries this, so one index lists them all. */
export const RUN_KIND = 'run';
export const SESSION_KIND = 'session';
export const DEFECT_DEF_KIND = 'defect_def';
export const RUN_DEFECT_KIND = 'run_defect';
/** A tag's identity document: points at the record the tag wrote (see `tagKeyId`). */
export const RUN_DEFECT_KEY_KIND = 'run_defect_key';
export const MAX_DEFECT_SUMMARY_CHARS = 500;
export const DEFAULT_DEFECT_LIST_LIMIT = 200;
export const MAX_DEFECT_LIST_LIMIT = 1_000;
/** Newest defect tags `report('defect')` counts; past it the report says it is `truncated`. */
export const MAX_DEFECT_REPORT_SCAN = 10_000;
export const DEFECT_REPORT_PAGE = 1_000;
/** Digits of the millisecond timestamp in a record id, so ids compare in time order as text. */
export const DEFECT_ID_TIME_DIGITS = 15;

/** Ids a session summary lists (traces, tasks, runs, actors); its counters keep counting past it. */
export const MAX_SESSION_IDS = 100;
/** Cap on a session's storage-only seen-id lists, so one long-lived session doc stays bounded. */
export const MAX_SEEN_SESSION_IDS = 5_000;
/** Task statuses a task never leaves. */
export const TERMINAL_STATUSES: ReadonlySet<string> = new Set(['completed', 'failed', 'halted', 'blocked_output']);

/** How long an applied event id is remembered, so a redelivered event is counted once. */
export const DEDUPE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const MAX_CAS_ATTEMPTS = 5;
export const MAX_EXAMPLE_RUNS = 3;
export const NO_KEY = '(none)';
export const DAY_MS = 24 * 60 * 60 * 1000;

export const COMPLETION_REFUSALS: ReadonlySet<string> = new Set([
  CODE_COMPLETION_DENIED,
  CODE_COMPLETION_BLOCKED,
  CODE_EVIDENCE_NOT_OBSERVED,
  CODE_EMPTY_OUTPUT,
]);

/**
 * Step-guard halt codes of a `budget@1` provider (see `@neusym/contract-budget`): the kill switch, and
 * every exhausted limit (`BUDGET_STEPS_EXCEEDED`, `BUDGET_TOKENS_EXCEEDED`, ...).
 */
export const KILL_SWITCH_HALT = 'KILL_SWITCH_ACTIVE';
export const BUDGET_HALT_PREFIX = 'BUDGET_';
