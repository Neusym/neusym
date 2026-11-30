import { DIAGNOSTICS_PORT, type DiagnosticsPort, type PruneFeedbackResult } from '@neusym/contract-diagnostics';
import { EVALS_PORT, type EvalsPort, type PruneRecordingsResult } from '@neusym/contract-evals';
import { TASKS_PORT, type PruneTasksResult, type TasksPort } from '@neusym/contract-tasks';
import { WORKSPACE_UI_PORT, type PruneActivityResult, type WorkspaceUiPort } from '@neusym/contract-workspace-ui';
import type { Kernel } from '@neusym/kernel';
import type { PruneEventsResult, RuntimeContext } from '@neusym/sdk';

export const RETENTION_TARGETS = ['tasks', 'feedback', 'evals', 'events'] as const;
export type RetentionTarget = (typeof RETENTION_TARGETS)[number];

export function isRetentionTarget(value: unknown): value is RetentionTarget {
  return typeof value === 'string' && (RETENTION_TARGETS as readonly string[]).includes(value);
}

export interface RetentionPruneOptions {
  /** The cutoff (ISO-8601): what was last written before it is pruned. */
  readonly beforeIso: string;
  /**
   * What to prune. Absent: every target the workspace supports, skipping the rest. Named: each one
   * must be supported, or nothing is pruned (`RetentionTargetUnavailableError`).
   */
  readonly targets?: readonly RetentionTarget[];
}

export interface RetentionPruneResult {
  readonly tenantId: string;
  readonly before: string;
  readonly tasks?: PruneTasksResult;
  /** The activity feed entries pruned with the tasks (when `workspace-ui@1` can prune it). */
  readonly activity?: PruneActivityResult;
  readonly feedback?: PruneFeedbackResult;
  readonly evals?: PruneRecordingsResult;
  readonly events?: PruneEventsResult;
}

/** A target named explicitly whose port is not loaded or cannot prune. Thrown before anything is pruned. */
export class RetentionTargetUnavailableError extends Error {
  readonly code = 'RETENTION_TARGET_UNAVAILABLE';

  constructor(
    readonly target: RetentionTarget,
    readonly port: string,
    message: string
  ) {
    super(message);
    this.name = 'RetentionTargetUnavailableError';
  }
}

/** What `pruneRetention` uses of a kernel. */
export type RetentionKernel = Pick<Kernel, 'getPort' | 'settleEvents' | 'pruneEvents'>;

/**
 * Prunes the context's tenant's records older than `beforeIso`: tasks and their runs (and with them
 * the activity feed that names them), diagnostics feedback, eval tool recordings, and events. Each
 * port keeps what it must (summaries, audit, events a consumer has not passed).
 */
export async function pruneRetention(
  kernel: RetentionKernel,
  ctx: RuntimeContext,
  options: RetentionPruneOptions
): Promise<RetentionPruneResult> {
  const { beforeIso } = options;
  if (!Number.isFinite(Date.parse(beforeIso))) {
    throw new Error(`Retention cutoff must be an ISO-8601 timestamp, got ${JSON.stringify(beforeIso)}.`);
  }
  for (const target of options.targets ?? []) {
    if (!isRetentionTarget(target)) {
      throw new Error(`Unknown retention target ${JSON.stringify(target)}; expected one of ${RETENTION_TARGETS.join(', ')}.`);
    }
  }
  const selected = new Set<RetentionTarget>(options.targets ?? RETENTION_TARGETS);
  const tasks = kernel.getPort<TasksPort>(TASKS_PORT);
  const ui = kernel.getPort<WorkspaceUiPort>(WORKSPACE_UI_PORT);
  const diagnostics = kernel.getPort<DiagnosticsPort>(DIAGNOSTICS_PORT);
  const evals = kernel.getPort<EvalsPort>(EVALS_PORT);

  // Every named target is checked first: refusing one after pruning others would leave half a prune.
  if (options.targets !== undefined) {
    if (selected.has('tasks') && !tasks?.pruneTasks) {
      throw new RetentionTargetUnavailableError('tasks', TASKS_PORT, `Port "${TASKS_PORT}" is not loaded or does not support pruneTasks.`);
    }
    if (selected.has('feedback') && !diagnostics?.pruneFeedback) {
      throw new RetentionTargetUnavailableError(
        'feedback',
        DIAGNOSTICS_PORT,
        `Port "${DIAGNOSTICS_PORT}" is not loaded or does not support pruneFeedback.`
      );
    }
    if (selected.has('evals') && !evals) {
      throw new RetentionTargetUnavailableError('evals', EVALS_PORT, `Port "${EVALS_PORT}" is not loaded.`);
    }
  }

  let tasksResult: PruneTasksResult | undefined;
  let activityResult: PruneActivityResult | undefined;
  let feedbackResult: PruneFeedbackResult | undefined;
  let evalsResult: PruneRecordingsResult | undefined;
  let eventsResult: PruneEventsResult | undefined;
  if (selected.has('tasks')) {
    if (tasks?.pruneTasks) tasksResult = await tasks.pruneTasks(ctx, { beforeIso });
    if (ui?.pruneActivity) activityResult = await ui.pruneActivity(ctx, { beforeIso });
  }
  if (selected.has('feedback') && diagnostics?.pruneFeedback) {
    feedbackResult = await diagnostics.pruneFeedback(ctx, { beforeIso });
  }
  if (selected.has('evals') && evals) {
    evalsResult = await evals.pruneRecordings(ctx, { beforeIso });
  }
  if (selected.has('events')) {
    // Deliveries in flight end first, so consumers' cursors pass what they handle before the prune.
    await kernel.settleEvents();
    eventsResult = await kernel.pruneEvents(ctx.tenantId, { beforeIso });
  }
  return {
    tenantId: ctx.tenantId,
    before: beforeIso,
    ...(tasksResult ? { tasks: tasksResult } : {}),
    ...(activityResult ? { activity: activityResult } : {}),
    ...(feedbackResult ? { feedback: feedbackResult } : {}),
    ...(evalsResult ? { evals: evalsResult } : {}),
    ...(eventsResult ? { events: eventsResult } : {}),
  };
}
