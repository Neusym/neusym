import type { EventHandler } from './bus.js';
import type { ActionEffectKind, RuntimeContext, RuntimeHandles } from './context.js';
import type { ConnectorManifest, DriverManifest, KitManifest } from './manifests.js';
import type { ContractBundle, PortContract } from './rules.js';
import type { EventInput, ReadOnlyTenantStoreView, TenantStoreView, WriteOp } from './store.js';
import type { Clock, IdGenerator } from './time.js';

export type GuardDecision = 'allow' | 'abstain' | 'deny' | 'require_approval';

export interface GuardVote {
  decision: GuardDecision;
  reason?: string;
  code?: string;
  /**
   * Deferred atomic state mutations committed ONLY during Phase 2 when the
   * final guard tally permits execution. Discarded on `deny` or `require_approval`.
   */
  commitWrites?: readonly WriteOp[];
  commitEvents?: readonly EventInput[];
  meta?: Record<string, unknown>;
}

export interface GuardEvalContext {
  readonly ctx: RuntimeContext;
  /** Read-only store view scoped to this guard kit's own collections: any write attempt fails closed. */
  readonly store: ReadOnlyTenantStoreView;
}

export type GuardHandler<TInput = unknown> = (
  evalCtx: GuardEvalContext,
  input: TInput
) => Promise<GuardVote> | GuardVote;

export interface GuardStageOutcome {
  kitId: string;
  stage: string;
  phase: string;
  vote: GuardVote;
}

export interface GuardTallyResult {
  decision: 'allow' | 'deny' | 'require_approval';
  reason?: string;
  code?: string;
  authorityKit?: string;
  /**
   * Who decided a `deny` or `require_approval`: the deciding stage as `kit:stage`, the authority
   * kit that did not allow, or `kernel` (malformed proposal, level ceiling, refused commit).
   */
  decidedBy?: string;
  stageOutcomes: readonly GuardStageOutcome[];
  committed: boolean;
  commitSeq?: number;
}

/** The `source` of the events the kernel publishes itself. */
export const KERNEL_EVENT_SOURCE = 'kernel' as const;

/**
 * Published by the kernel for every guard point run that does not end in `allow` (`deny` or
 * `require_approval`), whichever kit ran the point, so every refusal is on the event log with who
 * decided it. It carries ids and codes only, never a guard's reason text. Not published from inside
 * another guard's Phase 1 (read-only); the outer point's own result is recorded instead.
 */
export const EVENT_GUARD_REFUSED = 'guard.refused' as const;

/**
 * Published by the kernel when a `dead-letter` event consumer exhausts its retry attempts on an
 * event and sets it aside. Never emitted recursively for `bus.dead_lettered` itself.
 */
export const EVENT_BUS_DEAD_LETTERED = 'bus.dead_lettered' as const;

/**
 * Published by the kernel when a host records an operator's act (`Kernel.recordOperatorAct`): a
 * change a person made through the host, outside any run, such as `neusym seeds apply`. It says
 * what was done, to which ids and why; never the content that was changed. The event's `actorId`
 * is the operator. No kit can publish it, so every one on the log was written by a host.
 */
export const EVENT_OPERATOR_ACTED = 'operator.acted' as const;

/** Event types only the kernel publishes; a kit that tries is refused with `EVENT_RESERVED`. */
export const KERNEL_EVENT_TYPES: ReadonlySet<string> = new Set([
  EVENT_GUARD_REFUSED,
  EVENT_BUS_DEAD_LETTERED,
  EVENT_OPERATOR_ACTED,
]);

/** One thing an operator's act touched (`OperatorActedPayload.subjects`). */
export interface OperatorActSubject {
  /** What was acted on, as `<kind>:<id>` (for example `agent-def:writer`). */
  readonly ref: string;
  /** What came of it, as a short code (for example `applied` or `pending`). */
  readonly outcome: string;
  /** The ids the act wrote or now points at (a version, a release), never content. */
  readonly ids?: readonly string[];
}

export interface OperatorActedPayload {
  /** What the operator did, as `<area>.<verb>` (for example `seeds.apply`). */
  readonly action: string;
  readonly subjects: readonly OperatorActSubject[];
  /** Why, in the operator's words. */
  readonly reason?: string;
}

export interface BusDeadLetteredPayload {
  consumerId: string;
  eventSeq: number;
  eventType: string;
  attempts: number;
}

export interface GuardRefusedPayload {
  point: string;
  decision: 'deny' | 'require_approval';
  code: string;
  /** As in `GuardTallyResult.decidedBy`: `kit:stage`, the authority kit, or `kernel`. */
  decidedBy: string;
  authorityKit?: string;
  /** For `action.authorize`: the proposed tool and its effect. */
  toolName?: string;
  effect?: ActionEffectKind;
}

export type InterceptNext<TInput = unknown, TOutput = unknown> = (
  ctx: RuntimeContext,
  input: TInput
) => Promise<TOutput>;

export type InterceptHandler<TInput = unknown, TOutput = unknown> = (
  ctx: RuntimeContext,
  input: TInput,
  next: InterceptNext<TInput, TOutput>
) => Promise<TOutput>;

export interface ContextItem {
  id: string;
  source: string;
  tenantId: string;
  kind: string;
  content: unknown;
  tainted?: boolean;
  meta?: Record<string, unknown>;
}

export type CollectHandler<TInput = unknown> = (
  ctx: RuntimeContext,
  input: TInput
) => Promise<readonly ContextItem[]> | readonly ContextItem[];

export type FilterHandler<TInput = unknown> = (
  ctx: RuntimeContext,
  input: TInput,
  items: readonly ContextItem[]
) => Promise<readonly ContextItem[]> | readonly ContextItem[];

export interface KitInstance {
  /** Keyed by full versioned port name (e.g. `tasks@1`). */
  ports?: Record<string, unknown>;
  /** Keyed by declared `stage` name in `manifest.contributes`. */
  guards?: Record<string, GuardHandler<any>>;
  intercepts?: Record<string, InterceptHandler<any, any>>;
  collectors?: Record<string, CollectHandler<any>>;
  filters?: Record<string, FilterHandler<any>>;
  /** Keyed by event type (or `*`). */
  events?: Record<string, EventHandler>;
  start?(): Promise<void> | void;
  stop?(): Promise<void> | void;
}

export interface KitMigration {
  readonly fromVersion: number;
  readonly toVersion: number;
  readonly description?: string;
  migrate(store: TenantStoreView, ctx: RuntimeContext): Promise<void> | void;
}

export interface ContractVersionAdapter<TLegacy = unknown, TCurrent = unknown> {
  readonly legacyPort: string;
  readonly targetPort: string;
  adapt(currentInstance: TCurrent): TLegacy;
}

/**
 * A kit package's default export: its manifest (`kit.json`), the contracts it uses,
 * and the function that creates its running instance from validated config.
 */
export interface KitDefinition {
  readonly manifest: KitManifest;
  readonly contracts?: ContractBundle;
  /** Ordered sequential schema migrations (`fromVersion -> toVersion`) applied before `start()`. */
  readonly migrations?: readonly KitMigration[];
  /** Optional multi-version port adapters exposing legacy `@N` facades backed by a newer `@M` port. */
  readonly contractAdapters?: readonly ContractVersionAdapter[];
  create(handles: RuntimeHandles, config: Record<string, unknown>): KitInstance | Promise<KitInstance>;
}

/** Runtime environment passed by the driver loader when instantiating a driver. */
export interface DriverCreateEnv {
  readonly clock: Clock;
  readonly ids: IdGenerator;
  /** Lookup for versioned driver ports declared in `manifest.requires` (e.g. `store@1`). */
  requireDriver<T = unknown>(port: string): T;
  getDriver<T = unknown>(port: string): T | undefined;
  /** Secrets resolved from the profile binding's `secrets` map. */
  readonly secrets: Readonly<Record<string, string>>;
  /** Non-serializable runtime/test injections (e.g. `fetchFn`, `env`, scripted `turns`). */
  readonly runtime?: Readonly<Record<string, unknown>>;
}

export interface DriverInstance {
  flush?(): Promise<void> | void;
  close?(): Promise<void> | void;
  /**
   * Takes new values of the driver's secrets (all of them, as `env.secrets` had them) when a secret
   * leased from the vault was replaced (rotated, or a dynamic credential re-issued). A driver without
   * it keeps the values it started with until they stop working.
   */
  updateSecrets?(secrets: Readonly<Record<string, string>>): Promise<void> | void;
  /**
   * Throws when the driver cannot serve now: a store or queue that cannot reach its database, a vault
   * that is sealed or unreachable, an identity provider whose signing keys cannot be fetched. Hosts
   * call it for readiness probes, often, so it is cheap and quick; a driver without it counts as ready.
   */
  checkReady?(): Promise<void>;
}

/**
 * A driver package's default export: its manifest (`driver.json`), its port contract,
 * and a uniform constructor built by the driver loader from a profile binding.
 */
export interface DriverDefinition<TInstance = unknown> {
  readonly manifest: DriverManifest;
  readonly contract?: PortContract;
  create(env: DriverCreateEnv, config: Record<string, unknown>): TInstance | Promise<TInstance>;
}

/**
 * A connector package's default export: its manifest (`manifest.json`) and builder creating
 * tools from validated config.
 */
export interface ConnectorDefinition<TItem = unknown> {
  readonly manifest: ConnectorManifest;
  /**
   * Creates the connector's items. `runtime` holds `workspaceDir`, and, when the manifest declares
   * ports, `ports`: a read-only view of each declared port a kit provides and whose contract lists
   * `readMembers`, keyed by port (`artifacts@1`). A view's methods take the context the connector was
   * handed (a tool's `env.ctx`) and refuse any other; driver ports are never in it. A host may add
   * more values (`connectorRuntimeOverrides`).
   */
  create(
    config: Record<string, unknown>,
    runtime?: Readonly<Record<string, unknown>>
  ): readonly TItem[] | Promise<readonly TItem[]>;
}
