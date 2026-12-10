import type { RunCategory, RunSummary, SessionSummary } from '@neusym/contract-diagnostics';
import { HALT_LOOP_DETECTED, HALT_MAX_STEPS_EXCEEDED } from '@neusym/contract-executor';
import { CODE_OUTPUT_SCHEMA_INVALID } from '@neusym/contract-tasks';
import type { StoredEvent } from '@neusym/sdk';
import {
  BUDGET_HALT_PREFIX,
  COMPLETION_REFUSALS,
  KILL_SWITCH_HALT,
  MAX_SEEN_SESSION_IDS,
  MAX_SESSION_IDS,
  RUN_KIND,
  SESSION_KIND,
} from './constants.js';
import type { StoredSession, StoredSummary } from './types.js';

export function emptySession(sessionId: string, ev: StoredEvent): StoredSession {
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

export function toSession(stored: StoredSession): SessionSummary {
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
export function trackSessionId(display: string[], seen: string[], id: string): boolean {
  if (seen.includes(id)) return false;
  if (seen.length < MAX_SEEN_SESSION_IDS) seen.push(id);
  if (display.length < MAX_SESSION_IDS && !display.includes(id)) display.push(id);
  return true;
}

/** Why a halted run stopped, from its halt code. */
export function classifyHalt(haltCode: string | undefined): RunCategory {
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
      if (haltCode === CODE_OUTPUT_SCHEMA_INVALID) return 'output_schema';
      if (haltCode !== undefined && haltCode.startsWith('MODEL_')) return 'model_error';
      if (haltCode === 'RETRIES_EXHAUSTED') return modelFailed ? 'model_error' : 'other';
      if (haltCode !== undefined && COMPLETION_REFUSALS.has(haltCode)) return 'completion_refused';
      return 'other';
    default:
      return interrupted ? 'model_error' : 'in_progress';
  }
}

export function emptySummary(runId: string, ev: StoredEvent): StoredSummary {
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
export function toSummary(stored: StoredSummary): RunSummary {
  const {
    kind: _kind,
    interrupted: _interrupted,
    costByModel: _costByModel,
    argsParseErrorCount: _argsParseErrorCount,
    recoveredEmitted: _recoveredEmitted,
    ...summary
  } = stored;
  // Summaries stored before refusals were counted read back with none.
  return { ...summary, refusals: summary.refusedBy ? summary.refusals : (summary.refusals ?? 0), refusedBy: summary.refusedBy ?? {} };
}
