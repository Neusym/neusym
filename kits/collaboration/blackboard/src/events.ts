import { EVENT_TASK_CHANGED, isTerminalTaskStatus, type TaskChangedPayload } from '@neusym/contract-tasks';
import type { KitInstance } from '@neusym/sdk';
import { LEASES_COLLECTION } from './constants.js';
import { clearWaitEdgesForRun } from './deadlock-and-sync.js';
import { releaseLeaseInternal } from './leases.js';
import type { BlackboardRuntime, StoredLeaseDoc } from './types.js';

export function createBlackboardEvents(rt: BlackboardRuntime): NonNullable<KitInstance['events']> {
  const { handles } = rt;
  return {
    [EVENT_TASK_CHANGED]: async (ev, ctx) => {
      const payload = (ev.payload ?? {}) as Partial<TaskChangedPayload>;
      if (typeof payload.taskId !== 'string' || !payload.status || !isTerminalTaskStatus(payload.status)) {
        return;
      }
      try {
        const store = handles.storeFor(ctx);
        let afterId: string | undefined;
        for (;;) {
          const docs = await store.query<StoredLeaseDoc>(LEASES_COLLECTION, {
            index: 'by_task',
            values: [payload.taskId],
            ...(afterId !== undefined ? { afterId } : {}),
            limit: 100,
          });
          if (docs.length === 0) break;
          for (const doc of docs) {
            try {
              await releaseLeaseInternal(rt, ctx, doc.id, true);
            } catch {
              // Tolerate conflicts and never throw from task.changed cleanup.
            }
          }
          if (docs.length < 100) break;
          afterId = docs[docs.length - 1]!.id;
        }
        // A run that ended while waiting (holding nothing to release) waits for nothing any more.
        if (typeof payload.runId === 'string' && payload.runId.length > 0) {
          await clearWaitEdgesForRun(rt, ctx, payload.runId);
        }
      } catch {
        // Never throw on task.changed cleanup.
      }
    },
  };
}
