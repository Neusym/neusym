import type { ConvergencePort } from '@neusym/contract-convergence';
import { EVENT_TASK_CHANGED, TASKS_PORT, type TaskChangedPayload, type TasksPort } from '@neusym/contract-tasks';
import { EVENT_ACTION_COMPLETED, type ActionCompletedPayload } from '@neusym/contract-tools';
import type { KitInstance } from '@neusym/sdk';
import type { ConvergenceRuntime } from './types.js';

export function createConvergenceEvents(rt: ConvergenceRuntime, convergencePort: ConvergencePort): NonNullable<KitInstance['events']> {
  const { handles, autoTrackTaskFailures, autoTrackToolFailures } = rt;
  return {
    [EVENT_TASK_CHANGED]: async (ev, ctx) => {
      if (!autoTrackTaskFailures) return;
      const payload = (ev.payload ?? {}) as Partial<TaskChangedPayload>;
      if (typeof payload.taskId !== 'string' || payload.status === undefined) return;
      // A task tracked on its own (no goal, no scope) converged when it completes; a goal's scope
      // converges when its plan completes (the planner marks it), not at each task.
      if (payload.status === 'completed') {
        if (payload.goalId === undefined && payload.scopeId === undefined) {
          await convergencePort.markConverged(ctx, payload.taskId).catch(() => undefined);
        }
        return;
      }
      if (payload.status !== 'failed' && payload.status !== 'halted' && payload.status !== 'blocked_output') return;
      const scopeId = payload.goalId ?? payload.scopeId ?? payload.taskId;
      if (!scopeId) return;
      await convergencePort
        .recordAttempt(ctx, {
          scopeId,
          attemptKey: `task:${payload.taskId}`,
          taskId: payload.taskId,
          stageReached: 'task',
          failureSignatures: [payload.haltCode ?? payload.status],
          ...(payload.haltCode !== undefined ? { haltCode: payload.haltCode } : {}),
          saw: `Task ${payload.taskId} ended ${payload.status}${payload.haltCode ? ` (${payload.haltCode})` : ''}.`,
          // A generic record of the task's end: the planner records the same attempt (same key)
          // per plan step, with the step and failure detail, and that record must win.
          provisional: true,
        })
        .catch(() => undefined);
    },
    [EVENT_ACTION_COMPLETED]: async (ev, ctx) => {
      if (!autoTrackToolFailures) return;
      const payload = (ev.payload ?? {}) as Partial<ActionCompletedPayload>;
      if (!payload.toolName || !payload.status || payload.status === 'ok' || payload.status === 'require_approval') {
        return;
      }
      if (!ctx.taskId) return;
      const task = await handles.requirePort<TasksPort>(TASKS_PORT).getTask(ctx, ctx.taskId);
      const scopeId = task?.goalId ?? ctx.taskId;
      await convergencePort
        .recordAttempt(ctx, {
          scopeId,
          attemptKey: `event:${ev.id}`,
          ...(ctx.taskId !== undefined ? { taskId: ctx.taskId } : {}),
          stageReached: `tool:${payload.toolName}`,
          // Two failures of one tool with other arguments, or another reason, are not a repeat.
          failureSignatures: [
            `${payload.toolName}:${payload.code ?? payload.status}`,
            ...(payload.argsHash !== undefined ? [`args:${payload.argsHash}`] : []),
            ...(payload.reasonHash !== undefined ? [`reason:${payload.reasonHash}`] : []),
          ],
          ...(payload.code !== undefined ? { haltCode: payload.code } : {}),
          saw: `Tool ${payload.toolName} ended ${payload.status}${payload.code ? ` (${payload.code})` : ''}.`,
        })
        .catch(() => undefined);
    },
  };
}
