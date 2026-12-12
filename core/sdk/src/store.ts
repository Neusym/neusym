import type { CaptureLevel } from './capture.js';
import type { ExecutionMode } from './context.js';
import type { CollectionSpec } from './manifests.js';

export type StoreCapability = 'durable' | 'fencing' | 'dialect:sqlite' | 'dialect:postgres';

/**
 * The kernel store slot's port name, as `handles.deployment.drivers` lists it. Kits never bind the
 * slot themselves (they use `handles.storeFor`); this names it when a kit checks what the bound
 * store guarantees.
 */
export const STORE_SLOT_PORT = 'store@1' as const;
export type RecoveryMode = 'normal' | 'restore';

export type StoreErrorCode =
  | 'CAS_CONFLICT'
  | 'FENCE_STALE'
  | 'RESTORE_MODE_BLOCKED'
  | 'COLLECTION_NOT_DECLARED'
  | 'INDEX_NOT_DECLARED'
  | 'TENANT_REQUIRED'
  | 'PHASE1_WRITE_FORBIDDEN'
  | 'COLLECTION_NOT_OWNED'
  | 'EVENT_NOT_DECLARED'
  | 'EVENT_RESERVED'
  | 'DUPLICATE_EVENT_ID'
  | 'CONTEXT_NOT_ISSUED'
  | 'CONTEXT_TENANT_MISMATCH'
  | 'CONTEXT_ACTOR_MISMATCH'
  | 'CONTEXT_CAPTURE_WIDENED'
  | 'CONTEXT_MODE_WIDENED'
  | 'PORT_MEMBERS_UNDECLARED'
  | 'PORT_TENANT_BINDING_UNDECLARED'
  | 'CONTEXT_CAPTURE_INVALID'
  | 'EVENT_CONTEXT_REQUIRED'
  | 'EVENT_DEPTH_EXCEEDED'
  | 'EVENT_CHAIN_BUDGET_SPENT'
  | 'EVENT_CHAIN_ANCHOR_NOT_FOUND'
  | 'EVENT_CHAIN_ANCHOR_INVALID';

export class StoreError extends Error {
  readonly code: StoreErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: StoreErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'StoreError';
    this.code = code;
    this.details = details;
  }
}

export interface StoredDoc<T = Record<string, unknown>> {
  tenantId: string;
  collection: string;
  id: string;
  version: number;
  data: T;
  updatedAt: string;
}

export interface PutWriteOp {
  kind: 'put';
  collection: string;
  id: string;
  /** Stored as JSON by every driver: `undefined` fields are dropped and non-JSON values are not preserved. */
  data: Record<string, unknown>;
  /**
   * Optional optimistic concurrency check:
   * - `0` requires the document to not exist yet (create-only).
   * - `> 0` requires the current version to equal `expectedVersion`.
   */
  expectedVersion?: number;
}

export interface DeleteWriteOp {
  kind: 'delete';
  collection: string;
  id: string;
  expectedVersion?: number;
}

export type WriteOp = PutWriteOp | DeleteWriteOp;

export interface FenceCheck {
  scope: string;
  epoch: number;
}

/**
 * Where in a run an event was committed, for whom, and what caused it. The kernel stamps these from
 * the committing context (`storeFor(ctx)` and guard Phase 2), replacing anything a kit set, so they
 * cannot be forged. Store drivers persist them as given.
 */
export interface EventRunContext {
  runId?: string;
  taskId?: string;
  spanId?: string;
  mode?: ExecutionMode;
  /** The actor the committing context acts for; event delivery hands it on to the handler. */
  actorId?: string;
  /** The id of the event whose delivery committed this one; absent for work no event started. */
  causationId?: string;
  /** Event hops from the work that started the chain: 0 outside any delivery, the cause's depth + 1 inside one. */
  depth?: number;
  /** The session the committing work belongs to; absent when it has none or sessions are off. */
  sessionId?: string;
  /**
   * What observers may keep of the committing work, when below `content` (absent means `content`).
   * Event delivery hands it on, so a listener never keeps more than the work that caused the event allowed.
   */
  capture?: CaptureLevel;
}

export interface EventInput extends EventRunContext {
  /** Optional caller-chosen id. Event ids are unique store-wide; a repeat fails with `DUPLICATE_EVENT_ID`. */
  id?: string;
  type: string;
  source: string;
  traceId: string;
  payload: unknown;
}

export interface StoredEvent extends EventRunContext {
  seq: number;
  id: string;
  type: string;
  source: string;
  tenantId: string;
  traceId: string;
  payload: unknown;
  occurredAt: string;
}

export interface DedupeOption {
  key: string;
  ttlMs: number;
}

export interface CommitRequest {
  tenantId: string;
  writes?: readonly WriteOp[];
  events?: readonly EventInput[];
  fence?: FenceCheck;
  dedupeKey?: DedupeOption;
  /**
   * Set to `true` only by recovery/reconciliation operations permitted to write
   * while `recoveryMode === 'restore'`.
   */
  allowDuringRestore?: boolean;
}

export interface TenantCommitRequest {
  writes?: readonly WriteOp[];
  events?: readonly EventInput[];
  fence?: FenceCheck;
  dedupeKey?: DedupeOption;
  allowDuringRestore?: boolean;
}

export interface CommitResult {
  ok: true;
  /**
   * Store-wide commit counter: strictly increasing with every applied commit and persisted by
   * durable drivers, so it keeps increasing across restarts. A deduplicated commit returns the
   * `commitSeq` of the original commit.
   */
  commitSeq: number;
  deduplicated: boolean;
  events: readonly StoredEvent[];
}

export type IndexScalar = string | number | boolean | null;

/**
 * Exact-match lookup on a declared index. Every driver returns matches ordered by document `id`
 * ascending by default (or descending when `order: 'desc'`), optionally starting strictly after
 * `afterId` in that order (`id > afterId` for `'asc'`, `id < afterId` for `'desc'`), and applies
 * `limit` after ordering.
 */
export interface QueryByIndex {
  index: string;
  values: readonly IndexScalar[];
  /** Sort direction on document `id` (default `'asc'`). */
  order?: 'asc' | 'desc';
  /** Keyset cursor: returns only documents strictly after `afterId` in `order`. */
  afterId?: string;
  limit?: number;
}

/**
 * A read of the event log, in `seq` order (`'asc'` by default, or `'desc'` for newest first).
 * Every filter given must match; `limit` applies after filtering and ordering.
 */
export interface ReadEventsOptions {
  tenantId?: string;
  afterSeq?: number;
  /** Sort direction on event `seq` (default `'asc'`). */
  order?: 'asc' | 'desc';
  limit?: number;
  /** Only these event types. */
  types?: readonly string[];
  runId?: string;
  taskId?: string;
  traceId?: string;
  causationId?: string;
  sessionId?: string;
}

/**
 * The tenants with events after a given seq, and the log's head when it was read. Every event at or
 * below `headSeq` is visible: a store whose seqs are taken before their commits land (a Postgres
 * `BIGSERIAL`) reports the seq just below the oldest one still in flight, not `MAX(seq)`, because the
 * bus scans from `headSeq` next and would never discover an event that became visible below it.
 */
export interface EventTenantScan {
  tenantIds: readonly string[];
  headSeq: number;
}

/**
 * Where a bus consumer new to a store starts: every event in the log (`beginning`), or only events
 * committed after it was first registered (`latest`).
 */
export type ConsumerStartAt = 'beginning' | 'latest';

/** A failure still being retried, or one given up on and set aside (the cursor moved past it). */
export type DeliveryFailureStatus = 'retrying' | 'dead_lettered';

export interface DeliveryFailureInput {
  tenantId: string;
  consumerId: string;
  seq: number;
  eventId: string;
  eventType: string;
  message: string;
}

export interface DeliveryFailureRecord extends DeliveryFailureInput {
  /** Failed deliveries of this event to this consumer so far. */
  attempts: number;
  status: DeliveryFailureStatus;
  firstFailedAt: string;
  lastFailedAt: string;
}

export interface RecordDeliveryFailureOptions {
  /**
   * Dead-letter the event once it has failed this many times: the failure is marked
   * `dead_lettered` and the consumer's cursor moves past it, in one atomic step.
   */
  deadLetterAfter?: number;
  /**
   * Counts the failure only while this fence, in the failure's tenant, is still at `epoch`; otherwise
   * fails with `FENCE_STALE` and records nothing. A bus passes its delivery claim, so a delivery
   * another process took over cannot count an attempt.
   */
  fence?: FenceCheck;
}

export interface AdvanceCursorOptions {
  /**
   * Moves the cursor only while this fence, in the cursor's tenant, is still at `epoch`; otherwise
   * fails with `FENCE_STALE` and changes nothing (a bus passes its delivery claim).
   */
  fence?: FenceCheck;
}

export interface ListDeliveryFailuresOptions {
  tenantId?: string;
  consumerId?: string;
  status?: DeliveryFailureStatus;
}

export interface PruneEventsOptions {
  /** Delete events strictly older than this ISO-8601 timestamp (`occurredAt < beforeIso`). */
  beforeIso: string;
  /** Optional upper bound on `seq` (`seq <= beforeSeq`). */
  beforeSeq?: number;
}

export interface PruneEventsResult {
  readonly tenantId: string;
  /** Number of events removed for this tenant. */
  readonly removed: number;
  /** Number of events still kept for this tenant after pruning. */
  readonly kept: number;
  /** Effective seq ceiling enforced by active consumer cursors (and `beforeSeq`), when bounded. */
  readonly upToSeq?: number;
}

/**
 * Raw multi-tenant store kernel slot implemented by `drivers/store/*`.
 */
export interface StoreSlot {
  readonly capabilities: readonly StoreCapability[];
  registerCollections(specs: readonly CollectionSpec[]): void;
  get<T = Record<string, unknown>>(
    tenantId: string,
    collection: string,
    id: string
  ): Promise<StoredDoc<T> | undefined>;
  query<T = Record<string, unknown>>(
    tenantId: string,
    collection: string,
    filter: QueryByIndex
  ): Promise<readonly StoredDoc<T>[]>;
  commit(request: CommitRequest): Promise<CommitResult>;
  acquireFence(tenantId: string, scope: string): Promise<number>;
  getFenceEpoch(tenantId: string, scope: string): Promise<number>;
  readEvents(options?: ReadEventsOptions): Promise<readonly StoredEvent[]>;
  /** Tenants with at least one event after `afterSeq` (cheap for a bus finding work across tenants). */
  scanEventTenants(afterSeq: number): Promise<EventTenantScan>;
  /**
   * Registers a bus consumer store-wide, once, and returns the seq it starts after: 0 for
   * `beginning`; for `latest`, the log's head at first registration (the same visible head as
   * `EventTenantScan.headSeq`), unless the consumer already
   * has a cursor (a consumer that switches to `latest` keeps its place). Later calls return the
   * recorded value whatever they pass.
   */
  registerConsumer(consumerId: string, startAt: ConsumerStartAt): Promise<number>;
  getCursor(tenantId: string, consumerId: string): Promise<number>;
  /**
   * Moves a consumer's cursor forward (never back) and clears its `retrying` failures at or
   * below `lastSeq`, atomically.
   */
  advanceCursor(tenantId: string, consumerId: string, lastSeq: number, options?: AdvanceCursorOptions): Promise<void>;
  /** Counts one failed delivery of an event to a consumer and returns the failure as recorded. */
  recordDeliveryFailure(
    failure: DeliveryFailureInput,
    options?: RecordDeliveryFailureOptions
  ): Promise<DeliveryFailureRecord>;
  /** Failures still being retried and dead-lettered ones, ordered by tenant, consumer and seq. */
  listDeliveryFailures(options?: ListDeliveryFailuresOptions): Promise<readonly DeliveryFailureRecord[]>;
  /** Drops one failure record, retrying or dead-lettered (after a redelivery succeeded). Never moves a cursor. */
  resolveDeliveryFailure(tenantId: string, consumerId: string, seq: number): Promise<void>;
  /**
   * Prunes old events of one tenant (`occurredAt < beforeIso`) while preserving monotonic sequence
   * numbers, every event not yet acked by all registered consumers, and every event referenced by an
   * unresolved delivery failure (retrying or dead-lettered) (§7 #16).
   */
  pruneEvents?(tenantId: string, options: PruneEventsOptions): Promise<PruneEventsResult>;
  getRecoveryMode(): Promise<RecoveryMode>;
  setRecoveryMode(mode: RecoveryMode): Promise<void>;
  close?(): Promise<void>;
}

/**
 * Read-only tenant-scoped store view handed to Phase 1 guard evaluators.
 */
export interface ReadOnlyTenantStoreView {
  readonly tenantId: string;
  get<T = Record<string, unknown>>(collection: string, id: string): Promise<StoredDoc<T> | undefined>;
  query<T = Record<string, unknown>>(
    collection: string,
    filter: QueryByIndex
  ): Promise<readonly StoredDoc<T>[]>;
  getFenceEpoch(scope: string): Promise<number>;
  getRecoveryMode(): Promise<RecoveryMode>;
}

/**
 * Tenant-bound store view handed to every kit. A kit cannot specify a foreign `tenantId`.
 */
export interface TenantStoreView extends ReadOnlyTenantStoreView {
  commit(request: TenantCommitRequest): Promise<CommitResult>;
  acquireFence(scope: string): Promise<number>;
}

/**
 * Cross-tenant store view handed ONLY to kits that declare `requests.systemStore: true`
 * and are explicitly listed in the workspace's `grants.systemStore`.
 */
export interface SystemStoreView {
  readonly capabilities: readonly StoreCapability[];
  get<T = Record<string, unknown>>(
    tenantId: string,
    collection: string,
    id: string
  ): Promise<StoredDoc<T> | undefined>;
  query<T = Record<string, unknown>>(
    tenantId: string,
    collection: string,
    filter: QueryByIndex
  ): Promise<readonly StoredDoc<T>[]>;
  commit(request: CommitRequest): Promise<CommitResult>;
  acquireFence(tenantId: string, scope: string): Promise<number>;
  getFenceEpoch(tenantId: string, scope: string): Promise<number>;
  getRecoveryMode(): Promise<RecoveryMode>;
}
