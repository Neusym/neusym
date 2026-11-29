import {
  BLACKBOARD_LIVE_SYNC_CONTEXT_KIND,
  CODE_DEADLOCK_YIELD,
  CODE_RESOURCE_LOCK_CONFLICT,
  type AcquireLeaseResult,
  type PathLease,
} from '@nsym/contract-blackboard';
import { stableHash, type ContextItem, type KitInstance, type RuntimeContext } from '@nsym/sdk';
import kitManifestJson from '../kit.json' with { type: 'json' };
import {
  CONTRACTS_COLLECTION,
  LEASES_COLLECTION,
  NOTES_COLLECTION,
  WAIT_EDGES_COLLECTION,
  WAIT_EDGE_TTL_MS,
} from './constants.js';
import { toPublicContract, toPublicLease, toPublicNote } from './helpers.js';
import type {
  BlackboardRuntime,
  StoredContractDoc,
  StoredLeaseDoc,
  StoredNoteDoc,
  StoredWaitEdgeDoc,
} from './types.js';

export function waitEdgeDocId(waiterRunId: string, resourceScope: string): string {
  return `wait_${stableHash([waiterRunId, resourceScope])}`;
}

function isRunOlder(
  runA: string,
  ageA: number,
  runB: string,
  ageB: number
): boolean {
  if (ageA !== ageB) return ageA < ageB;
  return runA < runB;
}

export async function clearWaitEdgesForRun(
  rt: BlackboardRuntime,
  ctx: RuntimeContext,
  waiterRunId: string
): Promise<void> {
  const store = rt.handles.storeFor(ctx);
  const existing = await store.query<StoredWaitEdgeDoc>(WAIT_EDGES_COLLECTION, {
    index: 'by_waiter',
    values: [waiterRunId],
    limit: 64,
  });
  if (existing.length === 0) return;
  await store
    .commit({
      writes: existing.map((d) => ({
        kind: 'delete' as const,
        collection: WAIT_EDGES_COLLECTION,
        id: d.id,
      })),
    })
    .catch(() => undefined);
}

/**
 * Records `holderRunId -> conflicts[*].holderRunId` wait-for edges and checks for a wait-for cycle.
 * When a cycle exists and `holderRunId` is the youngest participant in the cycle (or closes the
 * cycle with a higher `acquiredAtMs` / lexical `runId`), returns `CODE_DEADLOCK_YIELD` immediately
 * so the younger run yields its held leases instead of deadlocking until TTL expiry.
 */
export async function evaluateConflictOrDeadlock(
  rt: BlackboardRuntime,
  ctx: RuntimeContext,
  holderRunId: string,
  resourceScope: string,
  conflicts: readonly PathLease[]
): Promise<AcquireLeaseResult> {
  const store = rt.handles.storeFor(ctx);
  const now = ctx.nowMs();

  // Compute earliest lease age per run in this tenant
  const leaseDocs = await store.query<StoredLeaseDoc>(LEASES_COLLECTION, {
    index: 'by_tenant',
    values: [ctx.tenantId],
    limit: 512,
  });
  const oldestByRun = new Map<string, number>();
  for (const d of leaseDocs) {
    if (d.data.expiresAtMs <= now) continue;
    const prev = oldestByRun.get(d.data.holderRunId);
    if (prev === undefined || d.data.acquiredAtMs < prev) {
      oldestByRun.set(d.data.holderRunId, d.data.acquiredAtMs);
    }
  }
  const waiterAgeMs = oldestByRun.get(holderRunId) ?? now;

  const waitDocs = await store.query<StoredWaitEdgeDoc>(WAIT_EDGES_COLLECTION, {
    index: 'by_tenant',
    values: [ctx.tenantId],
    limit: 512,
  });

  const adj = new Map<string, Set<string>>();
  const ageByRun = new Map<string, number>(oldestByRun);
  ageByRun.set(holderRunId, waiterAgeMs);

  for (const wd of waitDocs) {
    if (wd.data.expiresAtMs <= now) continue;
    if (!ageByRun.has(wd.data.waiterRunId)) {
      ageByRun.set(wd.data.waiterRunId, wd.data.waiterAgeMs);
    }
    const set = adj.get(wd.data.waiterRunId) ?? new Set<string>();
    for (const h of wd.data.holderRunIds) set.add(h);
    adj.set(wd.data.waiterRunId, set);
  }

  const targetHolders = [...new Set(conflicts.map((c) => c.holderRunId))];
  const myTargets = adj.get(holderRunId) ?? new Set<string>();
  for (const h of targetHolders) myTargets.add(h);
  adj.set(holderRunId, myTargets);

  // BFS from targetHolders looking for path back to holderRunId
  const parent = new Map<string, string>();
  const queue: string[] = [];
  for (const h of targetHolders) {
    parent.set(h, holderRunId);
    queue.push(h);
  }

  let cycleFound: string[] | undefined;
  while (queue.length > 0) {
    const cur = queue.shift()!;
    const nexts = adj.get(cur);
    if (!nexts) continue;
    for (const nxt of nexts) {
      if (nxt === holderRunId) {
        // Reconstruct cycle [holderRunId, ..., cur, holderRunId]
        const path: string[] = [holderRunId];
        let step: string | undefined = cur;
        const guard = new Set<string>();
        while (step !== undefined && step !== holderRunId && !guard.has(step)) {
          guard.add(step);
          path.push(step);
          step = parent.get(step);
        }
        path.reverse();
        path.unshift(holderRunId);
        cycleFound = path;
        break;
      }
      if (!parent.has(nxt)) {
        parent.set(nxt, cur);
        queue.push(nxt);
      }
    }
    if (cycleFound) break;
  }

  const edgeId = waitEdgeDocId(holderRunId, resourceScope);
  const edgeDoc: StoredWaitEdgeDoc = {
    id: edgeId,
    tenantId: ctx.tenantId,
    waiterRunId: holderRunId,
    holderRunIds: targetHolders,
    resourceScope,
    waiterAgeMs,
    expiresAtMs: now + WAIT_EDGE_TTL_MS,
  };

  if (cycleFound) {
    const participants = [...new Set(cycleFound)];
    // Find youngest participant (least old -> loses tie-break and yields!)
    let youngest = participants[0]!;
    for (let i = 1; i < participants.length; i++) {
      const candidate = participants[i]!;
      const candAge = ageByRun.get(candidate) ?? now;
      const youngAge = ageByRun.get(youngest) ?? now;
      if (isRunOlder(youngest, youngAge, candidate, candAge)) {
        youngest = candidate;
      }
    }
    if (youngest === holderRunId) {
      return {
        ok: false,
        code: CODE_DEADLOCK_YIELD,
        conflictsWith: conflicts,
        deadlockCycleRunIds: cycleFound,
      };
    }
  }

  // Record wait edge so when the younger run retries (or when the second leg arrives), the cycle is visible
  await store
    .commit({
      writes: [
        {
          kind: 'put',
          collection: WAIT_EDGES_COLLECTION,
          id: edgeId,
          data: edgeDoc as unknown as Record<string, unknown>,
        },
      ],
    })
    .catch(() => undefined);

  return {
    ok: false,
    code: CODE_RESOURCE_LOCK_CONFLICT,
    conflictsWith: conflicts,
  };
}

export function createBlackboardCollectors(rt: BlackboardRuntime): NonNullable<KitInstance['collectors']> {
  return {
    'blackboard-live-sync': async (ctx) => {
      if (!ctx.taskId && !ctx.runId) return [];
      const store = rt.handles.storeFor(ctx);
      const now = ctx.nowMs();

      const leaseDocs =
        ctx.taskId !== undefined
          ? await store.query<StoredLeaseDoc>(LEASES_COLLECTION, {
              index: 'by_task',
              values: [ctx.taskId],
              limit: 64,
            })
          : await store.query<StoredLeaseDoc>(LEASES_COLLECTION, {
              index: 'by_tenant',
              values: [ctx.tenantId],
              limit: 128,
            });

      const activeScopes = new Set<string>();
      for (const d of leaseDocs) {
        const l = toPublicLease(d.data);
        if (l.expiresAtMs <= now) continue;
        if (ctx.runId !== undefined && l.holderRunId !== ctx.runId && l.holderTaskId !== ctx.taskId) continue;
        activeScopes.add(l.resourceScope);
      }
      if (activeScopes.size === 0) return [];

      const items: ContextItem[] = [];
      for (const scope of [...activeScopes].sort()) {
        const contractDocs = await store.query<StoredContractDoc>(CONTRACTS_COLLECTION, {
          index: 'by_scope',
          values: [scope],
          limit: 32,
        });
        for (const cd of contractDocs) {
          const ctr = toPublicContract(cd.data);
          if (ctr.status !== 'active' || !ctr.frozen) continue;
          items.push({
            id: `bb-sync:ctr:${scope}:${ctr.contractKey}:v${ctr.version}`,
            tenantId: ctx.tenantId,
            source: kitManifestJson.id,
            kind: BLACKBOARD_LIVE_SYNC_CONTEXT_KIND,
            tainted: ctr.authorKind !== 'system',
            content: {
              syncKind: 'frozen_contract',
              resourceScope: ctr.resourceScope,
              contractKey: ctr.contractKey,
              version: ctr.version,
              boundPaths: ctr.boundPaths,
              summary: ctr.summary,
              schemaOrSignature: ctr.schemaOrSignature,
              sha256: ctr.sha256,
            },
          });
        }

        const noteDocs = await store.query<StoredNoteDoc>(NOTES_COLLECTION, {
          index: 'by_scope',
          values: [scope],
          limit: 32,
        });
        for (const nd of noteDocs) {
          const note = toPublicNote(nd.data);
          if (note.expiresAtMs !== undefined && note.expiresAtMs <= now) continue;
          if (ctx.runId !== undefined && note.authorRunId === ctx.runId) continue;
          items.push({
            id: `bb-sync:note:${scope}:${note.key}:${note.updatedAtMs}`,
            tenantId: ctx.tenantId,
            source: kitManifestJson.id,
            kind: BLACKBOARD_LIVE_SYNC_CONTEXT_KIND,
            tainted: true,
            content: {
              syncKind: 'peer_note',
              resourceScope: note.resourceScope,
              key: note.key,
              noteKind: note.kind,
              data: note.data,
            },
          });
        }
      }
      return items;
    },
  };
}
