import { EVENT_TASK_CHANGED, type TaskChangedPayload } from '@neusym/contract-tasks';
import type { WorkspaceTaskActivityRecord } from '@neusym/contract-workspace-ui';
import type { KitInstance, WriteOp } from '@neusym/sdk';
import { ACTIVITY_COLLECTION } from './constants.js';
import type { WorkspaceUiRuntime } from './types.js';

export function createWorkspaceUiEvents(rt: WorkspaceUiRuntime): NonNullable<KitInstance['events']> {
  const { handles, maxActivityPerTask } = rt;
  return {
    [EVENT_TASK_CHANGED]: async (event, ctx) => {
      const payload = event.payload as TaskChangedPayload | undefined;
      if (!payload?.taskId || !payload.status) return;
      const store = handles.storeFor(ctx);
      const id = `act_${String(event.seq).padStart(16, '0')}`;
      const existing = await store.get<WorkspaceTaskActivityRecord>(ACTIVITY_COLLECTION, id);
      if (existing) return;

      const record: WorkspaceTaskActivityRecord = {
        taskId: payload.taskId,
        tenantId: event.tenantId,
        seq: event.seq,
        status: payload.status,
        occurredAt: event.occurredAt,
        ...(payload.runId !== undefined ? { runId: payload.runId } : {}),
        ...(payload.haltCode !== undefined ? { haltCode: payload.haltCode } : {}),
      };

      const existingForTask = await store.query<WorkspaceTaskActivityRecord>(ACTIVITY_COLLECTION, {
        index: 'by_task',
        values: [payload.taskId],
      });
      const sorted = [...existingForTask].sort((a, b) => a.data.seq - b.data.seq);
      const overflow = Math.max(0, sorted.length + 1 - maxActivityPerTask);
      const writes: WriteOp[] = sorted.slice(0, overflow).map((doc) => ({
        kind: 'delete',
        collection: ACTIVITY_COLLECTION,
        id: doc.id,
        expectedVersion: doc.version,
      }));
      writes.push({
        kind: 'put',
        collection: ACTIVITY_COLLECTION,
        id,
        data: record as unknown as Record<string, unknown>,
        expectedVersion: 0,
      });

      await store.commit({ writes });
    },
  };
}
