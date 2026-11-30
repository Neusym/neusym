import {
  KERNEL_EVENT_TYPES,
  StoreError,
  type CaptureLevel,
  type CommitRequest,
  type CommitResult,
  type EventInput,
  type EventRunContext,
  type ExecutionMode,
  type KitManifest,
  type RuntimeContext,
  type QueryByIndex,
  type ReadOnlyTenantStoreView,
  type RecoveryMode,
  type StoredDoc,
  type StoreSlot,
  type SystemStoreView,
  type TenantCommitRequest,
  type TenantStoreView,
  type WriteOp,
} from '@neusym/sdk';
import { currentGuardPhase } from './guard-phase.js';

/**
 * What one kit may read, write, and publish: strictly its own collections and its declared event types.
 * Built from the kit manifest, so the manifest is the single source of truth.
 */
export interface KitDataScope {
  readonly kitId: string;
  readonly collections: ReadonlySet<string>;
  readonly eventTypes: ReadonlySet<string>;
}

export type KitWriteScope = KitDataScope;

export function createKitDataScope(manifest: KitManifest): KitDataScope {
  return {
    kitId: manifest.id,
    collections: new Set(manifest.collections.map((c) => c.name)),
    eventTypes: new Set(manifest.events.publishes),
  };
}

export const createKitWriteScope = createKitDataScope;

function assertCollectionOwned(scope: KitDataScope, collection: string, op: 'read' | 'write'): void {
  if (!scope.collections.has(collection)) {
    throw new StoreError(
      'COLLECTION_NOT_OWNED',
      `Kit "${scope.kitId}" cannot ${op} collection "${collection}": it is not declared in its "collections".`,
      { kitId: scope.kitId, collection, operation: op }
    );
  }
}

/**
 * The run context of the context an event is committed from (only the fields set): its run, task,
 * span and mode, the actor it acts for, the event that caused it and the depth its events get, its
 * session, and its capture when below `content`.
 * The kernel passes `origin` from its own record of the context, so actor, cause and depth cannot
 * be changed on a copy, and capture cannot be raised; without it they are read from `ctx`.
 * `sessionId: null` in `origin` leaves the session out (sessions are off, or the work captures `none`).
 */
export function eventRunContextOf(
  ctx: RuntimeContext,
  origin: {
    mode?: ExecutionMode;
    actorId?: string;
    causationId?: string;
    depth?: number;
    capture?: CaptureLevel;
    sessionId?: string | null;
  } = {
    actorId: ctx.actorId,
    causationId: ctx.causationId,
    depth: ctx.eventDepth,
    capture: ctx.capture,
  }
): EventRunContext {
  const sessionId = origin.sessionId === null ? undefined : (origin.sessionId ?? ctx.sessionId);
  return {
    ...(ctx.runId !== undefined ? { runId: ctx.runId } : {}),
    ...(ctx.taskId !== undefined ? { taskId: ctx.taskId } : {}),
    ...(ctx.spanId !== undefined ? { spanId: ctx.spanId } : {}),
    mode: origin.mode ?? ctx.mode,
    ...(origin.actorId !== undefined ? { actorId: origin.actorId } : {}),
    ...(origin.causationId !== undefined ? { causationId: origin.causationId } : {}),
    depth: origin.depth ?? 0,
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(origin.capture !== undefined && origin.capture !== 'content' ? { capture: origin.capture } : {}),
  };
}

/**
 * Checks writes and events against a kit's scope and returns the events with `source` stamped as
 * the kit id and the run context stamped from the committing context, so provenance is assigned
 * by the kernel rather than claimed by the kit.
 */
export function applyKitWriteScope(
  scope: KitDataScope,
  writes: readonly WriteOp[] | undefined,
  events: readonly EventInput[] | undefined,
  runContext: EventRunContext = {}
): readonly EventInput[] {
  return scopeKitCommit(scope, writes, events, runContext).events;
}

/**
 * A kit's writes and events, copied field by field (each field read once) and checked on the copies,
 * which are what the caller must commit. Checking the kit's own objects and committing them would let
 * a getter, or a change made after the check, swap in another kit's collection or a reserved event.
 */
export function scopeKitCommit(
  scope: KitDataScope,
  writes: readonly WriteOp[] | undefined,
  events: readonly EventInput[] | undefined,
  runContext: EventRunContext = {}
): { readonly writes: readonly WriteOp[]; readonly events: readonly EventInput[] } {
  const copiedWrites = [...(writes ?? [])].map(copyWriteOp);
  for (const op of copiedWrites) {
    assertCollectionOwned(scope, op.collection, 'write');
  }
  const stamped: EventInput[] = [];
  for (const ev of [...(events ?? [])]) {
    const { id, type, traceId, payload } = ev;
    if (KERNEL_EVENT_TYPES.has(type)) {
      throw new StoreError(
        'EVENT_RESERVED',
        `Kit "${scope.kitId}" cannot publish event "${type}": only the kernel publishes it.`,
        { kitId: scope.kitId, eventType: type }
      );
    }
    if (!scope.eventTypes.has(type)) {
      throw new StoreError(
        'EVENT_NOT_DECLARED',
        `Kit "${scope.kitId}" cannot publish event "${type}": it is not declared in its "events.publishes".`,
        { kitId: scope.kitId, eventType: type }
      );
    }
    // Rebuilt field by field: a run context the kit put on the event is never carried over.
    stamped.push({
      ...(id !== undefined ? { id } : {}),
      type,
      source: scope.kitId,
      traceId,
      payload,
      ...runContext,
    });
  }
  return { writes: copiedWrites, events: stamped };
}

/** One write op, copied with each field read once. */
function copyWriteOp(op: WriteOp): WriteOp {
  const { kind, collection, id, expectedVersion } = op;
  const version = expectedVersion !== undefined ? { expectedVersion } : {};
  if (kind === 'put') return { kind, collection, id, data: (op as { data: Record<string, unknown> }).data, ...version };
  if (kind === 'delete') return { kind, collection, id, ...version };
  throw new StoreError('COLLECTION_NOT_OWNED', `Unknown write kind ${JSON.stringify(kind)}.`, { kind });
}

/**
 * Fence scopes and dedupe keys are per kit: a kit cannot take another kit's fence (cutting off its
 * fenced writes) or spend another kit's dedupe key (making its commit a no-op).
 */
export function kitFenceScope(scope: KitDataScope | undefined, name: string): string {
  return scope ? `kit:${scope.kitId}:${name}` : name;
}

function kitCommitOptions(
  scope: KitDataScope,
  request: { readonly fence?: TenantCommitRequest['fence']; readonly dedupeKey?: TenantCommitRequest['dedupeKey'] }
): Pick<TenantCommitRequest, 'fence' | 'dedupeKey'> {
  const { fence, dedupeKey } = request;
  return {
    ...(fence ? { fence: { scope: kitFenceScope(scope, fence.scope), epoch: fence.epoch } } : {}),
    ...(dedupeKey ? { dedupeKey: { key: kitFenceScope(scope, dedupeKey.key), ttlMs: dedupeKey.ttlMs } } : {}),
  };
}

function assertTenant(tenantId: string): void {
  if (typeof tenantId !== 'string' || tenantId.trim().length === 0) {
    throw new StoreError('TENANT_REQUIRED', 'A non-empty tenantId is required for store access.');
  }
}

function assertNotInGuardPhase(operation: string): void {
  const frame = currentGuardPhase();
  if (frame) {
    throw new StoreError(
      'PHASE1_WRITE_FORBIDDEN',
      `Store ${operation} attempted while guard "${frame.kitId}:${frame.stage}" on "${frame.point}" is being evaluated. Guard Phase 1 is read-only; return commitWrites/commitEvents for the atomic Phase 2 commit.`,
      { ...frame }
    );
  }
}

/**
 * Read-only tenant-scoped store view handed to Phase 1 guard evaluators.
 * Scoped to the evaluating kit's own collections (Rule 12).
 */
export function createReadOnlyTenantStoreView(
  store: StoreSlot,
  tenantId: string,
  scope?: KitDataScope
): ReadOnlyTenantStoreView {
  assertTenant(tenantId);
  const view: ReadOnlyTenantStoreView & {
    commit?: () => never;
    acquireFence?: () => never;
  } = {
    tenantId,
    async get<T = Record<string, unknown>>(collection: string, id: string): Promise<StoredDoc<T> | undefined> {
      if (scope) assertCollectionOwned(scope, collection, 'read');
      return store.get<T>(tenantId, collection, id);
    },
    async query<T = Record<string, unknown>>(
      collection: string,
      filter: QueryByIndex
    ): Promise<readonly StoredDoc<T>[]> {
      if (scope) assertCollectionOwned(scope, collection, 'read');
      return store.query<T>(tenantId, collection, filter);
    },
    getFenceEpoch(scopeName: string): Promise<number> {
      return store.getFenceEpoch(tenantId, kitFenceScope(scope, scopeName));
    },
    getRecoveryMode(): Promise<RecoveryMode> {
      return store.getRecoveryMode();
    },
    commit(): never {
      throw new StoreError(
        'PHASE1_WRITE_FORBIDDEN',
        'Guard Phase 1 evaluation is strictly read-only; return commitWrites for atomic Phase 2 commit.'
      );
    },
    acquireFence(): never {
      throw new StoreError(
        'PHASE1_WRITE_FORBIDDEN',
        'Guard Phase 1 evaluation cannot mutate fence epochs.'
      );
    },
  };
  return Object.freeze(view);
}

/**
 * Tenant-bound read/write view. When `scope` is given (always the case for views handed to kits),
 * both reads and writes are strictly limited to that kit's own collections, and events to its
 * declared `events.publishes`; committed events carry `runContext` (from the view's context).
 */
export function createTenantStoreView(
  store: StoreSlot,
  tenantId: string,
  scope?: KitDataScope,
  runContext?: EventRunContext
): TenantStoreView {
  assertTenant(tenantId);
  return Object.freeze({
    tenantId,
    async get<T = Record<string, unknown>>(collection: string, id: string): Promise<StoredDoc<T> | undefined> {
      if (scope) assertCollectionOwned(scope, collection, 'read');
      return store.get<T>(tenantId, collection, id);
    },
    async query<T = Record<string, unknown>>(
      collection: string,
      filter: QueryByIndex
    ): Promise<readonly StoredDoc<T>[]> {
      if (scope) assertCollectionOwned(scope, collection, 'read');
      return store.query<T>(tenantId, collection, filter);
    },
    async commit(request: TenantCommitRequest): Promise<CommitResult> {
      assertNotInGuardPhase('commit');
      if (!scope) return store.commit({ ...request, tenantId });
      // A kit commits only checked copies, in its own fence and dedupe namespace, and never during a
      // restore (`allowDuringRestore` is for the host's recovery work).
      const { writes, events } = scopeKitCommit(scope, request.writes, request.events, runContext);
      return store.commit({ tenantId, writes, events, ...kitCommitOptions(scope, request) });
    },
    async acquireFence(fenceScope: string): Promise<number> {
      assertNotInGuardPhase('acquireFence');
      return store.acquireFence(tenantId, kitFenceScope(scope, fenceScope));
    },
    getFenceEpoch(fenceScope: string): Promise<number> {
      return store.getFenceEpoch(tenantId, kitFenceScope(scope, fenceScope));
    },
    getRecoveryMode(): Promise<RecoveryMode> {
      return store.getRecoveryMode();
    },
  });
}

/**
 * Cross-tenant store view handed ONLY to kits granted `systemStore`.
 * Still strictly confined to that kit's own collections (reads and writes) and declared events.
 */
export function createSystemStoreView(store: StoreSlot, scope?: KitDataScope): SystemStoreView {
  return Object.freeze({
    capabilities: Object.freeze([...store.capabilities]),
    async get<T = Record<string, unknown>>(
      tenantId: string,
      collection: string,
      id: string
    ): Promise<StoredDoc<T> | undefined> {
      assertTenant(tenantId);
      if (scope) assertCollectionOwned(scope, collection, 'read');
      return store.get<T>(tenantId, collection, id);
    },
    async query<T = Record<string, unknown>>(
      tenantId: string,
      collection: string,
      filter: QueryByIndex
    ): Promise<readonly StoredDoc<T>[]> {
      assertTenant(tenantId);
      if (scope) assertCollectionOwned(scope, collection, 'read');
      return store.query<T>(tenantId, collection, filter);
    },
    async commit(request: CommitRequest): Promise<CommitResult> {
      assertNotInGuardPhase('commit');
      const tenantId = request.tenantId;
      assertTenant(tenantId);
      if (!scope) return store.commit({ ...request });
      // Events need the context of the work that commits them (actor, cause, depth, mode), which a
      // cross-tenant view does not have: they are committed through `storeFor(ctx)` instead.
      if ((request.events ?? []).length > 0) {
        throw new StoreError(
          'EVENT_CONTEXT_REQUIRED',
          `Kit "${scope.kitId}" cannot publish events through systemStore: commit them through handles.storeFor(ctx), which stamps who and what caused them.`,
          { kitId: scope.kitId }
        );
      }
      const { writes } = scopeKitCommit(scope, request.writes, undefined);
      return store.commit({ tenantId, writes, events: [], ...kitCommitOptions(scope, request) });
    },
    async acquireFence(tenantId: string, fenceScope: string): Promise<number> {
      assertNotInGuardPhase('acquireFence');
      assertTenant(tenantId);
      return store.acquireFence(tenantId, kitFenceScope(scope, fenceScope));
    },
    getFenceEpoch(tenantId: string, fenceScope: string): Promise<number> {
      assertTenant(tenantId);
      return store.getFenceEpoch(tenantId, kitFenceScope(scope, fenceScope));
    },
    getRecoveryMode(): Promise<RecoveryMode> {
      return store.getRecoveryMode();
    },
    // review #9: no setRecoveryMode here. Recovery mode blocks every tenant's writes: it is the
    // host's to set (after a restore), never a kit's, even one granted cross-tenant state.
  });
}
