import { BUDGET_HALT_CODE_PREFIX } from '@neusym/contract-budget';
import { CODE_TASK_ACTOR_MISMATCH, TASK_TRANSITIONS, type TaskStatus } from '@neusym/contract-tasks';
import type { KitManifest } from '@neusym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const TASKS_KIT: KitManifest = kitJson as KitManifest;

/** The task state machine (`TASK_TRANSITIONS` in `@neusym/contract-tasks`, contract review #21). */
export const ALLOWED_TRANSITIONS: Readonly<Record<TaskStatus, readonly TaskStatus[]>> = TASK_TRANSITIONS;

/** Fields only `completeTask` may write: storing them anywhere else would skip the release guards. */
export const OUTPUT_FIELDS = ['output', 'structuredOutput', 'evidenceIds'] as const;

/**
 * The only fields `transitionTask` may change. Everything else on a task (its prompt, context,
 * actor, session, capture, the signal that woke it) is set by `tasks` itself, never by a caller.
 */
export const TRANSITION_PATCH_FIELDS: ReadonlySet<string> = new Set(['haltReason', 'haltCode', 'waitingFor', 'requeues', 'notBefore']);

/** Error code of a transition refused because the task is no longer in a status the caller expected. */
export const TASK_STATUS_CHANGED = 'TASK_STATUS_CHANGED';

/** Error code of a `runTask` whose context acts for another actor than the task was created for. */
export const TASK_ACTOR_MISMATCH = CODE_TASK_ACTOR_MISMATCH;

/** `haltCode` of queued or waiting work halted because its budget scope ran out. */
export const HALT_BUDGET_EXCEEDED = `${BUDGET_HALT_CODE_PREFIX}EXCEEDED`;

/** Statuses of work that has not started or is parked: what the kill switch and budgets halt here. */
export const PENDING_STATUSES: readonly TaskStatus[] = ['queued', 'waiting', 'reconciling'];
/** Non-terminal statuses that retention pruning must never remove. */
export const ACTIVE_STATUSES: readonly TaskStatus[] = ['queued', 'running', 'waiting', 'reconciling'];
export const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * One document per `(kind, ref)` a task waits for or a signal resolves. A task parking itself and a
 * signal resolving both write it (compare-and-set), so whichever commits second sees the other: a
 * signal that resolves before its task has parked is not lost, the task goes straight back to `queued`.
 * A resolution wakes once: the tasks it woke are recorded as its consumers, and a later park on the
 * same kind and ref waits for the next resolution instead of reusing it.
 */
export const SIGNAL_WAITS = 'signal_waits';
/** Collection of `resolveExternalSignal` resolutions, by resolution id (`ExternalSignalResolution`). */
export const EXTERNAL_SIGNALS = 'signal_resolutions';

/** Commits that race only on the wait document are retried this many times before giving up. */
export const SIGNAL_WAIT_RETRIES = 4;

/** The root span of one run (claim, every step, final transition). */
export const TASK_RUN_SPAN = 'task.run';
