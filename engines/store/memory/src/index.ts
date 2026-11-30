import {
  STORE_CONTRACT,
  StoreError,
  type AdvanceCursorOptions,
  type CollectionSpec,
  type CommitRequest,
  type CommitResult,
  type ConsumerStartAt,
  type DeliveryFailureInput,
  type DeliveryFailureRecord,
  type EventTenantScan,
  type FenceCheck,
  type ListDeliveryFailuresOptions,
  type PruneEventsOptions,
  type PruneEventsResult,
  type QueryByIndex,
  type ReadEventsOptions,
  type RecordDeliveryFailureOptions,
  type RecoveryMode,
  type StoreCapability,
  type StoredDoc,
  type StoredEvent,
  type StoreEngine,
} from '@neusym/contract-store';
import type { Clock, EngineDefinition, EngineManifest, IdGenerator } from '@neusym/sdk';
import engineJson from '../engine.json' with { type: 'json' };

export const MEMORY_STORE_MANIFEST: EngineManifest = engineJson as EngineManifest;

export interface MemoryStoreOptions {
  clock: Clock;
  ids: IdGenerator;
}

function readFieldPath(data: Record<string, unknown>, fieldPath: string): unknown {
  const segments = fieldPath.split('.');
  let cur: unknown = data;
  for (const seg of segments) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur;
}

function encodeIndexKey(values: readonly unknown[]): string {
  return JSON.stringify(values.map((v) => (v === undefined ? null : v)));
}

/** Stores values the way durable engines do (as JSON), so tests on this engine see the same data shape. */
function toJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value ?? null)) as T;
}

function docKey(tenantId: string, collection: string, id: string): string {
  return `${tenantId}\0${collection}\0${id}`;
}

function fenceKey(tenantId: string, scope: string): string {
  return `${tenantId}\0${scope}`;
}

function cursorKey(tenantId: string, consumerId: string): string {
  return `${tenantId}\0${consumerId}`;
}

function dedupeMapKey(tenantId: string, key: string): string {
  return `${tenantId}\0${key}`;
}

function failureKey(tenantId: string, consumerId: string, seq: number): string {
  return `${tenantId}\0${consumerId}\0${seq}`;
}

/** Whether an event passes every filter of a read (the tenant and seq bounds are checked by the caller). */
function matchesEventFilter(ev: StoredEvent, options: ReadEventsOptions | undefined): boolean {
  if (!options) return true;
  if (options.types && !options.types.includes(ev.type)) return false;
  if (options.runId !== undefined && ev.runId !== options.runId) return false;
  if (options.taskId !== undefined && ev.taskId !== options.taskId) return false;
  if (options.traceId !== undefined && ev.traceId !== options.traceId) return false;
  if (options.causationId !== undefined && ev.causationId !== options.causationId) return false;
  if (options.sessionId !== undefined && ev.sessionId !== options.sessionId) return false;
  return true;
}

function compareFailures(a: DeliveryFailureRecord, b: DeliveryFailureRecord): number {
  if (a.tenantId !== b.tenantId) return a.tenantId < b.tenantId ? -1 : 1;
  if (a.consumerId !== b.consumerId) return a.consumerId < b.consumerId ? -1 : 1;
  return a.seq - b.seq;
}

export class MemoryStore implements StoreEngine {
  readonly capabilities: readonly StoreCapability[] = [
    ...(MEMORY_STORE_MANIFEST.capabilities as readonly StoreCapability[]),
  ];

  private readonly collections = new Map<string, CollectionSpec>();
  private readonly docs = new Map<string, StoredDoc<Record<string, unknown>>>();
  /**
   * review #32: the version a deleted document had, so the document created again under its id
   * continues from it, and a write that read it before the delete fails its CAS.
   */
  private readonly tombstones = new Map<string, number>();
  private readonly fences = new Map<string, number>();
  private readonly events: StoredEvent[] = [];
  private readonly eventIds = new Set<string>();
  private readonly cursors = new Map<string, number>();
  private readonly consumers = new Map<string, number>();
  private readonly failures = new Map<string, DeliveryFailureRecord>();
  private readonly dedupeKeys = new Map<string, { commitSeq: number; expiresAtMs: number }>();
  private recoveryMode: RecoveryMode = 'normal';
  private commitSeq = 0;
  private eventSeq = 0;

  constructor(private readonly options: MemoryStoreOptions) {}

  registerCollections(specs: readonly CollectionSpec[]): void {
    for (const spec of specs) {
      this.collections.set(spec.name, spec);
    }
  }

  async get<T = Record<string, unknown>>(
    tenantId: string,
    collection: string,
    id: string
  ): Promise<StoredDoc<T> | undefined> {
    this.assertTenant(tenantId);
    this.assertCollection(collection);
    const found = this.docs.get(docKey(tenantId, collection, id));
    return found ? (structuredClone(found) as StoredDoc<T>) : undefined;
  }

  async query<T = Record<string, unknown>>(
    tenantId: string,
    collection: string,
    filter: QueryByIndex
  ): Promise<readonly StoredDoc<T>[]> {
    this.assertTenant(tenantId);
    const colSpec = this.assertCollection(collection);
    const idxSpec = colSpec.indexes.find((i) => i.name === filter.index);
    if (!idxSpec) {
      throw new StoreError(
        'INDEX_NOT_DECLARED',
        `Index "${filter.index}" is not declared on collection "${collection}".`
      );
    }
    if (filter.values.length !== idxSpec.fields.length) {
      throw new Error(
        `Index "${filter.index}" on "${collection}" expects ${idxSpec.fields.length} value(s), got ${filter.values.length}.`
      );
    }
    if (filter.limit !== undefined && (!Number.isInteger(filter.limit) || filter.limit < 0)) {
      throw new Error(`Query limit must be a non-negative integer, got ${filter.limit}.`);
    }

    const targetKey = encodeIndexKey(filter.values);
    const matches: StoredDoc<T>[] = [];

    const order = filter.order ?? 'asc';
    if (order !== 'asc' && order !== 'desc') {
      throw new Error(`Query order must be "asc" or "desc", got ${String(order)}.`);
    }
    const afterId = filter.afterId;
    if (afterId !== undefined && typeof afterId !== 'string') {
      throw new Error('Query afterId must be a string.');
    }

    for (const doc of this.docs.values()) {
      if (doc.tenantId !== tenantId || doc.collection !== collection) continue;
      if (afterId !== undefined && (order === 'asc' ? doc.id <= afterId : doc.id >= afterId)) continue;
      const actualKey = encodeIndexKey(idxSpec.fields.map((f) => readFieldPath(doc.data, f)));
      if (actualKey === targetKey) {
        matches.push(structuredClone(doc) as StoredDoc<T>);
      }
    }

    // Contract: ordered by document id (asc or desc), keyset filtered, limit applied after ordering.
    matches.sort((a, b) => {
      const cmp = a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
      return order === 'desc' ? -cmp : cmp;
    });
    return filter.limit !== undefined ? matches.slice(0, filter.limit) : matches;
  }

  async commit(request: CommitRequest): Promise<CommitResult> {
    this.assertTenant(request.tenantId);

    if (this.recoveryMode === 'restore' && !request.allowDuringRestore) {
      throw new StoreError(
        'RESTORE_MODE_BLOCKED',
        'Store is in recovery mode ("restore"); normal writes are blocked until reconciled.'
      );
    }

    const nowMs = this.options.clock.nowMs();
    const nowIso = this.options.clock.nowIso();

    // Check tenant-scoped fencing epoch before touching state or returning deduplicated commits
    this.assertFence(request.tenantId, request.fence);

    // Check dedupeKey before touching state
    if (request.dedupeKey) {
      for (const [k, entry] of this.dedupeKeys) {
        if (entry.expiresAtMs <= nowMs) this.dedupeKeys.delete(k);
      }
      const dk = dedupeMapKey(request.tenantId, request.dedupeKey.key);
      const existing = this.dedupeKeys.get(dk);
      if (existing && existing.expiresAtMs > nowMs) {
        return {
          ok: true,
          commitSeq: existing.commitSeq,
          deduplicated: true,
          events: [],
        };
      }
    }

    const writes = request.writes ?? [];
    // Validate all writes on a virtual overlay so multi-write commits are 100% atomic
    const overlay = new Map<string, StoredDoc<Record<string, unknown>> | null>();
    const overlayTombstones = new Map<string, number>();

    for (const op of writes) {
      this.assertCollection(op.collection);
      const key = docKey(request.tenantId, op.collection, op.id);
      const current = overlay.has(key) ? (overlay.get(key) ?? undefined) : this.docs.get(key);
      const currentVersion = current?.version ?? 0;
      // An absent document continues after the version it was deleted at, if it was.
      const baseVersion = current?.version ?? overlayTombstones.get(key) ?? this.tombstones.get(key) ?? 0;

      if (op.expectedVersion !== undefined && op.expectedVersion !== currentVersion) {
        throw new StoreError(
          'CAS_CONFLICT',
          `CAS conflict on ${op.collection}/${op.id}: expected version ${op.expectedVersion}, actual ${currentVersion}.`,
          { collection: op.collection, id: op.id, expectedVersion: op.expectedVersion, actualVersion: currentVersion }
        );
      }

      if (op.kind === 'put') {
        overlay.set(key, {
          tenantId: request.tenantId,
          collection: op.collection,
          id: op.id,
          version: baseVersion + 1,
          data: toJson(op.data),
          updatedAt: nowIso,
        });
      } else {
        if (current !== undefined) overlayTombstones.set(key, current.version);
        overlay.set(key, null);
      }
    }

    // Prepare every event before touching state, so a bad event cannot leave a half-applied commit
    const preparedEvents: Omit<StoredEvent, 'seq'>[] = [];
    const newEventIds = new Set<string>();
    for (const ev of request.events ?? []) {
      const id = ev.id ?? this.options.ids.next('evt');
      if (this.eventIds.has(id) || newEventIds.has(id)) {
        throw new StoreError('DUPLICATE_EVENT_ID', `Event id "${id}" already exists in the event log.`, {
          eventId: id,
        });
      }
      newEventIds.add(id);
      preparedEvents.push({
        id,
        type: ev.type,
        source: ev.source,
        tenantId: request.tenantId,
        traceId: ev.traceId,
        ...(ev.runId !== undefined ? { runId: ev.runId } : {}),
        ...(ev.taskId !== undefined ? { taskId: ev.taskId } : {}),
        ...(ev.spanId !== undefined ? { spanId: ev.spanId } : {}),
        ...(ev.mode !== undefined ? { mode: ev.mode } : {}),
        ...(ev.actorId !== undefined ? { actorId: ev.actorId } : {}),
        ...(ev.causationId !== undefined ? { causationId: ev.causationId } : {}),
        ...(ev.depth !== undefined ? { depth: ev.depth } : {}),
        ...(ev.sessionId !== undefined ? { sessionId: ev.sessionId } : {}),
        ...(ev.capture !== undefined ? { capture: ev.capture } : {}),
        payload: toJson(ev.payload),
        occurredAt: nowIso,
      });
    }

    // Apply all validated mutations atomically
    for (const [key, nextDoc] of overlay) {
      if (nextDoc === null) this.docs.delete(key);
      else this.docs.set(key, nextDoc);
    }
    for (const [key, version] of overlayTombstones) this.tombstones.set(key, version);

    this.commitSeq++;
    const appendedEvents: StoredEvent[] = [];
    for (const prepared of preparedEvents) {
      this.eventSeq++;
      const stored: StoredEvent = { seq: this.eventSeq, ...prepared };
      this.events.push(stored);
      this.eventIds.add(stored.id);
      appendedEvents.push(structuredClone(stored));
    }

    if (request.dedupeKey) {
      const dk = dedupeMapKey(request.tenantId, request.dedupeKey.key);
      this.dedupeKeys.set(dk, {
        commitSeq: this.commitSeq,
        expiresAtMs: nowMs + request.dedupeKey.ttlMs,
      });
    }

    return {
      ok: true,
      commitSeq: this.commitSeq,
      deduplicated: false,
      events: appendedEvents,
    };
  }

  async acquireFence(tenantId: string, scope: string): Promise<number> {
    this.assertTenant(tenantId);
    const key = fenceKey(tenantId, scope);
    const next = (this.fences.get(key) ?? 0) + 1;
    this.fences.set(key, next);
    return next;
  }

  async getFenceEpoch(tenantId: string, scope: string): Promise<number> {
    this.assertTenant(tenantId);
    return this.fences.get(fenceKey(tenantId, scope)) ?? 0;
  }

  async readEvents(options?: ReadEventsOptions): Promise<readonly StoredEvent[]> {
    if (options?.limit !== undefined && (!Number.isInteger(options.limit) || options.limit < 0)) {
      throw new Error(`readEvents limit must be a non-negative integer, got ${options.limit}.`);
    }
    const order = options?.order ?? 'asc';
    if (order !== 'asc' && order !== 'desc') {
      throw new Error(`readEvents order must be "asc" or "desc", got ${String(order)}.`);
    }
    const afterSeq = options?.afterSeq ?? 0;
    const out: StoredEvent[] = [];
    if (options?.limit === 0) return out;
    if (order === 'desc') {
      for (let i = this.events.length - 1; i >= 0; i--) {
        const ev = this.events[i]!;
        if (ev.seq <= afterSeq) break;
        if (options?.tenantId !== undefined && ev.tenantId !== options.tenantId) continue;
        if (!matchesEventFilter(ev, options)) continue;
        out.push(structuredClone(ev));
        if (options?.limit !== undefined && out.length >= options.limit) break;
      }
      return out;
    }
    for (const ev of this.events) {
      if (ev.seq <= afterSeq) continue;
      if (options?.tenantId !== undefined && ev.tenantId !== options.tenantId) continue;
      if (!matchesEventFilter(ev, options)) continue;
      out.push(structuredClone(ev));
      if (options?.limit !== undefined && out.length >= options.limit) break;
    }
    return out;
  }

  async scanEventTenants(afterSeq: number): Promise<EventTenantScan> {
    const tenantIds = new Set<string>();
    for (const ev of this.events) {
      if (ev.seq > afterSeq) tenantIds.add(ev.tenantId);
    }
    return { tenantIds: [...tenantIds].sort(), headSeq: this.eventSeq };
  }

  async registerConsumer(consumerId: string, startAt: ConsumerStartAt): Promise<number> {
    const existing = this.consumers.get(consumerId);
    if (existing !== undefined) return existing;
    const hasCursor = [...this.cursors.keys()].some((key) => key.endsWith(`\0${consumerId}`));
    const startSeq = startAt === 'latest' && !hasCursor ? this.eventSeq : 0;
    this.consumers.set(consumerId, startSeq);
    return startSeq;
  }

  async getCursor(tenantId: string, consumerId: string): Promise<number> {
    this.assertTenant(tenantId);
    return this.cursors.get(cursorKey(tenantId, consumerId)) ?? 0;
  }

  async advanceCursor(
    tenantId: string,
    consumerId: string,
    lastSeq: number,
    options: AdvanceCursorOptions = {}
  ): Promise<void> {
    this.assertTenant(tenantId);
    this.assertFence(tenantId, options.fence);
    const key = cursorKey(tenantId, consumerId);
    const current = this.cursors.get(key) ?? 0;
    if (lastSeq > current) {
      this.cursors.set(key, lastSeq);
    }
    for (const [fKey, failure] of this.failures) {
      if (
        failure.status === 'retrying' &&
        failure.tenantId === tenantId &&
        failure.consumerId === consumerId &&
        failure.seq <= lastSeq
      ) {
        this.failures.delete(fKey);
      }
    }
  }

  async recordDeliveryFailure(
    failure: DeliveryFailureInput,
    options: RecordDeliveryFailureOptions = {}
  ): Promise<DeliveryFailureRecord> {
    this.assertTenant(failure.tenantId);
    this.assertFence(failure.tenantId, options.fence);
    const key = failureKey(failure.tenantId, failure.consumerId, failure.seq);
    const nowIso = this.options.clock.nowIso();
    const previous = this.failures.get(key);
    const attempts = (previous?.attempts ?? 0) + 1;
    const deadLetter =
      previous?.status === 'dead_lettered' ||
      (options.deadLetterAfter !== undefined && attempts >= options.deadLetterAfter);
    const record: DeliveryFailureRecord = {
      tenantId: failure.tenantId,
      consumerId: failure.consumerId,
      seq: failure.seq,
      eventId: failure.eventId,
      eventType: failure.eventType,
      message: failure.message,
      attempts,
      status: deadLetter ? 'dead_lettered' : 'retrying',
      firstFailedAt: previous?.firstFailedAt ?? nowIso,
      lastFailedAt: nowIso,
    };
    this.failures.set(key, record);
    if (deadLetter) {
      const cKey = cursorKey(failure.tenantId, failure.consumerId);
      if (failure.seq > (this.cursors.get(cKey) ?? 0)) this.cursors.set(cKey, failure.seq);
    }
    return { ...record };
  }

  async resolveDeliveryFailure(tenantId: string, consumerId: string, seq: number): Promise<void> {
    this.assertTenant(tenantId);
    this.failures.delete(failureKey(tenantId, consumerId, seq));
  }

  async pruneEvents(tenantId: string, options: PruneEventsOptions): Promise<PruneEventsResult> {
    this.assertTenant(tenantId);
    if (!options.beforeIso || typeof options.beforeIso !== 'string') {
      throw new Error('pruneEvents requires a non-empty beforeIso timestamp.');
    }
    if (options.beforeSeq !== undefined && (!Number.isInteger(options.beforeSeq) || options.beforeSeq < 0)) {
      throw new Error(`pruneEvents beforeSeq must be a non-negative integer, got ${options.beforeSeq}.`);
    }
    let upToSeq: number | undefined = options.beforeSeq;
    for (const [consumerId, startSeq] of this.consumers) {
      const pos = Math.max(this.cursors.get(cursorKey(tenantId, consumerId)) ?? 0, startSeq);
      upToSeq = upToSeq === undefined ? pos : Math.min(upToSeq, pos);
    }
    const pinnedSeqs = new Set<number>();
    for (const failure of this.failures.values()) {
      if (failure.tenantId === tenantId) pinnedSeqs.add(failure.seq);
    }
    let removed = 0;
    let kept = 0;
    const remaining: StoredEvent[] = [];
    for (const ev of this.events) {
      if (ev.tenantId !== tenantId) {
        remaining.push(ev);
        continue;
      }
      const eligible =
        ev.occurredAt < options.beforeIso &&
        (upToSeq === undefined || ev.seq <= upToSeq) &&
        !pinnedSeqs.has(ev.seq);
      if (eligible) {
        removed++;
      } else {
        kept++;
        remaining.push(ev);
      }
    }
    this.events.length = 0;
    this.events.push(...remaining);
    return {
      tenantId,
      removed,
      kept,
      ...(upToSeq !== undefined ? { upToSeq } : {}),
    };
  }

  async listDeliveryFailures(options: ListDeliveryFailuresOptions = {}): Promise<readonly DeliveryFailureRecord[]> {
    return [...this.failures.values()]
      .filter(
        (f) =>
          (options.tenantId === undefined || f.tenantId === options.tenantId) &&
          (options.consumerId === undefined || f.consumerId === options.consumerId) &&
          (options.status === undefined || f.status === options.status)
      )
      .sort(compareFailures)
      .map((f) => ({ ...f }));
  }

  async getRecoveryMode(): Promise<RecoveryMode> {
    return this.recoveryMode;
  }

  async setRecoveryMode(mode: RecoveryMode): Promise<void> {
    this.recoveryMode = mode;
  }

  private assertTenant(tenantId: string): void {
    if (!tenantId || tenantId.trim().length === 0) {
      throw new StoreError('TENANT_REQUIRED', 'A non-empty tenantId is required.');
    }
  }

  /** `FENCE_STALE` unless the tenant's fence is still at the given epoch. */
  private assertFence(tenantId: string, fence: FenceCheck | undefined): void {
    if (!fence) return;
    const currentEpoch = this.fences.get(fenceKey(tenantId, fence.scope)) ?? 0;
    if (fence.epoch !== currentEpoch) {
      throw new StoreError(
        'FENCE_STALE',
        `Stale fence epoch for scope "${fence.scope}": expected ${currentEpoch}, got ${fence.epoch}.`,
        { scope: fence.scope, expectedEpoch: currentEpoch, providedEpoch: fence.epoch }
      );
    }
  }

  private assertCollection(collection: string): CollectionSpec {
    const spec = this.collections.get(collection);
    if (!spec) {
      throw new StoreError(
        'COLLECTION_NOT_DECLARED',
        `Collection "${collection}" has not been registered with the store.`
      );
    }
    return spec;
  }
}

export function createMemoryStore(options: MemoryStoreOptions): MemoryStore {
  return new MemoryStore(options);
}

export const memoryStoreEngine: EngineDefinition<MemoryStore> = {
  manifest: MEMORY_STORE_MANIFEST,
  contract: STORE_CONTRACT,
  create(env) {
    return new MemoryStore({ clock: env.clock, ids: env.ids });
  },
};

export default memoryStoreEngine;
