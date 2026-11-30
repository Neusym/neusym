import {
  budgetScopeFor,
  EVENT_BUDGET_EXCEEDED,
  EVENT_KILL_SWITCH_CHANGED,
  HALT_KILL_SWITCH_ACTIVE,
  type BudgetExceededPayload,
  type KillSwitchChangedPayload,
} from '@neusym/contract-budget';
import {
  EVENT_OPERATION_CHANGED,
  OPERATIONS_PORT,
  type OperationChangedPayload,
  type OperationsPort,
} from '@neusym/contract-operations';
import { EVENT_SIGNAL_RESOLVED, type SignalResolvedPayload, type TaskRecord } from '@neusym/contract-tasks';
import { narrowestCapture, type KitInstance, type RuntimeContext } from '@neusym/sdk';
import { HALT_BUDGET_EXCEEDED, SIGNAL_WAITS, TASK_STATUS_CHANGED } from './constants.js';
import { retryOnCasConflict, signalWaitId } from './helpers.js';
import { applyTransition, haltPending } from './transitions.js';
import type { SignalResolution, SignalWait, TasksRuntime } from './types.js';

export function createTasksEvents(runtime: TasksRuntime): NonNullable<KitInstance['events']> {
  const { handles } = runtime;
  return {
    /**
     * Wakes the waiting tasks the signal resolves. The resolution is recorded with the tasks it
     * wakes as its consumers; a repeated delivery wakes only those (if one was not woken yet),
     * never a task that parked on the same kind and ref afterwards.
     */
    // review #46: a task waits in `reconciling` while an operation it started has an unknown
    // outcome. When the last such operation is settled (an operator reconciled it), the task is
    // queued again, so its run resumes and finishes (and its reservation is released then) instead
    // of staying parked with a running run until someone moves it by hand.
    [EVENT_OPERATION_CHANGED]: async (ev, ctx) => {
      const changed = (ev.payload ?? {}) as Partial<OperationChangedPayload>;
      if (typeof changed.taskId !== 'string') return;
      if (changed.status !== 'CONFIRMED' && changed.status !== 'REJECTED') return;
      const operations = handles.getPort<OperationsPort>(OPERATIONS_PORT);
      if (!operations) return;
      const task = (await handles.storeFor(ctx).get<TaskRecord>('tasks', changed.taskId))?.data;
      if (task?.status !== 'reconciling') return;
      const ops = await operations.listOperations(ctx, { taskId: changed.taskId });
      if (ops.some((op) => op.status === 'UNKNOWN' || op.status === 'PREPARED')) return;
      try {
        await applyTransition(runtime, ctx, changed.taskId, 'queued', {}, undefined, ['reconciling']);
      } catch (err) {
        // Moved on meanwhile (resumed or halted by hand, or by a concurrent delivery): leave it.
        if ((err as { code?: unknown }).code !== TASK_STATUS_CHANGED) throw err;
      }
    },

    [EVENT_SIGNAL_RESOLVED]: async (ev, ctx) => {
      const signal = (ev.payload ?? {}) as Partial<SignalResolvedPayload>;
      if (typeof signal.kind !== 'string' || typeof signal.ref !== 'string') return;
      const { kind, ref } = signal;
      const targetTaskId = typeof signal.taskId === 'string' ? signal.taskId : undefined;
      const store = handles.storeFor(ctx);
      const id = signalWaitId(kind, ref);
      const waitsHere = (task: TaskRecord): boolean =>
        task.status === 'waiting' && task.waitingFor?.kind === kind && task.waitingFor.ref === ref;
      // Recorded first, so a task that parks on this signal after this point finds it resolved (and
      // uses it only if nothing was waiting for it), and one that parked before is found here (the
      // wait document orders the two).
      let toWake: { data: TaskRecord }[] = [];
      await retryOnCasConflict(async () => {
        const waitDoc = await store.get<SignalWait>(SIGNAL_WAITS, id);
        const previous = waitDoc?.data.resolved;
        const repeated = previous?.id === ev.id;
        const resolution: SignalResolution = repeated
          ? previous!
          : {
              id: ev.id,
              ...(signal.outcome !== undefined ? { outcome: signal.outcome } : {}),
              ...(targetTaskId !== undefined ? { taskId: targetTaskId } : {}),
              ...(ev.actorId !== undefined && signal.byClock !== true ? { resolvedBy: ev.actorId } : {}),
            };
        const candidates =
          targetTaskId !== undefined
            ? [await store.get<TaskRecord>('tasks', targetTaskId)].filter((d) => d !== undefined)
            : await store.query<TaskRecord>('tasks', { index: 'by_wait_ref', values: [ref] });
        const consumers = resolution.consumedBy ?? [];
        toWake = candidates.filter(
          (doc) =>
            waitsHere(doc.data) &&
            doc.data.signal?.resolutionId !== ev.id &&
            (consumers.length === 0 || consumers.includes(doc.id))
        );
        const consumedBy = [...new Set([...consumers, ...toWake.map((doc) => doc.data.id)])];
        if (repeated && consumedBy.length === consumers.length) return;
        const next: SignalWait = {
          kind,
          ref,
          resolved: { ...resolution, ...(consumedBy.length > 0 ? { consumedBy } : {}) },
        };
        await store.commit({
          writes: [
            {
              kind: 'put',
              collection: SIGNAL_WAITS,
              id,
              data: next as unknown as Record<string, unknown>,
              expectedVersion: waitDoc?.version ?? 0,
            },
          ],
        });
      });
      for (const doc of toWake) {
        // Scope the wake event to the woken task's id, run, session and capture (the resolver's
        // actor stays on the kernel binding as the waker, while `runTask` runs for `task.actorId`).
        const { runId: _resolverRun, sessionId: _resolverSession, ...resolver } = ctx;
        const wakeCtx: RuntimeContext = {
          ...resolver,
          taskId: doc.data.id,
          ...(doc.data.activeRunId !== undefined ? { runId: doc.data.activeRunId } : {}),
          ...(doc.data.sessionId !== undefined ? { sessionId: doc.data.sessionId } : {}),
          ...(doc.data.mode !== undefined && doc.data.mode !== 'live' ? { mode: doc.data.mode } : {}),
          capture: narrowestCapture(ctx.capture, doc.data.capture),
        };
        try {
          await applyTransition(
            runtime,
            wakeCtx,
            doc.data.id,
            'queued',
            {
              waitingFor: undefined,
              signal: {
                kind,
                ref,
                ...(signal.outcome !== undefined ? { outcome: signal.outcome } : {}),
                ...(ev.actorId !== undefined && signal.byClock !== true ? { resolvedBy: ev.actorId } : {}),
                resolutionId: ev.id,
              },
            },
            undefined,
            ['waiting']
          );
        } catch (err) {
          // No longer waiting (halted, or woken some other way): nothing to wake.
          if ((err as { code?: unknown }).code !== TASK_STATUS_CHANGED) throw err;
        }
      }
    },
    /** An operator stop: work that has not started does not start. */
    [EVENT_KILL_SWITCH_CHANGED]: async (ev, ctx) => {
      const change = (ev.payload ?? {}) as Partial<KillSwitchChangedPayload>;
      if (change.enabled !== true) return;
      await haltPending(runtime, ctx, HALT_KILL_SWITCH_ACTIVE, change.reason ?? 'The kill switch is on.', () => true);
    },
    /** A spent budget: pending work charged to that scope does not start. */
    [EVENT_BUDGET_EXCEEDED]: async (ev, ctx) => {
      const exceeded = (ev.payload ?? {}) as Partial<BudgetExceededPayload>;
      if (typeof exceeded.scopeId !== 'string') return;
      await haltPending(
        runtime,
        ctx,
        HALT_BUDGET_EXCEEDED,
        `The budget of scope "${exceeded.scopeId}" is spent.`,
        (task) =>
          budgetScopeFor({
            ...(task.goalId !== undefined ? { goalId: task.goalId } : {}),
            ...(task.scopeId !== undefined ? { scopeId: task.scopeId } : {}),
            taskId: task.id,
          }) === exceeded.scopeId
      );
    },
  };
}
