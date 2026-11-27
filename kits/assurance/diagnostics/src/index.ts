import {
  CODE_DEFECT_NOT_DEFINED,
  DEFECT_OWNER_LAYERS,
  DEFECT_SEVERITIES,
  DIAGNOSTICS_CONTRACT,
  DIAGNOSTICS_EVENTS,
  DIAGNOSTICS_PORT,
  EVENT_DEFECT_TAGGED,
  EVENT_FEEDBACK_RECORDED,
  FEEDBACK_SOURCES,
  RUN_DEFECT_SOURCES,
  isFailedCategory,
  type DefectDefinition,
  type DefectTaggedPayload,
  type FeedbackRecordedPayload,
  type DiagnosticsPort,
  type FailureReport,
  type FeedbackInput,
  type FeedbackRecord,
  type ListRunDefectsFilter,
  type PruneFeedbackOptions,
  type PruneFeedbackResult,
  type RegisterDefectDefinitionInput,
  type ReportGrouping,
  type ReportOptions,
  type ReportRow,
  type RunCategory,
  type RunDefectRecord,
  type RunFilter,
  type RunSummary,
  type SessionFilter,
  type SessionSummary,
  type TagRunDefectInput,
} from '@nsym/contract-diagnostics';
import {
  EVENT_INTAKE_ACCEPTED,
  EVENT_INTAKE_REJECTED,
  INTAKE_EVENTS,
  type IntakeRejectedPayload,
} from '@nsym/contract-intake';
import {
  EVENT_AGENT_TOOL_CALLED,
  EVENT_MODEL_CALLED,
  EXECUTOR_EVENTS,
  HALT_LOOP_DETECTED,
  HALT_MAX_STEPS_EXCEEDED,
  type AgentToolCalledPayload,
  type ModelCalledPayload,
} from '@nsym/contract-executor';
import { SECRETS_CONTRACT, SECRETS_PORT, type SecretsPort } from '@nsym/contract-secrets';
import { EVENT_TASK_CHANGED, TASKS_EVENTS, type TaskChangedPayload } from '@nsym/contract-tasks';
import {
  EVENT_GUARD_REFUSED,
  KERNEL_EVENT_SOURCE,
  PLATFORM_EVENTS,
  type GuardRefusedPayload,
} from '@nsym/contract-events';
import { EVENT_ACTION_COMPLETED, TOOLS_EVENTS, type ActionCompletedPayload } from '@nsym/contract-tools';
import {
  captureAllows,
  captureOf,
  narrowestCapture,
  stableHash,
  StoreError,
  type CaptureLevel,
  type EventInput,
  type KitDefinition,
  type KitManifest,
  type RuntimeContext,
  type StoredDoc,
  type StoredEvent,
  type WriteOp,
} from '@nsym/sdk';
import kitJson from '../kit.json' with { type: 'json' };
import {
  buildRunReceipt,
  DEFAULT_RUN_BUDGET_USD,
  formatRunReceiptLine,
  type BuildRunReceiptOptions,
  type RunReceipt,
} from './receipt.js';

export {
  buildRunReceipt,
  DEFAULT_RUN_BUDGET_USD,
  formatRunReceiptLine,
  type BuildRunReceiptOptions,
  type RunReceipt,
};

export const DIAGNOSTICS_KIT: KitManifest = kitJson as KitManifest;

const RUNS = 'run_summaries';
const FEEDBACK = 'feedback_records';
const SESSIONS = 'session_summaries';
const DEFECT_DEFINITIONS = 'defect_definitions';
const RUN_DEFECTS = 'run_defects';
/** Every summary carries this, so one index lists them all. */
const RUN_KIND = 'run';
const SESSION_KIND = 'session';
const DEFECT_DEF_KIND = 'defect_def';
const RUN_DEFECT_KIND = 'run_defect';
/** A tag's identity document: points at the record the tag wrote (see `tagKeyId`). */
const RUN_DEFECT_KEY_KIND = 'run_defect_key';
const MAX_DEFECT_SUMMARY_CHARS = 500;
const DEFAULT_DEFECT_LIST_LIMIT = 200;
const MAX_DEFECT_LIST_LIMIT = 1_000;
/** Newest defect tags `report('defect')` counts; past it the report says it is `truncated`. */
const MAX_DEFECT_REPORT_SCAN = 10_000;
const DEFECT_REPORT_PAGE = 1_000;
/** Digits of the millisecond timestamp in a record id, so ids compare in time order as text. */
const DEFECT_ID_TIME_DIGITS = 15;

/**
 * A tag's identity: one per run, defect and dedupe key (or source). Records written before ids were
 * time-ordered are stored under this id themselves; every later tag stores a pointer here instead,
 * so tagging stays idempotent for both.
 */
function tagKeyId(keyHash: string): string {
  return `rd_${keyHash}`;
}

/**
 * A record's id: `rdt_<ms>_<hash>`. Index queries order by id, so ids that lead with the time make
 * "newest first" a `desc` query. They sort after every older `rd_<hash>` record id (`t` > `_`), so
 * those come last in `desc` order, as they are older than any time-ordered record.
 */
function timeOrderedDefectId(nowMs: number, keyHash: string): string {
  return `rdt_${String(Math.max(0, Math.floor(nowMs))).padStart(DEFECT_ID_TIME_DIGITS, '0')}_${keyHash}`;
}

interface StoredDefectDefinition extends DefectDefinition {
  kind: typeof DEFECT_DEF_KIND;
}

interface StoredRunDefectRecord extends RunDefectRecord {
  kind: typeof RUN_DEFECT_KIND;
}

/** Carries no `runId` or `defectId`, so it never matches the `by_run` or `by_defect` index. */
interface StoredRunDefectKey {
  kind: typeof RUN_DEFECT_KEY_KIND;
  recordId: string;
}

function toDefectDefinition(stored: StoredDefectDefinition): DefectDefinition {
  const { kind: _kind, ...def } = stored;
  return def;
}

function toRunDefectRecord(stored: StoredRunDefectRecord): RunDefectRecord {
  const { kind: _kind, ...rec } = stored;
  return rec;
}
/** Ids a session summary lists (traces, tasks, runs, actors); its counters keep counting past it. */
const MAX_SESSION_IDS = 100;
/** Cap on a session's storage-only seen-id lists, so one long-lived session doc stays bounded. */
const MAX_SEEN_SESSION_IDS = 5_000;
/** Task statuses a task never leaves. */
const TERMINAL_STATUSES: ReadonlySet<string> = new Set(['completed', 'failed', 'halted', 'blocked_output']);

interface StoredSession extends SessionSummary {
  kind: typeof SESSION_KIND;
  /** Storage-only exact id sets so counters remain accurate past `MAX_SESSION_IDS` (stripped in `toSession`). */
  _seenTraceIds?: string[];
  _seenTaskIds?: string[];
  _seenRunIds?: string[];
}

function emptySession(sessionId: string, ev: StoredEvent): StoredSession {
  return {
    kind: SESSION_KIND,
    sessionId,
    traces: 0,
    traceIds: [],
    actorIds: [],
    admissions: { accepted: 0, rejected: 0, rejectedCodes: {} },
    tasks: 0,
    taskIds: [],
    runs: 0,
    runIds: [],
    outcomes: {},
    modelCalls: 0,
    modelErrors: 0,
    inputTokens: 0,
    outputTokens: 0,
    costUsd: 0,
    toolCalls: 0,
    toolFailures: 0,
    toolCallsOutsideRuns: 0,
    refusals: 0,
    refusalsOutsideRuns: 0,
    feedback: { up: 0, down: 0 },
    firstEventAt: ev.occurredAt,
    lastEventAt: ev.occurredAt,
  };
}

function toSession(stored: StoredSession): SessionSummary {
  const {
    kind: _kind,
    _seenTraceIds: _tr,
    _seenTaskIds: _ta,
    _seenRunIds: _ru,
    ...session
  } = stored;
  return session;
}

/**
 * Adds `id` to a bounded display list while checking uniqueness against `seen`; returns whether `id`
 * is new. `seen` is exact up to `MAX_SEEN_SESSION_IDS` ids; past that the session doc stops growing
 * and an id not in the list is counted as new (counters may then over-count a very long session).
 */
function trackSessionId(display: string[], seen: string[], id: string): boolean {
  if (seen.includes(id)) return false;
  if (seen.length < MAX_SEEN_SESSION_IDS) seen.push(id);
  if (display.length < MAX_SESSION_IDS && !display.includes(id)) display.push(id);
  return true;
}

/** Adds `id` to a bounded list; returns whether it was new. */
function addId(list: string[], id: string): boolean {
  if (list.includes(id)) return false;
  if (list.length < MAX_SESSION_IDS) list.push(id);
  return true;
}

/** The lower of a summary's capture and an event's, kept only when below `content`. */
function lowerCapture(current: CaptureLevel | undefined, ev: StoredEvent): CaptureLevel | undefined {
  const level = narrowestCapture(current, ev.capture);
  return level === 'content' ? undefined : level;
}

/** What one event changes: the run's summary and the session's, each when the event has one. */
interface EventEffects {
  runId?: string;
  run?: (s: StoredSummary) => void;
  /**
   * Set when the event was committed from another task's work than the one it is about: it may only
   * change a summary that run's own events started, which never takes its trace or session from it.
   */
  existingRunOnly?: boolean;
  session?: (s: StoredSession) => void;
}
/** How long an applied event id is remembered, so a redelivered event is counted once. */
const DEDUPE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_CAS_ATTEMPTS = 5;
const MAX_EXAMPLE_RUNS = 3;
const NO_KEY = '(none)';
const DAY_MS = 24 * 60 * 60 * 1000;

function resolvePruneCutoff(ctx: RuntimeContext, options: PruneFeedbackOptions): string {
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

interface StoredSummary extends RunSummary {
  kind: typeof RUN_KIND;
  /** True while the latest model call failed and nothing has ended the run since. */
  interrupted: boolean;
  /** Per-model cost breakdown so multi-model runs are not double-counted in `report('model')`. */
  costByModel?: Record<string, number>;
}

const COMPLETION_REFUSALS: ReadonlySet<string> = new Set([
  'COMPLETION_DENIED',
  'COMPLETION_BLOCKED',
  'EVIDENCE_NOT_OBSERVED',
  'EMPTY_OUTPUT',
]);

/**
 * Step-guard halt codes of a `budget@1` provider (see `@nsym/contract-budget`): the kill switch, and
 * every exhausted limit (`BUDGET_STEPS_EXCEEDED`, `BUDGET_TOKENS_EXCEEDED`, ...).
 */
const KILL_SWITCH_HALT = 'KILL_SWITCH_ACTIVE';
const BUDGET_HALT_PREFIX = 'BUDGET_';

/** Why a halted run stopped, from its halt code. */
function classifyHalt(haltCode: string | undefined): RunCategory {
  if (haltCode === HALT_LOOP_DETECTED) return 'loop';
  if (haltCode === HALT_MAX_STEPS_EXCEEDED) return 'max_steps';
  if (haltCode === KILL_SWITCH_HALT) return 'kill_switch';
  if (haltCode?.startsWith(BUDGET_HALT_PREFIX)) return 'budget';
  return 'step_refused';
}

/** Maps a run's last task status and halt code to its category. */
/**
 * `modelFailed` says whether a model call of the run failed: `RETRIES_EXHAUSTED` is set by the
 * worker pool when a run throws for any reason (a store error, a kit throwing), so it counts as a
 * model error only when the run's model calls were what failed.
 */
export function classifyRun(
  status: string,
  haltCode: string | undefined,
  interrupted: boolean,
  modelFailed = false
): RunCategory {
  switch (status) {
    case 'completed':
      return 'ok';
    case 'halted':
      return classifyHalt(haltCode);
    case 'blocked_output':
      return 'output_blocked';
    case 'failed':
      if (haltCode === 'MODEL_OUTPUT_TRUNCATED') return 'model_truncated';
      if (haltCode === 'EMPTY_MODEL_OUTPUT') return 'empty_output';
      if (haltCode === 'OUTPUT_SCHEMA_INVALID') return 'output_schema';
      if (haltCode !== undefined && haltCode.startsWith('MODEL_')) return 'model_error';
      if (haltCode === 'RETRIES_EXHAUSTED') return modelFailed ? 'model_error' : 'other';
      if (haltCode !== undefined && COMPLETION_REFUSALS.has(haltCode)) return 'completion_refused';
      return 'other';
    default:
      return interrupted ? 'model_error' : 'in_progress';
  }
}

function emptySummary(runId: string, ev: StoredEvent): StoredSummary {
  return {
    kind: RUN_KIND,
    runId,
    ...(ev.taskId !== undefined ? { taskId: ev.taskId } : {}),
    traceId: ev.traceId,
    mode: ev.mode ?? 'live',
    status: 'running',
    category: 'in_progress',
    modelIds: [],
    steps: 0,
    modelCalls: 0,
    modelErrors: 0,
    inputTokens: 0,
    outputTokens: 0,
    costUsd: 0,
    modelMs: 0,
    toolCalls: 0,
    toolFailures: 0,
    tools: {},
    refusals: 0,
    refusedBy: {},
    feedback: { up: 0, down: 0 },
    firstEventAt: ev.occurredAt,
    lastEventAt: ev.occurredAt,
    interrupted: false,
  };
}

/** The public view of a stored summary (without the storage-only fields). */
function toSummary(stored: StoredSummary): RunSummary {
  const { kind: _kind, interrupted: _interrupted, costByModel: _costByModel, ...summary } = stored;
  // Summaries stored before refusals were counted read back with none.
  return { ...summary, refusals: summary.refusedBy ? summary.refusals : (summary.refusals ?? 0), refusedBy: summary.refusedBy ?? {} };
}

function isCasConflict(err: unknown): boolean {
  return err instanceof StoreError && err.code === 'CAS_CONFLICT';
}

function increment(counts: Record<string, number>, key: string, by = 1): void {
  const prev = Object.hasOwn(counts, key) && typeof counts[key] === 'number' ? counts[key]! : 0;
  counts[key] = prev + by;
}

function round(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}

export const diagnosticsKit: KitDefinition = {
  manifest: DIAGNOSTICS_KIT,
  contracts: {
    ports: [DIAGNOSTICS_CONTRACT, SECRETS_CONTRACT],
    events: [...TASKS_EVENTS, ...EXECUTOR_EVENTS, ...TOOLS_EVENTS, ...INTAKE_EVENTS, ...PLATFORM_EVENTS, ...DIAGNOSTICS_EVENTS],
  },
  create(handles, config) {
    const maxListedRuns = config.maxListedRuns as number;
    const maxListedSessions = config.maxListedSessions as number;

    /**
     * Applies one event to its run's summary and its session's, in one commit. The commit carries the
     * event id as its dedupe key, so an event delivered again (delivery is at-least-once) changes
     * nothing. Work captured at `none` is not summarized; replays count for their run, not their session.
     */
    const apply = async (ctx: RuntimeContext, ev: StoredEvent, effects: EventEffects): Promise<void> => {
      if (!captureAllows(captureOf(ctx), 'metadata')) return;
      const runId = effects.run ? effects.runId : undefined;
      const sessionId = effects.session && ev.sessionId !== undefined && (ev.mode ?? 'live') === 'live' ? ev.sessionId : undefined;
      if (runId === undefined && sessionId === undefined) return;
      const store = handles.storeFor(ctx);
      for (let attempt = 1; ; attempt++) {
        const writes: WriteOp[] = [];
        const existing = runId !== undefined ? await store.get<StoredSummary>(RUNS, runId) : undefined;
        if (runId !== undefined && (existing || !effects.existingRunOnly)) {
          const summary = existing ? structuredClone(existing.data) : emptySummary(runId, ev);
          summary.refusals ??= 0;
          summary.refusedBy ??= {};
          if (ev.sessionId !== undefined) summary.sessionId ??= ev.sessionId;
          const capture = lowerCapture(summary.capture, ev);
          if (capture !== undefined) summary.capture = capture;
          effects.run!(summary);
          if (ev.occurredAt > summary.lastEventAt) summary.lastEventAt = ev.occurredAt;
          summary.category = classifyRun(
            summary.status,
            summary.haltCode,
            summary.interrupted,
            summary.lastModelError !== undefined
          );
          writes.push({
            kind: 'put',
            collection: RUNS,
            id: runId,
            data: summary as unknown as Record<string, unknown>,
            expectedVersion: existing?.version ?? 0,
          });
        }
        if (sessionId !== undefined) {
          const existingSession = await store.get<StoredSession>(SESSIONS, sessionId);
          const session = existingSession ? structuredClone(existingSession.data) : emptySession(sessionId, ev);
          session._seenTraceIds ??= [...session.traceIds];
          session._seenTaskIds ??= [...session.taskIds];
          session._seenRunIds ??= [...session.runIds];
          if (trackSessionId(session.traceIds, session._seenTraceIds, ev.traceId)) session.traces++;
          if (ev.actorId !== undefined) addId(session.actorIds, ev.actorId);
          const capture = lowerCapture(session.capture, ev);
          if (capture !== undefined) session.capture = capture;
          effects.session!(session);
          if (ev.occurredAt > session.lastEventAt) session.lastEventAt = ev.occurredAt;
          writes.push({
            kind: 'put',
            collection: SESSIONS,
            id: sessionId,
            data: session as unknown as Record<string, unknown>,
            expectedVersion: existingSession?.version ?? 0,
          });
        }
        try {
          await store.commit({ writes, dedupeKey: { key: `diagnostics:${ev.id}`, ttlMs: DEDUPE_TTL_MS } });
          return;
        } catch (err) {
          if (!isCasConflict(err) || attempt >= MAX_CAS_ATTEMPTS) throw err;
        }
      }
    };

    const allSummaries = async (ctx: RuntimeContext): Promise<StoredSummary[]> => {
      const docs = await handles.storeFor(ctx).query<StoredSummary>(RUNS, { index: 'by_kind', values: [RUN_KIND] });
      return docs.map((d) => d.data);
    };

    const recentFirst = (a: RunSummary, b: RunSummary): number =>
      a.lastEventAt === b.lastEventAt ? (a.runId < b.runId ? 1 : -1) : a.lastEventAt < b.lastEventAt ? 1 : -1;

    const resolveRun = async (
      ctx: RuntimeContext,
      input: FeedbackInput
    ): Promise<StoredDoc<StoredSummary> | undefined> => {
      const store = handles.storeFor(ctx);
      if (input.runId !== undefined) return store.get<StoredSummary>(RUNS, input.runId);
      if (input.taskId === undefined) return undefined;
      const runs = await store.query<StoredSummary>(RUNS, { index: 'by_task', values: [input.taskId] });
      return [...runs].sort((a, b) => recentFirst(a.data, b.data))[0];
    };

    const report = async (
      ctx: RuntimeContext,
      groupBy: ReportGrouping,
      options: ReportOptions = {}
    ): Promise<FailureReport> => {
      const includeShadow = options.includeShadow === true;
      const includeTrials = options.includeTrials === true;
      const releaseFilter = options.releaseId;
      const runs = (await allSummaries(ctx)).filter(
        (s) =>
          (includeShadow || s.mode === 'live') &&
          (includeTrials || s.evalRunId === undefined) &&
          (releaseFilter === undefined || s.releaseId === releaseFilter)
      );
      const rows = new Map<string, ReportRow>();
      const rowFor = (key: string): ReportRow => {
        let row = rows.get(key);
        if (!row) {
          row = { key, total: 0, failed: 0, failureRate: 0, costUsd: 0, codes: {}, exampleRunIds: [] };
          rows.set(key, row);
        }
        return row;
      };
      const addExample = (row: ReportRow, runId: string): void => {
        if (row.exampleRunIds.length < MAX_EXAMPLE_RUNS && !row.exampleRunIds.includes(runId)) {
          row.exampleRunIds.push(runId);
        }
      };

      let truncated = false;
      if (groupBy === 'defect') {
        const runById = new Map<string, StoredSummary>(runs.map((r) => [r.runId, r]));
        const store = handles.storeFor(ctx);
        const seenRunsPerDefect = new Map<string, Set<string>>();
        const count = (d: StoredRunDefectRecord): void => {
          if (releaseFilter !== undefined && d.releaseId !== releaseFilter) return;
          const run = runById.get(d.runId);
          if (!run) return;
          const row = rowFor(d.defectId);
          increment(row.codes, d.source);
          addExample(row, d.runId);
          let seen = seenRunsPerDefect.get(d.defectId);
          if (!seen) {
            seen = new Set<string>();
            seenRunsPerDefect.set(d.defectId, seen);
          }
          if (!seen.has(d.runId)) {
            seen.add(d.runId);
            row.total++;
            row.costUsd = round(row.costUsd + run.costUsd);
            if (isFailedCategory(run.category)) row.failed++;
          }
        };
        // Newest first (record ids lead with their time), a page at a time, up to the scan bound.
        // A report that stops at the bound says so, rather than reading as the whole history.
        let scanned = 0;
        let cursor: string | undefined;
        for (;;) {
          const want = Math.min(DEFECT_REPORT_PAGE, MAX_DEFECT_REPORT_SCAN - scanned);
          const page = await store.query<StoredRunDefectRecord>(RUN_DEFECTS, {
            index: 'by_kind',
            values: [RUN_DEFECT_KIND],
            order: 'desc',
            ...(cursor !== undefined ? { afterId: cursor } : {}),
            // At the bound, one more row says whether anything older was left out.
            limit: want === 0 ? 1 : want,
          });
          if (want === 0) {
            truncated = page.length > 0;
            break;
          }
          for (const doc of page) count(doc.data);
          scanned += page.length;
          if (page.length < want) break;
          cursor = page[page.length - 1]!.id;
        }
      } else {
        for (const run of runs) {
          const failed = isFailedCategory(run.category);
          switch (groupBy) {
            case 'tool': {
              for (const [tool, stats] of Object.entries(run.tools)) {
                const row = rowFor(tool);
                row.total += stats.calls;
                row.failed += stats.failed;
                for (const [code, n] of Object.entries(stats.outcomes)) increment(row.codes, code, n);
                if (stats.failed > 0) addExample(row, run.runId);
              }
              break;
            }
            case 'refusal': {
              for (const [key, stats] of Object.entries(run.refusedBy ?? {})) {
                const row = rowFor(key);
                row.total += stats.count;
                if (failed) row.failed += stats.count;
                for (const [code, n] of Object.entries(stats.codes)) increment(row.codes, code, n);
                addExample(row, run.runId);
              }
              break;
            }
            case 'capability_gap': {
              for (const [tool, stats] of Object.entries(run.tools)) {
                let gapCalls = 0;
                for (const [code, n] of Object.entries(stats.outcomes)) {
                  if (
                    code === 'UNKNOWN_TOOL' ||
                    code === 'TOOL_NOT_IN_ALLOWLIST' ||
                    code === 'TOOL_NOT_REGISTERED' ||
                    code === 'TOOL_DISABLED' ||
                    code === 'TOOL_DENIED'
                  ) {
                    gapCalls += n;
                    const row = rowFor(`tool:${tool}`);
                    row.total += n;
                    row.failed += n;
                    increment(row.codes, code, n);
                    addExample(row, run.runId);
                  }
                }
                if (gapCalls === 0 && stats.failed > 0 && failed) {
                  for (const [code, n] of Object.entries(stats.outcomes)) {
                    if (code !== 'ok') {
                      const row = rowFor(`tool:${tool}`);
                      row.total += n;
                      row.failed += n;
                      increment(row.codes, code, n);
                      addExample(row, run.runId);
                    }
                  }
                }
              }
              for (const stats of Object.values(run.refusedBy ?? {})) {
                for (const [code, n] of Object.entries(stats.codes)) {
                  if (
                    code === 'UNKNOWN_TOOL' ||
                    code === 'TOOL_NOT_IN_ALLOWLIST' ||
                    code === HALT_LOOP_DETECTED ||
                    code === 'CONVERGENCE_STALLED' ||
                    code === 'PLAN_STEP_STALLED'
                  ) {
                    const row = rowFor(`gap:${code}`);
                    row.total += n;
                    if (failed) row.failed += n;
                    increment(row.codes, code, n);
                    addExample(row, run.runId);
                  }
                }
              }
              if (
                run.haltCode === HALT_LOOP_DETECTED ||
                run.haltCode === HALT_MAX_STEPS_EXCEEDED ||
                run.haltCode === 'CONVERGENCE_STALLED' ||
                run.haltCode === 'PLAN_STEP_STALLED'
              ) {
                const row = rowFor(`gap:${run.haltCode}`);
                row.total += 1;
                if (failed) row.failed += 1;
                increment(row.codes, run.haltCode, 1);
                addExample(row, run.runId);
              }
              break;
            }
            case 'category':
            case 'haltCode':
            case 'manifest':
            case 'model': {
              const keys =
                groupBy === 'category'
                  ? [run.category]
                  : groupBy === 'haltCode'
                    ? [run.haltCode ?? run.lastModelError?.code ?? NO_KEY]
                    : groupBy === 'manifest'
                      ? [run.manifestId ?? NO_KEY]
                      : run.modelIds.length > 0
                        ? run.modelIds
                        : [NO_KEY];
              for (const key of keys) {
                const row = rowFor(key);
                row.total++;
                const share =
                  groupBy === 'model'
                    ? (run.costByModel?.[key] ?? (keys.length > 0 ? run.costUsd / keys.length : 0))
                    : run.costUsd;
                row.costUsd = round(row.costUsd + share);
                if (failed) {
                  row.failed++;
                  increment(
                    row.codes,
                    groupBy === 'category' ? (run.haltCode ?? run.lastModelError?.code ?? NO_KEY) : run.category
                  );
                  addExample(row, run.runId);
                }
              }
              break;
            }
            default: {
              const _exhaustive: never = groupBy;
              throw new Error(`Unhandled report grouping "${String(_exhaustive)}".`);
            }
          }
        }
      }

      const sorted = [...rows.values()]
        .map((row) => ({ ...row, failureRate: row.total === 0 ? 0 : round(row.failed / row.total) }))
        .sort((a, b) => b.failed - a.failed || b.total - a.total || (a.key < b.key ? -1 : 1));
      return {
        groupBy,
        runs: runs.length,
        failedRuns: runs.filter((r) => isFailedCategory(r.category)).length,
        rows: sorted,
        ...(truncated ? { truncated: true } : {}),
      };
    };

    const port: DiagnosticsPort = {
      async getRun(ctx, runId) {
        const doc = await handles.storeFor(ctx).get<StoredSummary>(RUNS, runId);
        return doc ? toSummary(doc.data) : undefined;
      },

      async listRuns(ctx, filter: RunFilter = {}) {
        return (await allSummaries(ctx))
          .filter(
            (s) =>
              (filter.includeShadow === true || s.mode === 'live') &&
              (filter.includeTrials === true || s.evalRunId === undefined) &&
              (filter.status === undefined || s.status === filter.status) &&
              (filter.category === undefined || s.category === filter.category) &&
              (filter.manifestId === undefined || s.manifestId === filter.manifestId) &&
              (filter.feedback === undefined || s.feedback.last === filter.feedback)
          )
          .sort(recentFirst)
          .slice(0, filter.limit ?? maxListedRuns)
          .map(toSummary);
      },

      report(ctx, groupBy, options = {}) {
        return report(ctx, groupBy, options);
      },

      async recordFeedback(ctx, input) {
        const source = input.source ?? 'person';
        if (!FEEDBACK_SOURCES.includes(source)) {
          throw new Error(`Feedback source must be one of ${FEEDBACK_SOURCES.join(', ')}, got "${String(source)}".`);
        }
        const secrets = handles.getPort<SecretsPort>(SECRETS_PORT);
        const redact = (text: string | undefined): string | undefined =>
          text === undefined ? undefined : secrets ? secrets.redactText(ctx, text) : text;
        // A process that has leased nothing yet knows no secret values: warm the tenant before any
        // text is redacted, or the first feedback after a restart would be stored in the clear.
        if (input.comment !== undefined || input.correction !== undefined || (input.labels?.length ?? 0) > 0) {
          await secrets?.warmTenant?.(ctx);
        }

        for (let attempt = 1; ; attempt++) {
          const runDoc = await resolveRun(ctx, input);
          if (!runDoc) {
            throw new Error(
              `No recorded run for ${input.runId !== undefined ? `run "${input.runId}"` : `task "${input.taskId ?? ''}"`}.`
            );
          }
          const run = structuredClone(runDoc.data);
          // Feedback text is content: kept only when both the rated run and this context allow it;
          // when capture is `none`, no feedback record may be persisted at all.
          const capture = narrowestCapture(captureOf(ctx), run.capture);
          if (!captureAllows(capture, 'metadata')) {
            throw Object.assign(
              new Error(`Cannot record feedback when capture is "${capture}".`),
              { code: 'CAPTURE_NOT_ALLOWED' }
            );
          }
          const keepText = captureAllows(capture, 'content');
          const comment = keepText ? redact(input.comment) : undefined;
          const correction = keepText ? redact(input.correction) : undefined;
          const withheld = keepText
            ? []
            : (['comment', 'correction'] as const).filter((field) => input[field] !== undefined);
          // review #94: with a dedupeKey the id is fixed per run and key, so a second (or concurrent)
          // recording finds the first instead of adding a duplicate.
          const feedbackId =
            input.dedupeKey !== undefined ? `fb_${stableHash([run.runId, input.dedupeKey])}` : ctx.nextId('fb');
          if (input.dedupeKey !== undefined) {
            const prior = await handles.storeFor(ctx).get<FeedbackRecord>(FEEDBACK, feedbackId);
            if (prior) return prior.data;
          }
          const record: FeedbackRecord = {
            id: feedbackId,
            runId: run.runId,
            ...(run.taskId !== undefined ? { taskId: run.taskId } : {}),
            ...(run.sessionId !== undefined ? { sessionId: run.sessionId } : {}),
            rating: input.rating,
            ...(comment !== undefined ? { comment } : {}),
            ...(correction !== undefined ? { correction } : {}),
            ...(withheld.length > 0 ? { withheld: [...withheld] } : {}),
            labels: [...new Set((input.labels ?? []).map((l) => redact(l) ?? l))],
            source,
            ...(ctx.actorId !== undefined ? { actorId: ctx.actorId } : {}),
            createdAt: ctx.nowIso(),
          };
          run.feedback = {
            up: run.feedback.up + (input.rating === 'up' ? 1 : 0),
            down: run.feedback.down + (input.rating === 'down' ? 1 : 0),
            last: input.rating,
          };
          const payload: FeedbackRecordedPayload = {
            feedbackId: record.id,
            runId: record.runId,
            ...(record.taskId !== undefined ? { taskId: record.taskId } : {}),
            rating: record.rating,
            labels: record.labels,
            hasCorrection: record.correction !== undefined,
            source,
          };
          const writes: WriteOp[] = [
            { kind: 'put', collection: FEEDBACK, id: record.id, data: record as unknown as Record<string, unknown>, expectedVersion: 0 },
            { kind: 'put', collection: RUNS, id: run.runId, data: run as unknown as Record<string, unknown>, expectedVersion: runDoc.version },
          ];
          // A live run's session counts its feedback too, in the same commit.
          if (run.sessionId !== undefined && run.mode === 'live') {
            const sessionDoc = await handles.storeFor(ctx).get<StoredSession>(SESSIONS, run.sessionId);
            if (sessionDoc) {
              const session = structuredClone(sessionDoc.data);
              session.feedback = {
                up: session.feedback.up + (input.rating === 'up' ? 1 : 0),
                down: session.feedback.down + (input.rating === 'down' ? 1 : 0),
              };
              if (record.createdAt > session.lastEventAt) session.lastEventAt = record.createdAt;
              writes.push({
                kind: 'put',
                collection: SESSIONS,
                id: session.sessionId,
                data: session as unknown as Record<string, unknown>,
                expectedVersion: sessionDoc.version,
              });
            }
          }
          const events: EventInput[] = [
            { type: EVENT_FEEDBACK_RECORDED, source: DIAGNOSTICS_KIT.id, traceId: run.traceId, payload },
          ];
          try {
            // Committed from the rated run's context (its run, task and session, at no more than its
            // capture), so the event names that run and a listener keeps no more than the run allowed.
            await handles
              .storeFor({
                ...ctx,
                runId: run.runId,
                ...(run.taskId !== undefined ? { taskId: run.taskId } : {}),
                sessionId: run.sessionId,
                capture,
              })
              .commit({ writes, events });
            return record;
          } catch (err) {
            if (!isCasConflict(err) || attempt >= MAX_CAS_ATTEMPTS) throw err;
          }
        }
      },

      async listFeedback(ctx, runId) {
        const docs = await handles.storeFor(ctx).query<FeedbackRecord>(FEEDBACK, { index: 'by_run', values: [runId] });
        return docs.map((d) => d.data).sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
      },

      async getSession(ctx, sessionId) {
        const doc = await handles.storeFor(ctx).get<StoredSession>(SESSIONS, sessionId);
        return doc ? toSession(doc.data) : undefined;
      },

      async listSessions(ctx, filter: SessionFilter = {}) {
        const docs = await handles.storeFor(ctx).query<StoredSession>(SESSIONS, { index: 'by_kind', values: [SESSION_KIND] });
        return docs
          .map((d) => d.data)
          .sort((a, b) =>
            a.lastEventAt === b.lastEventAt ? (a.sessionId < b.sessionId ? 1 : -1) : a.lastEventAt < b.lastEventAt ? 1 : -1
          )
          .slice(0, filter.limit ?? maxListedSessions)
          .map(toSession);
      },

      async pruneFeedback(ctx, options): Promise<PruneFeedbackResult> {
        const before = resolvePruneCutoff(ctx, options);
        const store = handles.storeFor(ctx);
        const runDocs = await store.query<StoredSummary>(RUNS, { index: 'by_kind', values: [RUN_KIND] });
        let removed = 0;
        let kept = 0;
        for (const runDoc of runDocs) {
          const feedbackDocs = await store.query<FeedbackRecord>(FEEDBACK, { index: 'by_run', values: [runDoc.id] });
          for (const doc of feedbackDocs) {
            if ((doc.data.createdAt ?? '') >= before) {
              kept++;
              continue;
            }
            try {
              await store.commit({
                writes: [{ kind: 'delete', collection: FEEDBACK, id: doc.id, expectedVersion: doc.version }],
              });
              removed++;
            } catch (err) {
              if (!isCasConflict(err)) throw err;
              kept++;
            }
          }
        }
        return { before, removed, kept };
      },

      async registerDefectDefinition(ctx, input: RegisterDefectDefinitionInput): Promise<DefectDefinition> {
        const id = typeof input?.id === 'string' ? input.id.trim() : '';
        if (id.length === 0) {
          throw new Error('Defect definition id must be a non-empty string.');
        }
        const title = typeof input?.title === 'string' ? input.title.trim() : '';
        if (title.length === 0) {
          throw new Error('Defect definition title must be a non-empty string.');
        }
        if (!DEFECT_SEVERITIES.includes(input.severity)) {
          throw new Error(
            `Defect severity must be one of ${DEFECT_SEVERITIES.join(', ')}, got "${String(input.severity)}".`
          );
        }
        if (input.ownerLayer !== undefined && !DEFECT_OWNER_LAYERS.includes(input.ownerLayer)) {
          throw new Error(
            `Defect ownerLayer must be one of ${DEFECT_OWNER_LAYERS.join(', ')}, got "${String(input.ownerLayer)}".`
          );
        }
        const store = handles.storeFor(ctx);
        for (let attempt = 1; ; attempt++) {
          const existing = await store.get<StoredDefectDefinition>(DEFECT_DEFINITIONS, id);
          const stored: StoredDefectDefinition = {
            kind: DEFECT_DEF_KIND,
            id,
            title,
            severity: input.severity,
            ...(input.ownerLayer !== undefined ? { ownerLayer: input.ownerLayer } : {}),
            ...(input.remediationTarget !== undefined ? { remediationTarget: input.remediationTarget } : {}),
            ...(input.description !== undefined ? { description: input.description } : {}),
            createdAt: existing?.data.createdAt ?? ctx.nowIso(),
            ...(existing?.data.createdBy !== undefined
              ? { createdBy: existing.data.createdBy }
              : ctx.actorId !== undefined
                ? { createdBy: ctx.actorId }
                : {}),
          };
          try {
            await store.commit({
              writes: [
                {
                  kind: 'put',
                  collection: DEFECT_DEFINITIONS,
                  id,
                  data: stored as unknown as Record<string, unknown>,
                  expectedVersion: existing ? existing.version : 0,
                },
              ],
            });
            return toDefectDefinition(stored);
          } catch (err) {
            if (!isCasConflict(err) || attempt >= MAX_CAS_ATTEMPTS) throw err;
          }
        }
      },

      async listDefectDefinitions(ctx): Promise<readonly DefectDefinition[]> {
        const docs = await handles
          .storeFor(ctx)
          .query<StoredDefectDefinition>(DEFECT_DEFINITIONS, { index: 'by_kind', values: [DEFECT_DEF_KIND] });
        return docs
          .map((d) => toDefectDefinition(d.data))
          .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      },

      async tagRunDefect(ctx, input: TagRunDefectInput): Promise<RunDefectRecord> {
        if (!RUN_DEFECT_SOURCES.includes(input.source)) {
          throw new Error(
            `Run defect source must be one of ${RUN_DEFECT_SOURCES.join(', ')}, got "${String(input.source)}".`
          );
        }
        const store = handles.storeFor(ctx);
        const runDoc = await store.get<StoredSummary>(RUNS, input.runId);
        if (!runDoc) {
          throw new Error(`No recorded run for run "${input.runId}".`);
        }
        const defDoc = await store.get<StoredDefectDefinition>(DEFECT_DEFINITIONS, input.defectId);
        if (!defDoc) {
          throw Object.assign(new Error(`Defect definition "${input.defectId}" is not registered.`), {
            code: CODE_DEFECT_NOT_DEFINED,
          });
        }
        const run = runDoc.data;
        const capture = narrowestCapture(captureOf(ctx), run.capture);
        if (!captureAllows(capture, 'metadata')) {
          throw Object.assign(new Error(`Cannot tag run defect when capture is "${capture}".`), {
            code: 'CAPTURE_NOT_ALLOWED',
          });
        }
        const keepText = captureAllows(capture, 'content');

        const keyHash = stableHash([input.runId, input.defectId, input.dedupeKey ?? input.source]);
        const keyId = tagKeyId(keyHash);
        /** The record this tag already wrote: stored at its key (older records) or pointed to from it. */
        const priorTag = async (): Promise<RunDefectRecord | undefined> => {
          const keyDoc = await store.get<StoredRunDefectRecord | StoredRunDefectKey>(RUN_DEFECTS, keyId);
          if (!keyDoc) return undefined;
          if (keyDoc.data.kind === RUN_DEFECT_KIND) return toRunDefectRecord(keyDoc.data);
          const rec = await store.get<StoredRunDefectRecord>(RUN_DEFECTS, keyDoc.data.recordId);
          return rec ? toRunDefectRecord(rec.data) : undefined;
        };
        const prior = await priorTag();
        if (prior) return prior;

        const secrets = handles.getPort<SecretsPort>(SECRETS_PORT);
        let summary: string | undefined;
        if (keepText && input.summary !== undefined) {
          // A process that has leased nothing yet knows no secret values: warm the tenant first, or
          // the first tag after a restart would store a secret in the clear. A failed warm-up fails
          // the tag rather than store unredacted text.
          await secrets?.warmTenant?.(ctx);
          const redacted = secrets ? secrets.redactText(ctx, input.summary) : input.summary;
          summary = redacted.slice(0, MAX_DEFECT_SUMMARY_CHARS);
        }

        const recordId = timeOrderedDefectId(ctx.nowMs(), keyHash);
        const key: StoredRunDefectKey = { kind: RUN_DEFECT_KEY_KIND, recordId };
        const stored: StoredRunDefectRecord = {
          kind: RUN_DEFECT_KIND,
          id: recordId,
          runId: run.runId,
          ...(run.taskId !== undefined ? { taskId: run.taskId } : {}),
          defectId: defDoc.data.id,
          source: input.source,
          ...(summary !== undefined ? { summary } : {}),
          ...(input.evidenceArtifactId !== undefined ? { evidenceArtifactId: input.evidenceArtifactId } : {}),
          ...(run.manifestId !== undefined ? { manifestId: run.manifestId } : {}),
          ...(run.agentDefId !== undefined ? { agentDefId: run.agentDefId } : {}),
          ...(run.releaseId !== undefined ? { releaseId: run.releaseId } : {}),
          createdAt: ctx.nowIso(),
          ...(ctx.actorId !== undefined ? { createdBy: ctx.actorId } : {}),
        };

        const defectTaggedPayload: DefectTaggedPayload = {
          recordId,
          defectId: defDoc.data.id,
          runId: run.runId,
          ...(run.taskId !== undefined ? { taskId: run.taskId } : {}),
          severity: defDoc.data.severity,
          ...(defDoc.data.ownerLayer !== undefined ? { ownerLayer: defDoc.data.ownerLayer } : {}),
          source: input.source,
        };

        try {
          // The key and the record in one commit, the key at version 0: of two concurrent tags with
          // one identity, one writes both and the other finds its record through the key.
          await store.commit({
            writes: [
              {
                kind: 'put',
                collection: RUN_DEFECTS,
                id: keyId,
                data: key as unknown as Record<string, unknown>,
                expectedVersion: 0,
              },
              {
                kind: 'put',
                collection: RUN_DEFECTS,
                id: recordId,
                data: stored as unknown as Record<string, unknown>,
                expectedVersion: 0,
              },
            ],
            events: [
              {
                type: EVENT_DEFECT_TAGGED,
                source: DIAGNOSTICS_KIT.id,
                traceId: run.traceId,
                payload: defectTaggedPayload,
              },
            ],
          });
          return toRunDefectRecord(stored);
        } catch (err) {
          if (isCasConflict(err)) {
            const raced = await priorTag();
            if (raced) return raced;
          }
          throw err;
        }
      },

      async listRunDefects(ctx, filter: ListRunDefectsFilter = {}): Promise<readonly RunDefectRecord[]> {
        const limit = filter.limit ?? DEFAULT_DEFECT_LIST_LIMIT;
        if (!Number.isInteger(limit) || limit < 1 || limit > MAX_DEFECT_LIST_LIMIT) {
          throw new Error(`listRunDefects limit must be an integer between 1 and ${MAX_DEFECT_LIST_LIMIT}.`);
        }
        const store = handles.storeFor(ctx);
        const querySpec =
          filter.runId !== undefined
            ? { index: 'by_run', values: [filter.runId] as const }
            : filter.defectId !== undefined
              ? { index: 'by_defect', values: [filter.defectId] as const }
              : { index: 'by_kind', values: [RUN_DEFECT_KIND] as const };

        const hasSecondaryFilter = filter.runId !== undefined && filter.defectId !== undefined;
        const pageSize = hasSecondaryFilter ? Math.min(Math.max(limit * 2, 50), 256) : limit;
        const out: RunDefectRecord[] = [];
        let cursor = filter.afterId;

        for (;;) {
          const docs = await store.query<StoredRunDefectRecord>(RUN_DEFECTS, {
            index: querySpec.index,
            values: querySpec.values,
            order: 'desc',
            ...(cursor !== undefined ? { afterId: cursor } : {}),
            limit: pageSize,
          });
          if (docs.length === 0) break;
          for (const doc of docs) {
            const rec = toRunDefectRecord(doc.data);
            if (filter.runId !== undefined && rec.runId !== filter.runId) continue;
            if (filter.defectId !== undefined && rec.defectId !== filter.defectId) continue;
            out.push(rec);
            if (out.length >= limit) return out;
          }
          if (docs.length < pageSize) break;
          cursor = docs[docs.length - 1]!.id;
        }
        return out;
      },
    };

    return {
      ports: { [DIAGNOSTICS_PORT]: port },
      events: {
        [EVENT_TASK_CHANGED]: async (ev, ctx) => {
          const p = (ev.payload ?? {}) as Partial<TaskChangedPayload>;
          if (p.status === undefined) return;
          const status = p.status;
          const taskId = p.taskId ?? ev.taskId;
          // The payload names the task that changed and its run. The envelope names the work that
          // committed the change, which can be another task's run (one run's spend halting another
          // task): its run is used only when the payload is about the envelope's own task.
          const ownWork = p.taskId === undefined || p.taskId === ev.taskId;
          // A task without a run yet (created, queued) has no run summary, only its session's count.
          const runId = p.runId ?? (ownWork ? ev.runId : undefined);
          await apply(ctx, ev, {
            ...(runId !== undefined ? { runId } : {}),
            ...(ownWork ? {} : { existingRunOnly: true }),
            run: (s) => {
              if (p.taskId !== undefined) s.taskId = p.taskId;
              if (p.evalRunId !== undefined) s.evalRunId = p.evalRunId;
              s.status = status;
              if (p.haltCode !== undefined) s.haltCode = p.haltCode;
              else delete s.haltCode;
              // A run that moved on (resumed, or ended) is no longer waiting on a failed model call.
              if (status !== 'running') s.interrupted = false;
            },
            session: (s) => {
              // Another task's change (one run's spend halting another task) belongs to that task's
              // own session: counting it here would add a foreign run and outcome to this one.
              if (!ownWork) return;
              if (taskId !== undefined && trackSessionId(s.taskIds, s._seenTaskIds!, taskId)) s.tasks++;
              if (runId !== undefined && trackSessionId(s.runIds, s._seenRunIds!, runId)) s.runs++;
              if (TERMINAL_STATUSES.has(status)) increment(s.outcomes, status);
            },
          });
        },

        [EVENT_MODEL_CALLED]: async (ev, ctx) => {
          const p = (ev.payload ?? {}) as Partial<ModelCalledPayload>;
          const runId = ev.runId ?? p.runId;
          // An error message may quote content; it is kept only for work that may keep content.
          const keepMessage = captureAllows(captureOf(ctx), 'content');
          await apply(ctx, ev, {
            ...(runId !== undefined ? { runId } : {}),
            run: (s) => {
              s.modelCalls++;
              if (p.taskId !== undefined) s.taskId ??= p.taskId;
              if (p.manifestId !== undefined) s.manifestId = p.manifestId;
              if (p.agentDefId !== undefined) s.agentDefId = p.agentDefId;
              if (p.releaseId !== undefined) s.releaseId = p.releaseId;
              if (p.step !== undefined) s.steps = Math.max(s.steps, p.step + 1);
              s.modelMs += p.durationMs ?? 0;
              if (p.modelId !== undefined) {
                if (!s.modelIds.includes(p.modelId)) s.modelIds.push(p.modelId);
                s.costByModel ??= {};
                s.costByModel[p.modelId] = round((s.costByModel[p.modelId] ?? 0) + (p.costUsd ?? 0));
              }
              s.inputTokens += p.inputTokens ?? 0;
              s.outputTokens += p.outputTokens ?? 0;
              s.costUsd = round(s.costUsd + (p.costUsd ?? 0));
              if (p.status === 'error') {
                s.modelErrors++;
                s.interrupted = true;
                s.lastModelError = {
                  code: p.errorCode ?? 'MODEL_CALL_FAILED',
                  ...(keepMessage && p.errorMessage !== undefined ? { message: p.errorMessage } : {}),
                  ...(p.step !== undefined ? { step: p.step } : {}),
                };
                return;
              }
              // review #93: the run recovered; an earlier transient model error no longer decides its
              // category (modelErrors still counts it).
              s.interrupted = false;
              delete s.lastModelError;
            },
            session: (s) => {
              s.modelCalls++;
              s.inputTokens += p.inputTokens ?? 0;
              s.outputTokens += p.outputTokens ?? 0;
              s.costUsd = round(s.costUsd + (p.costUsd ?? 0));
              if (p.status === 'error') {
                s.modelErrors++;
              }
            },
          });
        },

        [EVENT_AGENT_TOOL_CALLED]: async (ev, ctx) => {
          // A tool call inside an external agent (a CLI agent's own Edit or Bash): counted like a
          // tools@1 call, under the adapter's name, so a run's summary shows what the agent did.
          const p = (ev.payload ?? {}) as Partial<AgentToolCalledPayload>;
          if (p.toolName === undefined) return;
          const toolName = `${p.adapter ?? 'agent'}:${p.toolName}`;
          const runId = ev.runId ?? p.runId;
          await apply(ctx, ev, {
            ...(runId !== undefined ? { runId } : {}),
            run: (s) => {
              if (!Object.hasOwn(s.tools, toolName)) {
                s.tools[toolName] = { calls: 0, failed: 0, outcomes: {} };
              }
              const stats = s.tools[toolName]!;
              stats.calls++;
              s.toolCalls++;
              if (p.status !== 'ok') {
                stats.failed++;
                s.toolFailures++;
                increment(stats.outcomes, p.exitCode !== undefined ? `exit ${p.exitCode}` : 'error');
              }
            },
            session: (s) => {
              s.toolCalls++;
              if (p.status !== 'ok') s.toolFailures++;
              if (runId === undefined) s.toolCallsOutsideRuns++;
            },
          });
        },

        [EVENT_ACTION_COMPLETED]: async (ev, ctx) => {
          const p = (ev.payload ?? {}) as Partial<ActionCompletedPayload>;
          if (p.toolName === undefined) return;
          const toolName = p.toolName;
          // Tool calls made outside a run (direct invocations) count for their session only.
          const runId = ev.runId ?? p.runId;
          await apply(ctx, ev, {
            ...(runId !== undefined ? { runId } : {}),
            run: (s) => {
              if (!Object.hasOwn(s.tools, toolName)) {
                s.tools[toolName] = { calls: 0, failed: 0, outcomes: {} };
              }
              const stats = s.tools[toolName]!;
              stats.calls++;
              s.toolCalls++;
              if (p.status !== 'ok') {
                stats.failed++;
                s.toolFailures++;
                increment(stats.outcomes, p.code ?? p.status ?? 'unknown');
              }
            },
            session: (s) => {
              s.toolCalls++;
              if (p.status !== 'ok') s.toolFailures++;
              if (runId === undefined) s.toolCallsOutsideRuns++;
            },
          });
        },

        [EVENT_GUARD_REFUSED]: async (ev, ctx) => {
          // Only the kernel publishes refusals; it refuses the event type from every kit.
          if (ev.source !== KERNEL_EVENT_SOURCE) return;
          const p = (ev.payload ?? {}) as Partial<GuardRefusedPayload>;
          if (p.point === undefined) return;
          const point = p.point;
          const decidedBy = p.decidedBy ?? KERNEL_EVENT_SOURCE;
          const refusedKey = `${point} ${decidedBy}`;
          await apply(ctx, ev, {
            ...(ev.runId !== undefined ? { runId: ev.runId } : {}),
            run: (s) => {
              if (!Object.hasOwn(s.refusedBy, refusedKey)) {
                s.refusedBy[refusedKey] = { point, decidedBy, count: 0, codes: {} };
              }
              const stats = s.refusedBy[refusedKey]!;
              stats.count++;
              s.refusals++;
              increment(stats.codes, p.code ?? 'GUARD_DENIED');
            },
            session: (s) => {
              s.refusals++;
              if (ev.runId === undefined) s.refusalsOutsideRuns++;
            },
          });
        },

        // Admissions belong to no run yet: they count for their session only.
        [EVENT_INTAKE_ACCEPTED]: async (ev, ctx) => {
          await apply(ctx, ev, {
            session: (s) => {
              s.admissions.accepted++;
            },
          });
        },

        [EVENT_INTAKE_REJECTED]: async (ev, ctx) => {
          const p = (ev.payload ?? {}) as Partial<IntakeRejectedPayload>;
          await apply(ctx, ev, {
            session: (s) => {
              s.admissions.rejected++;
              increment(s.admissions.rejectedCodes, p.code ?? 'TRIGGER_REJECTED');
            },
          });
        },
      },
    };
  },
};

export function createDiagnosticsKit(): KitDefinition {
  return diagnosticsKit;
}

export default diagnosticsKit;
