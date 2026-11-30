import { EVENT_TASK_CHANGED, type TaskChangedPayload } from '@neusym/contract-tasks';
import type { WorkingStatePort } from '@neusym/contract-working-state';
import type { KitInstance } from '@neusym/sdk';
import type { WorkingStateRuntime } from './types.js';

export function createWorkingStateEvents(rt: WorkingStateRuntime, workingStatePort: WorkingStatePort): NonNullable<KitInstance['events']> {
  const { autoRecordTaskFailures } = rt;
  return {
    [EVENT_TASK_CHANGED]: async (ev, ctx) => {
      if (!autoRecordTaskFailures) return;
      const payload = (ev.payload ?? {}) as Partial<TaskChangedPayload>;
      if (typeof payload.taskId !== 'string' || payload.status === undefined) return;
      if (payload.status !== 'failed' && payload.status !== 'halted' && payload.status !== 'blocked_output') return;
      const scopeId = payload.goalId ?? payload.scopeId ?? payload.taskId;
      if (!scopeId) return;
      const existing = await workingStatePort.getState(ctx, scopeId);
      if (!existing) return;
      if (existing.tried.some((t) => t.taskId === payload.taskId)) return;
      await workingStatePort
        .updateState(ctx, {
          scopeId,
          appendTried: [
            {
              approach: `task:${payload.taskId}`,
              outcome: 'failed',
              note: payload.haltCode ?? payload.status,
              taskId: payload.taskId,
            },
          ],
          // A halt code is free text whoever halted the task (a tool, a connector) could set.
          fromModel: true,
        })
        .catch(() => undefined);
    },
  };
}
