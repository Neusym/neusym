import {
  BLACKBOARD_LIVE_SYNC_CONTEXT_KIND,
  CODE_DEADLOCK_YIELD,
  CODE_RESOURCE_LOCK_CONFLICT,
  type AcquireLeaseResult,
  type PathLease,
} from '@neusym/contract-blackboard';
import type { ContextDeltaInput } from '@neusym/contract-executor';
import { stableHash, type ContextItem, type KitInstance, type RuntimeContext } from '@neusym/sdk';
import kitManifestJson from '../kit.json' with { type: 'json' };
import {
  CONTRACTS_COLLECTION,
  LEASES_COLLECTION,
  MAX_CYCLE_SEARCH_RUNS,
  NOTES_COLLECTION,
  RUN_ROWS_PAGE,
  TRUSTED_CONTRACT_SOURCE,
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
 * When `runId` acquired the oldest lease it still holds, read through the `by_run` index (only that
 * run's own rows), or `undefined` when it holds none.
 */
async function oldestLiveLeaseMs(
  store: ReturnType<BlackboardRuntime['handles']['storeFor']>,
  runId: string,
  now: number
): Promise<number | undefined> {
  let oldest: number | undefined;
  let afterId: string | undefined;
  for (;;) {
    const docs = await store.query<StoredLeaseDoc>(LEASES_COLLECTION, {
      index: 'by_run',
      values: [runId],
      ...(afterId !== undefined ? { afterId } : {}),
      limit: RUN_ROWS_PAGE,
    });
    for (const d of docs) {
      if (d.data.expiresAtMs <= now) continue;
      if (oldest === undefined || d.data.acquiredAtMs < oldest) oldest = d.data.acquiredAtMs;
    }
    if (docs.length < RUN_ROWS_PAGE) return oldest;
    afterId = docs[docs.length - 1]!.id;
  }
}

/**
 * Records `holderRunId -> conflicts[*].holderRunId` wait-for edges and checks for a wait-for cycle.
 * When a cycle exists and `holderRunId` is the youngest participant in the cycle (or closes the
 * cycle with a higher `acquiredAtMs` / lexical `runId`), returns `CODE_DEADLOCK_YIELD` immediately
 * so the younger run yields its held leases instead of deadlocking until TTL expiry.
 *
 * The search follows edges one waiter at a time (`by_waiter`) from the runs this request waits
 * for, and reads ages only for the runs it meets, so how many other leases and stale edges the
 * tenant holds does not hide a cycle. Expired edges it meets are deleted on the way.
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

  const waiterAgeMs = (await oldestLiveLeaseMs(store, holderRunId, now)) ?? now;
  const ageByRun = new Map<string, number>([[holderRunId, waiterAgeMs]]);
  const edgeAgeByRun = new Map<string, number>();
  const expiredEdges: { readonly id: string; readonly version: number }[] = [];
  const adj = new Map<string, Set<string>>();
  const outgoing = async (runId: string): Promise<ReadonlySet<string>> => {
    const known = adj.get(runId);
    if (known) return known;
    const next = new Set<string>();
    const docs = await store.query<StoredWaitEdgeDoc>(WAIT_EDGES_COLLECTION, {
      index: 'by_waiter',
      values: [runId],
      limit: RUN_ROWS_PAGE,
    });
    for (const d of docs) {
      if (d.data.expiresAtMs <= now) {
        expiredEdges.push({ id: d.id, version: d.version });
        continue;
      }
      const prevAge = edgeAgeByRun.get(runId);
      if (prevAge === undefined || d.data.waiterAgeMs < prevAge) edgeAgeByRun.set(runId, d.data.waiterAgeMs);
      for (const h of d.data.holderRunIds) next.add(h);
    }
    adj.set(runId, next);
    return next;
  };

  const targetHolders = [...new Set(conflicts.map((c) => c.holderRunId))];

  // BFS from targetHolders looking for path back to holderRunId
  const parent = new Map<string, string>();
  const queue: string[] = [];
  for (const h of targetHolders) {
    parent.set(h, holderRunId);
    queue.push(h);
  }

  let cycleFound: string[] | undefined;
  let visited = 0;
  while (queue.length > 0 && visited < MAX_CYCLE_SEARCH_RUNS) {
    const cur = queue.shift()!;
    visited += 1;
    const nexts = await outgoing(cur);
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

  // Best effort, on its own commit, and only if each edge is still the expired one seen (its
  // waiter may have just recorded it again).
  const dropExpiredEdges = async (): Promise<void> => {
    const writes = expiredEdges
      .filter((e) => e.id !== edgeId)
      .map((e) => ({ kind: 'delete' as const, collection: WAIT_EDGES_COLLECTION, id: e.id, expectedVersion: e.version }));
    if (writes.length > 0) await store.commit({ writes }).catch(() => undefined);
  };

  if (cycleFound) {
    const participants = [...new Set(cycleFound)];
    // A run's age is its oldest live lease, else the age its wait edge recorded.
    for (const p of participants) {
      if (ageByRun.has(p)) continue;
      ageByRun.set(p, (await oldestLiveLeaseMs(store, p, now)) ?? edgeAgeByRun.get(p) ?? now);
    }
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
      await dropExpiredEdges();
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
  await dropExpiredEdges();

  return {
    ok: false,
    code: CODE_RESOURCE_LOCK_CONFLICT,
    conflictsWith: conflicts,
  };
}

export function createBlackboardCollectors(rt: BlackboardRuntime): NonNullable<KitInstance['collectors']> {
  /** Active frozen contracts and other runs' unexpired notes on the scopes the caller's run (or task) leases. */
  const liveSync = async (ctx: RuntimeContext): Promise<ContextItem[]> => {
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
        // Trusted only when the system froze it from clean context: an agent's contract, or one
        // published from tainted data (a plan a model wrote), stays reference data.
        const trusted = ctr.authorKind === 'system' && ctr.tainted !== true;
        items.push({
          id: `bb-sync:ctr:${scope}:${ctr.contractKey}:v${ctr.version}`,
          tenantId: ctx.tenantId,
          source: trusted ? TRUSTED_CONTRACT_SOURCE : kitManifestJson.id,
          kind: BLACKBOARD_LIVE_SYNC_CONTEXT_KIND,
          tainted: !trusted,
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
  };
  return {
    'blackboard-live-sync': liveSync,
    // Between harness steps (`context.delta`, with `harness.enableContextDelta`): a run that leases a
    // scope mid-run (`blackboard.acquire`) held no lease at `context.build`, so it gets that scope's
    // contracts and notes on its next step. An item's id names the contract version or the note's
    // update time: a revision arrives as a new item, and one the run has seen is not sent again.
    'blackboard-live-sync-delta': async (ctx, input: ContextDeltaInput | undefined) => {
      const seen = new Set(input?.seenDeltaIds ?? []);
      return (await liveSync(ctx)).filter((item) => !seen.has(item.id));
    },
  };
}
