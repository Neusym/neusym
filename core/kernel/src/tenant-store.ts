import {
  KERNEL_EVENT_TYPES,
  StoreError,
  type CaptureLevel,
  type CommitRequest,
  type CommitResult,
  type EventInput,
  type EventRunContext,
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
} from '@nsym/sdk';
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
    mode: ctx.mode,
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
  for (const op of writes ?? []) {
    assertCollectionOwned(scope, op.collection, 'write');
  }
  const stamped: EventInput[] = [];
  for (const ev of events ?? []) {
    if (KERNEL_EVENT_TYPES.has(ev.type)) {
      throw new StoreError(
        'EVENT_RESERVED',
        `Kit "${scope.kitId}" cannot publish event "${ev.type}": only the kernel publishes it.`,
        { kitId: scope.kitId, eventType: ev.type }
      );
    }
    if (!scope.eventTypes.has(ev.type)) {
      throw new StoreError(
        'EVENT_NOT_DECLARED',
        `Kit "${scope.kitId}" cannot publish event "${ev.type}": it is not declared in its "events.publishes".`,
        { kitId: scope.kitId, eventType: ev.type }
      );
    }
    // Rebuilt field by field: a run context the kit put on the event is never carried over.
    stamped.push({
      ...(ev.id !== undefined ? { id: ev.id } : {}),
      type: ev.type,
      source: scope.kitId,
      traceId: ev.traceId,
      payload: ev.payload,
      ...runContext,
    });
  }
  return stamped;
}

function assertTenant(tenantId: string): void {
  if (!tenantId || tenantId.trim().length === 0) {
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
      return store.getFenceEpoch(tenantId, scopeName);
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
      const events = scope
        ? applyKitWriteScope(scope, request.writes, request.events, runContext)
        : request.events;
      return store.commit({ ...request, events, tenantId });
    },
    async acquireFence(fenceScope: string): Promise<number> {
      assertNotInGuardPhase('acquireFence');
      return store.acquireFence(tenantId, fenceScope);
    },
    getFenceEpoch(fenceScope: string): Promise<number> {
      return store.getFenceEpoch(tenantId, fenceScope);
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
    capabilities: [...store.capabilities],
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
      assertTenant(request.tenantId);
      const events = scope ? applyKitWriteScope(scope, request.writes, request.events) : request.events;
      return store.commit({ ...request, events });
    },
    async acquireFence(tenantId: string, fenceScope: string): Promise<number> {
      assertNotInGuardPhase('acquireFence');
      assertTenant(tenantId);
      return store.acquireFence(tenantId, fenceScope);
    },
    getFenceEpoch(tenantId: string, fenceScope: string): Promise<number> {
      assertTenant(tenantId);
      return store.getFenceEpoch(tenantId, fenceScope);
    },
    getRecoveryMode(): Promise<RecoveryMode> {
      return store.getRecoveryMode();
    },
    async setRecoveryMode(mode: RecoveryMode): Promise<void> {
      assertNotInGuardPhase('setRecoveryMode');
      return store.setRecoveryMode(mode);
    },
  });
}
