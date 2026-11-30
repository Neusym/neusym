import type { DefectDefinition, PruneFeedbackOptions, RunDefectRecord } from '@neusym/contract-diagnostics';
import { narrowestCapture, StoreError, type CaptureLevel, type RuntimeContext, type StoredEvent } from '@neusym/sdk';
import { DAY_MS, DEFECT_ID_TIME_DIGITS, MAX_SESSION_IDS } from './constants.js';
import type { StoredDefectDefinition, StoredRunDefectRecord } from './types.js';

/**
 * A tag's identity: one per run, defect and dedupe key (or source). Records written before ids were
 * time-ordered are stored under this id themselves; every later tag stores a pointer here instead,
 * so tagging stays idempotent for both.
 */
export function tagKeyId(keyHash: string): string {
  return `rd_${keyHash}`;
}

/**
 * A record's id: `rdt_<ms>_<hash>`. Index queries order by id, so ids that lead with the time make
 * "newest first" a `desc` query. They sort after every older `rd_<hash>` record id (`t` > `_`), so
 * those come last in `desc` order, as they are older than any time-ordered record.
 */
export function timeOrderedDefectId(nowMs: number, keyHash: string): string {
  return `rdt_${String(Math.max(0, Math.floor(nowMs))).padStart(DEFECT_ID_TIME_DIGITS, '0')}_${keyHash}`;
}

export function toDefectDefinition(stored: StoredDefectDefinition): DefectDefinition {
  const { kind: _kind, ...def } = stored;
  return def;
}

export function toRunDefectRecord(stored: StoredRunDefectRecord): RunDefectRecord {
  const { kind: _kind, ...rec } = stored;
  return rec;
}

/** Adds `id` to a bounded list; returns whether it was new. */
export function addId(list: string[], id: string): boolean {
  if (list.includes(id)) return false;
  if (list.length < MAX_SESSION_IDS) list.push(id);
  return true;
}

/** The lower of a summary's capture and an event's, kept only when below `content`. */
export function lowerCapture(current: CaptureLevel | undefined, ev: StoredEvent): CaptureLevel | undefined {
  const level = narrowestCapture(current, ev.capture);
  return level === 'content' ? undefined : level;
}

export function resolvePruneCutoff(ctx: RuntimeContext, options: PruneFeedbackOptions): string {
  if (options.beforeIso !== undefined && options.olderThanDays !== undefined) {
    throw new Error('pruneFeedback accepts either olderThanDays or beforeIso, not both.');
  }
  if (options.beforeIso !== undefined) {
    const parsed = Date.parse(options.beforeIso);
    if (!Number.isFinite(parsed)) {
      throw new Error(`Invalid beforeIso timestamp: "${options.beforeIso}".`);
    }
    return new Date(parsed).toISOString();
  }
  if (options.olderThanDays !== undefined) {
    if (typeof options.olderThanDays !== 'number' || !Number.isFinite(options.olderThanDays) || options.olderThanDays < 0) {
      throw new Error(`olderThanDays must be a non-negative finite number, got ${options.olderThanDays}.`);
    }
    return new Date(ctx.nowMs() - options.olderThanDays * DAY_MS).toISOString();
  }
  throw new Error('pruneFeedback requires either olderThanDays or beforeIso.');
}

export function isCasConflict(err: unknown): boolean {
  return err instanceof StoreError && err.code === 'CAS_CONFLICT';
}

export function increment(counts: Record<string, number>, key: string, by = 1): void {
  const prev = Object.hasOwn(counts, key) && typeof counts[key] === 'number' ? counts[key]! : 0;
  counts[key] = prev + by;
}

export function round(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}
