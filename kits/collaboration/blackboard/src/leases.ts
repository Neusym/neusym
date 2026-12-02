import { EVENT_BLACKBOARD_CHANGED, type PathLease } from '@neusym/contract-blackboard';
import type { RuntimeContext, WriteOp } from '@neusym/sdk';
import kitManifestJson from '../kit.json' with { type: 'json' };
import { LEASES_COLLECTION, LOCKS_COLLECTION } from './constants.js';
import { clearWaitEdgesForRun } from './deadlock-and-sync.js';
import {
  casRetryDelay,
  fencingCounterOf,
  isCasConflict,
  lockDocData,
  lockDocId,
  makeChangedPayload,
  toPublicLease,
} from './helpers.js';
import { holdsLease } from './lease-rules.js';
import type { BlackboardRuntime, LockDoc, StoredLeaseDoc } from './types.js';

export async function releaseLeaseInternal(
  rt: BlackboardRuntime,
  ctx: RuntimeContext,
  leaseId: string,
  ignoreRunOwnership: boolean
): Promise<boolean> {
  const { handles, maxCasRetries } = rt;
  if (typeof leaseId !== 'string' || leaseId.trim().length === 0) {
    return false;
  }
  const store = handles.storeFor(ctx);
  const leaseDoc = await store.get<StoredLeaseDoc>(LEASES_COLLECTION, leaseId);
  if (!leaseDoc) return false;
  const targetLease = toPublicLease(leaseDoc.data);
  if (!ignoreRunOwnership && !holdsLease(ctx, targetLease)) {
    return false;
  }

  const scope = targetLease.resourceScope;
  const lockId = lockDocId(scope);

  for (let attempt = 0; attempt < maxCasRetries; attempt++) {
    const now = ctx.nowMs();
    const lockDoc = await store.get<LockDoc>(LOCKS_COLLECTION, lockId);
    const existingLeases = lockDoc ? lockDoc.data.leases.map(toPublicLease) : [];

    let foundLive = false;
    const remaining: PathLease[] = [];
    const expiredIds: string[] = [];

    for (const l of existingLeases) {
      if (l.id === leaseId) {
        if (l.expiresAtMs > now) foundLive = true;
        continue;
      }
      if (l.expiresAtMs <= now) {
        expiredIds.push(l.id);
      } else {
        remaining.push(l);
      }
    }

    const wasLive = foundLive || (lockDoc === undefined && targetLease.expiresAtMs > now);

    const writes: WriteOp[] = [];
    if (lockDoc) {
      writes.push({
        kind: 'put',
        collection: LOCKS_COLLECTION,
        id: lockId,
        data: lockDocData(scope, remaining, fencingCounterOf(lockDoc.data)),
        expectedVersion: lockDoc.version,
      });
    }
    writes.push({
      kind: 'delete',
      collection: LEASES_COLLECTION,
      id: leaseId,
    });
    for (const expiredId of expiredIds) {
      writes.push({
        kind: 'delete',
        collection: LEASES_COLLECTION,
        id: expiredId,
      });
    }

    try {
      await store.commit({
        writes,
        ...(wasLive
          ? {
              events: [
                {
                  type: EVENT_BLACKBOARD_CHANGED,
                  source: kitManifestJson.id,
                  traceId: ctx.traceId,
                  payload: makeChangedPayload(targetLease, 'released'),
                },
              ],
            }
          : {}),
      });
      await clearWaitEdgesForRun(rt, ctx, targetLease.holderRunId);
      return wasLive;
    } catch (err) {
      if (isCasConflict(err) && attempt + 1 < maxCasRetries) {
        await casRetryDelay(attempt, `${ctx.runId ?? ctx.taskId ?? ctx.traceId}:${lockId}`);
        continue;
      }
      throw err;
    }
  }

  return false;
}
