import {
  CAPTURE_LEVELS,
  captureAllows,
  captureOf,
  EVENT_BUS_DEAD_LETTERED,
  isCaptureLevel,
  isSpanDetail,
  isValidSessionId,
  KERNEL_EVENT_SOURCE,
  narrowestCapture,
  SESSION_ID_PATTERN,
  SPAN_DETAILS,
  StoreError,
} from '@neusym/sdk';
import type {
  BusDeadLetteredPayload,
  CaptureLevel,
  ObserveSettings,
  DeploymentInfo,
  ActionProposal,
  IssueContextInput,
  BusDeliveryFailure,
  BusDeliveryReport,
  BusSlot,
  Clock,
  CommitRequest,
  CommitResult,
  CompositionPlan,
  CompositionRule,
  ContextItem,
  ContractBundle,
  DeliveryFailureRecord,
  DriverInstance,
  EventTenantScan,
  DriverManifest,
  EventRunContext,
  ExecutionMode,
  GuardTallyResult,
  IdGenerator,
  InterceptNext,
  KitDefinition,
  KitInstance,
  PortContract,
  TenantBinding,
  ProfileManifest,
  PruneEventsOptions,
  PruneEventsResult,
  ReadEventsOptions,
  RunGuardsOptions,
  RuntimeContext,
  RuntimeHandles,
  SpanSink,
  StoredEvent,
  StoreSlot,
  WorkspaceGrants,
  WorkspaceLevel,
  WorkspaceResilienceConfig,
} from '@neusym/sdk';
import { mergeContractBundles, type ContractSource, type MergedContracts } from './contracts.js';
import { currentDeliveryDepth, runInDelivery } from './delivery-depth.js';
import { currentGuardPhase } from './guard-phase.js';
import { orderDriversByDependencies } from './driver-order.js';
import { ExtensionExecutor } from './executor.js';
import {
  KIT_SCHEMA_VERSIONS_SPEC,
  runKitMigrationsForTenant,
  type KitMigrationPlanReport,
} from './migrations.js';
import { planWorkspace } from './planner.js';
import {
  CODE_KIT_CIRCUIT_OPEN,
  KitResilienceController,
  type KitCircuitSnapshot,
} from './resilience.js';
import {
  createKitDataScope,
  createSystemStoreView,
  createTenantStoreView,
  eventRunContextOf,
} from './tenant-store.js';
import { Tracer } from './tracer.js';

/** The driver port whose driver receives spans when no `spanSink` is given. */
const TELEMETRY_DRIVER_SLOT = 'telemetry';

/**
 * The sink spans go to: `spanSink` when given (`false` turns span recording off), else the bound
 * telemetry driver when it records spans, else none.
 */
function resolveSpanSink(options: KernelBootOptions): SpanSink | undefined {
  if (options.spanSink === false) return undefined;
  if (options.spanSink) return options.spanSink;
  const telemetry = options.drivers.get(TELEMETRY_DRIVER_SLOT)?.instance as Partial<SpanSink> | undefined;
  if (telemetry && typeof telemetry.recordSpan === 'function') {
    return { recordSpan: (span) => telemetry.recordSpan!(span) };
  }
  return undefined;
}

/** Kernel slots are reached through `handles.storeFor` and declarative `events`, never as raw ports. */
const KERNEL_SLOT_PORTS: ReadonlySet<string> = new Set(['store@1', 'bus@1']);

/**
 * Key under which a kernel-issued context carries its binding. Module-private, and each binding
 * object is registered with the kernel that issued it, so a kit cannot mint one: copying a binding
 * onto another object only works for the tenant and actor it was issued for.
 */
const CONTEXT_BINDING: unique symbol = Symbol('neusym.kernel.context-binding');

/** What the kernel issued a context for. Events are stamped from here, never from the context's fields. */
interface ContextBinding {
  readonly tenantId: string;
  readonly actorId?: string;
  /** The event whose delivery the context handles. */
  readonly causationId?: string;
  /** The depth events committed from the context get. */
  readonly eventDepth: number;
  /** The most the work may capture; a copy may lower its `capture`, never raise it above this. */
  readonly capture: CaptureLevel;
  /**
   * The mode the work was issued in. A copy of `live` work may move to `shadow` or `simulation` (as
   * `evals` does for a replay); non-`live` work never moves back to `live` or to another mode, so a
   * replay cannot reach the live tools its recording stands in for.
   */
  readonly mode: ExecutionMode;
}

const EXECUTION_MODES: ReadonlySet<string> = new Set<ExecutionMode>(['live', 'shadow', 'simulation']);

function isExecutionMode(value: unknown): value is ExecutionMode {
  return typeof value === 'string' && EXECUTION_MODES.has(value);
}

/** The binding a context carries (unchecked; `checkedContext` decides whether it counts). */
function bindingOf(ctx: RuntimeContext): ContextBinding | undefined {
  return (ctx as BoundContext | undefined)?.[CONTEXT_BINDING];
}

/** Host-managed driver lifecycle methods: never exposed on kit facades. */
const DRIVER_LIFECYCLE_METHODS: ReadonlySet<PropertyKey> = new Set(['close', 'flush', 'start', 'stop']);

/**
 * A frozen facade over a driver for kits: only the members its port contract declares
 * (`allowedMembers`), never host lifecycle methods (`close`/`flush`/`start`/`stop`), object fields
 * (raw stores, options), or undeclared own function fields (such as `fetchFn`). There is no
 * fallback without a members list: a TS-`private` method or field is a plain property at runtime,
 * so only an explicit allowlist can keep driver internals (tokens, helpers) away from kits.
 */
/** Binds `tenantId` into `args` as `binding` says, or refuses a call naming another tenant (review #2). */
function bindTenant(port: string, member: string, binding: TenantBinding, args: unknown[], tenantId: string): void {
  if (binding === 'none' || binding === 'platform' || 'ctx' in binding) return;
  const refuse = (named: unknown): StoreError =>
    new StoreError(
      'CONTEXT_TENANT_MISMATCH',
      `${port} ${member}() named tenant ${JSON.stringify(named)} for a context of tenant "${tenantId}".`,
      { port, member, tenantId, named }
    );
  if (binding.field === undefined) {
    if (args[binding.arg] !== tenantId) throw refuse(args[binding.arg]);
    return;
  }
  const field = binding.field;
  const bound = (value: unknown): Record<string, unknown> => {
    if (value === undefined || value === null) return { [field]: tenantId };
    if (typeof value !== 'object' || Array.isArray(value)) throw refuse(undefined);
    // contract review #6: the driver always gets a copy, read once (a getter or proxy answers once,
    // into a plain data property), with the tenant set on the copy. Handing on the caller's own
    // object let a getter show the check one tenant and the driver another.
    const copy: Record<string, unknown> = { ...(value as Record<string, unknown>) };
    const named = copy[field];
    if (named !== undefined && named !== tenantId) throw refuse(named);
    copy[field] = tenantId;
    return copy;
  };
  if (binding.each === true) {
    const list = args[binding.arg];
    if (!Array.isArray(list)) throw refuse(undefined);
    // The driver gets a new plain array, each index read once, never the caller's: an own or
    // subclass `map` could hand back unbound items, a proxy could show the check one element and
    // the driver another, and `map` keeps holes the driver would read as missing items.
    const length = list.length;
    const copies: Record<string, unknown>[] = [];
    for (let i = 0; i < length; i++) {
      const item: unknown = list[i];
      // An element of a batch is a record; a hole or a missing one is refused, not invented.
      if (item === undefined || item === null) throw refuse(undefined);
      copies[i] = bound(item);
    }
    args[binding.arg] = copies;
    return;
  }
  args[binding.arg] = bound(args[binding.arg]);
}

/** Refuses a call to `port`'s `member` while a guard's Phase 1 runs (it may call only `readMembers`). */
function assertNotInGuardPhase(port: string, member: PropertyKey): void {
  const frame = currentGuardPhase();
  if (frame) {
    throw Object.assign(
      new Error(
        `${port} ${String(member)}() called while guard "${frame.kitId}:${frame.stage}" on "${frame.point}" is being evaluated. Guard Phase 1 is read-only; only the port's readMembers may be called.`
      ),
      { code: 'PHASE1_WRITE_FORBIDDEN', port, member: String(member), ...frame }
    );
  }
}

function methodFacade(
  port: string,
  instance: unknown,
  allowedMembers: readonly string[],
  readMembers: readonly string[] = [],
  /**
   * review #2: for a tenant-bound port, what each member becomes on the kit's facade (`undefined`
   * leaves it off); called with the guard-checked method.
   */
  bindMember?: (member: string, method: (...args: unknown[]) => unknown) => ((...args: unknown[]) => unknown) | undefined
): object {
  if (instance === null || typeof instance !== 'object') return Object.freeze({});
  const allow = new Set<PropertyKey>(allowedMembers);
  const reads = new Set<PropertyKey>(readMembers);
  const facade: Record<PropertyKey, unknown> = {};
  const seen = new Set<PropertyKey>();
  for (let level: object | null = instance; level && level !== Object.prototype; level = Object.getPrototypeOf(level)) {
    for (const key of Reflect.ownKeys(level)) {
      if (key === 'constructor' || seen.has(key) || DRIVER_LIFECYCLE_METHODS.has(key)) continue;
      if (!allow.has(key)) continue;
      seen.add(key);
      // Read through the instance (not the descriptor), so a proxy or getter answers as it would to a caller.
      const value: unknown = Reflect.get(instance, key, instance);
      if (typeof value === 'function') {
        const method = (value as (...args: unknown[]) => unknown).bind(instance);
        // review #5: a guard's Phase 1 is read-only through drivers too, not only through the store.
        const checkedMethod = reads.has(key)
          ? method
          : (...args: unknown[]) => {
              assertNotInGuardPhase(port, key);
              return method(...args);
            };
        if (bindMember === undefined) {
          facade[key] = checkedMethod;
        } else {
          const bound = bindMember(String(key), checkedMethod);
          if (bound !== undefined) facade[key] = bound;
        }
      } else if (value === null || ['string', 'number', 'boolean', 'bigint', 'undefined'].includes(typeof value)) {
        facade[key] = value;
      } else if (Array.isArray(value) && value.every((v) => typeof v === 'string')) {
        facade[key] = Object.freeze([...value]);
      }
    }
  }
  return Object.freeze(facade);
}

/**
 * What a facade hands on for a member that is not a method: a primitive, or a frozen copy of a list of
 * strings (as `methodFacade` does). Anything else (the provider's config object, a map it keeps) would
 * let a consumer change what every other kit shares, so it reads as `undefined`.
 */
function inertMemberValue(value: unknown): unknown {
  if (value === null || ['string', 'number', 'boolean', 'bigint', 'undefined', 'symbol'].includes(typeof value)) {
    return value;
  }
  if (Array.isArray(value) && value.every((v) => typeof v === 'string')) return Object.freeze([...value]);
  return undefined;
}

/**
 * What a kit gets for another kit's port (review #1): a frozen object whose methods are the provider's,
 * bound to it, and whose other members read through to it. A consumer cannot replace a method (an
 * authorization check, say) on the object every other kit shares, nor reach a mutable object of the
 * provider's through a member: those read through as `inertMemberValue` allows, checked on every read
 * since a member may change. Each call's first argument goes through `latch` (review #4): a context the
 * caller narrowed reaches the provider bound to that narrowing, so the provider cannot widen it back.
 */
function kitPortFacade(
  port: string,
  instance: unknown,
  latch: (arg: unknown) => unknown,
  /** contract review #20: the contract's `hostMembers`, which kits never get. */
  hostOnly: ReadonlySet<PropertyKey> = new Set(),
  /**
   * The contract's `readMembers`, when it lists them: while a guard's Phase 1 runs, only these may be
   * called (review #5, as on driver ports). A contract without the list leaves every member callable;
   * the provider's own store view still refuses its writes there.
   */
  reads?: ReadonlySet<PropertyKey>
): unknown {
  if (instance === null || typeof instance !== 'object') return instance;
  const facade: Record<PropertyKey, unknown> = {};
  const seen = new Set<PropertyKey>();
  for (let level: object | null = instance; level && level !== Object.prototype; level = Object.getPrototypeOf(level)) {
    for (const key of Reflect.ownKeys(level)) {
      if (key === 'constructor' || seen.has(key) || hostOnly.has(key)) continue;
      seen.add(key);
      const value: unknown = Reflect.get(instance, key, instance);
      if (typeof value === 'function') {
        const method = (value as (...args: unknown[]) => unknown).bind(instance);
        const readOnlyChecked = reads !== undefined && !reads.has(key);
        Object.defineProperty(facade, key, {
          value: (...args: unknown[]) => {
            if (readOnlyChecked) assertNotInGuardPhase(port, key);
            return args.length > 0 ? method(latch(args[0]), ...args.slice(1)) : method();
          },
          enumerable: true,
          writable: false,
          configurable: false,
        });
      } else {
        Object.defineProperty(facade, key, {
          get: () => inertMemberValue(Reflect.get(instance, key, instance)),
          enumerable: true,
          configurable: false,
        });
      }
    }
  }
  return Object.freeze(facade);
}

/** Whether a context issued in `issued` mode may run in `requested`: the same mode, or out of `live`. */
function modeAllows(issued: ExecutionMode, requested: ExecutionMode): boolean {
  return requested === issued || issued === 'live';
}

/** Checks `workspace.json` `observe` and returns it with its defaults applied. */
function resolveObserveSettings(observe: ObserveSettings | undefined): Required<ObserveSettings> {
  const capture = observe?.capture ?? 'content';
  if (!isCaptureLevel(capture)) {
    throw new Error(`observe.capture must be one of ${CAPTURE_LEVELS.join(', ')}, got ${JSON.stringify(capture)}.`);
  }
  const spans = observe?.spans ?? 'stages';
  if (!isSpanDetail(spans)) {
    throw new Error(`observe.spans must be one of ${SPAN_DETAILS.join(', ')}, got ${JSON.stringify(spans)}.`);
  }
  const sessions = observe?.sessions ?? true;
  if (typeof sessions !== 'boolean') {
    throw new Error(`observe.sessions must be true or false, got ${JSON.stringify(sessions)}.`);
  }
  const tenantCapture = observe?.tenantCapture ?? {};
  for (const [tenantId, level] of Object.entries(tenantCapture)) {
    if (!isCaptureLevel(level)) {
      throw new Error(
        `observe.tenantCapture["${tenantId}"] must be one of ${CAPTURE_LEVELS.join(', ')}, got ${JSON.stringify(level)}.`
      );
    }
  }
  return Object.freeze({ capture, spans, sessions, tenantCapture: Object.freeze({ ...tenantCapture }) });
}

/** Longest event chain a commit may extend when `maxEventDepth` is not set. */
export const DEFAULT_MAX_EVENT_DEPTH = 8;

/**
 * How committed events reach listeners:
 * - `manual`: only when the host calls `drainEvents` or `replayEvents` (deterministic; tests).
 * - `auto`: every commit with events schedules a delivery for its tenant. Hosts call
 *   `settleEvents()` before reading what listeners build (summaries, ledgers).
 */
export type EventDeliveryMode = 'manual' | 'auto';

/** An automatic delivery that reported failed handlers or the round limit, or threw. */
export interface DeliveryIssue {
  readonly tenantId: string;
  readonly report?: BusDeliveryReport;
  readonly error?: unknown;
  /**
   * The delay (ms) of the retry this delivery scheduled for the tenant, when it scheduled one. Absent
   * when nothing was left behind, or a retry was already pending.
   */
  readonly retryInMs?: number;
}

/**
 * With automatic delivery: how a tenant whose delivery left a consumer held on a failed event
 * (`onFailure: "block"`, or `"dead-letter"` with attempts left), threw, or hit the round limit is
 * delivered again without waiting for its next commit. The first retry comes `baseMs` after the
 * failure and each further one twice as late, up to `maxMs`; a delivery that leaves nothing held resets it.
 */
export interface DeliveryRetryOptions {
  /** Delay before the first retry (default `DEFAULT_DELIVERY_RETRY.baseMs`). */
  readonly baseMs?: number;
  /** Longest delay between retries (default `DEFAULT_DELIVERY_RETRY.maxMs`). */
  readonly maxMs?: number;
}

export const DEFAULT_DELIVERY_RETRY: Readonly<Required<DeliveryRetryOptions>> = Object.freeze({ baseMs: 250, maxMs: 30_000 });

/** Whether an automatic delivery left work it will not finish without another delivery. */
function leftWorkBehind(report: BusDeliveryReport | undefined, threw: boolean): boolean {
  if (threw) return true;
  if (!report) return false;
  // A failure that was not dead-lettered holds its consumer on that event until it is retried. A
  // delivery that yielded to another bus on the same store is retried too (review #30): if that bus
  // stops, nothing else would deliver the tenant's events.
  return (
    report.roundLimitReached === true ||
    report.yielded === true ||
    (report.failures ?? []).some((f) => !f.deadLettered)
  );
}

function resolveDeliveryRetry(retry: DeliveryRetryOptions | undefined): Required<DeliveryRetryOptions> {
  const baseMs = retry?.baseMs ?? DEFAULT_DELIVERY_RETRY.baseMs;
  const maxMs = retry?.maxMs ?? Math.max(baseMs, DEFAULT_DELIVERY_RETRY.maxMs);
  if (!Number.isFinite(baseMs) || baseMs < 0) throw new Error(`Kernel deliveryRetry.baseMs must be a non-negative number, got ${baseMs}.`);
  if (!Number.isFinite(maxMs) || maxMs < baseMs) {
    throw new Error(`Kernel deliveryRetry.maxMs must be a number no smaller than baseMs (${baseMs}), got ${maxMs}.`);
  }
  return { baseMs, maxMs };
}

/** A read of one tenant's event log (`readEvents` options without the tenant). */
export type EventQuery = Omit<ReadEventsOptions, 'tenantId'>;

type BoundContext = RuntimeContext & { readonly [CONTEXT_BINDING]?: ContextBinding };

/**
 * Orders kits so that a kit is created after the kits providing its required ports.
 * Stable for kits without such a dependency; a cycle keeps the given order (those kits
 * must resolve each other lazily).
 */
function orderKitsByRequiredPorts(kits: readonly KitDefinition[]): KitDefinition[] {
  const byId = new Map(kits.map((k) => [k.manifest.id, k]));
  const providerOf = new Map<string, string>();
  for (const k of kits) {
    for (const port of k.manifest.provides) providerOf.set(port, k.manifest.id);
  }

  const ordered: KitDefinition[] = [];
  const state = new Map<string, 'visiting' | 'done'>();
  const visit = (kit: KitDefinition): void => {
    const id = kit.manifest.id;
    if (state.has(id)) return;
    state.set(id, 'visiting');
    for (const port of kit.manifest.requires) {
      const providerId = providerOf.get(port);
      const provider = providerId && providerId !== id ? byId.get(providerId) : undefined;
      if (provider) visit(provider);
    }
    state.set(id, 'done');
    ordered.push(kit);
  };
  for (const k of kits) visit(k);
  return ordered;
}

/** One bound driver's answer to a readiness check. */
export interface DriverReadiness {
  /** The port name the driver is bound to (`store`, `vault`, `identity`, ...). */
  readonly port: string;
  readonly driverId: string;
  readonly ready: boolean;
  /** Why not, when not ready: the driver's error code (or `NOT_READY`) and message. */
  readonly code?: string;
  readonly message?: string;
}

export interface KernelReadiness {
  /** Booted, not stopping, and every driver that can tell says it can serve. */
  readonly ready: boolean;
  readonly drivers: readonly DriverReadiness[];
}

const DEFAULT_READINESS_TIMEOUT_MS = 2_000;

export interface BoundDriverEntry {
  readonly manifest: DriverManifest;
  readonly instance: unknown;
  readonly contract?: PortContract;
}

export interface KernelBootOptions {
  /** Explicit workspace authority level (Rule 8). */
  level: WorkspaceLevel;
  profile: ProfileManifest;
  /** The kits this workspace loads. Each is confined to what its own manifest (`kit.json`) declares. */
  kits: readonly KitDefinition[];
  /**
   * Bound drivers keyed by port name (e.g. `store`, `bus`, `model`, `telemetry`).
   * Must include `store` (`store@1`) and `bus` (`bus@1`); no duplicate top-level `store`/`bus` options.
   */
  drivers: ReadonlyMap<string, BoundDriverEntry>;
  /** Optional explicit driver dependency order (used for reverse-order shutdown). */
  driverOrder?: readonly string[];
  clock: Clock;
  ids: IdGenerator;
  /** Additional contract definitions (ports, extension points, events) beyond those attached to kits/drivers. */
  contracts?: ContractBundle;
  /**
   * The level policy's socket rules (`Z5`-`Z8`), normally `PLATFORM_LEVEL_RULES` from
   * `@neusym/contract-levels`. Required; only an isolated single-kit test passes `[]`.
   */
  levelRules: readonly CompositionRule[];
  extraRules?: readonly CompositionRule[];
  /** What the workspace grants to kits that request it (for example `systemStore`). */
  grants?: WorkspaceGrants;
  /** Per-kit config overrides, keyed by kit id; validated against each kit's `configSchema`. */
  kitConfigs?: Readonly<Record<string, Record<string, unknown>>>;
  /**
   * Where finished spans go. Defaults to the bound `telemetry` driver (when it has `recordSpan`);
   * `false` records no spans. Span ids are assigned either way.
   */
  spanSink?: SpanSink | false;
  /**
   * How long `stop()` waits for asynchronous span writes still in flight (default 5000 ms); spans
   * still pending then are counted as dropped, so a stuck sink cannot keep the host from stopping.
   */
  spanFlushTimeoutMs?: number;
  /**
   * How many asynchronous span writes may be pending at once (default `DEFAULT_SPAN_MAX_IN_FLIGHT`,
   * 10 000); spans that finish while that many are pending are dropped and counted in `droppedSpans`.
   */
  spanMaxInFlight?: number;
  /** How committed events reach listeners (default `manual`). */
  eventDelivery?: EventDeliveryMode;
  /**
   * The deepest event a commit may add (default `DEFAULT_MAX_EVENT_DEPTH`). An event handler's
   * events are one deeper than the event it handles; a commit past the limit fails with
   * `EVENT_DEPTH_EXCEEDED`, which stops a chain of events that keep causing each other.
   */
  maxEventDepth?: number;
  /** Told about every automatic delivery that reported failures, hit the round limit, or threw. */
  onDeliveryIssue?: (issue: DeliveryIssue) => void;
  /** With automatic delivery: when a delivery that left work behind is retried (see `DeliveryRetryOptions`). */
  deliveryRetry?: DeliveryRetryOptions;
  /**
   * What observing kits may keep (`workspace.json` `observe`): the workspace's and each tenant's
   * capture ceiling, which spans are recorded, and whether work carries session ids. Defaults:
   * capture `content`, spans `stages`, sessions on.
   */
  observe?: ObserveSettings;
  /** Per-kit stage latency budgets and circuit-breaker policies. */
  resilience?: WorkspaceResilienceConfig;
  /**
   * Tenants whose kit schema migrations are applied automatically before `kit.start()` (default
   * `['default']`; `[]` applies none).
   */
  migrationTenants?: readonly string[];
}

export interface CreateContextInput {
  tenantId: string;
  traceId?: string;
  runId?: string;
  taskId?: string;
  actorId?: string;
  mode?: ExecutionMode;
  /**
   * For work an event started and the host resumes later (a queued task): the causing event's id,
   * and the depth that work's events get (the cause's depth + 1). Both default to none and 0.
   */
  causationId?: string;
  eventDepth?: number;
  /** The session the work belongs to (see `SESSION_ID_PATTERN`); dropped when sessions are off. */
  sessionId?: string;
  /**
   * What the work may capture. The context gets the lowest of this, the workspace's and the
   * tenant's ceiling, so a request can only lower what the workspace allows.
   */
  capture?: CaptureLevel;
}

/**
 * Every contract the drivers, kits and host carry, merged by the same rules `neusym plan` uses on the
 * contract packages: a second, different definition of a port, point or event stops boot.
 */
function collectContracts(options: KernelBootOptions): MergedContracts {
  const sources: ContractSource[] = [];
  for (const entry of options.drivers.values()) {
    if (entry.contract) sources.push({ source: `driver:${entry.manifest.id}`, bundle: { ports: [entry.contract] } });
  }
  for (const kit of options.kits) {
    if (kit.contracts) sources.push({ source: `kit:${kit.manifest.id}`, bundle: kit.contracts });
  }
  if (options.contracts) sources.push({ source: 'host', bundle: options.contracts });
  return mergeContractBundles(sources);
}

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** The workspace's level and its kits and drivers by version, sorted and frozen. */
function describeDeployment(level: WorkspaceLevel, options: KernelBootOptions): DeploymentInfo {
  const kits = options.kits
    .map((k) => Object.freeze({ id: k.manifest.id, version: k.manifest.version }))
    .sort((a, b) => byText(a.id, b.id));
  const drivers = [...options.drivers.values()]
    .map((e) =>
      Object.freeze({
        port: e.manifest.port,
        id: e.manifest.id,
        version: e.manifest.version,
        ...(e.manifest.capabilities !== undefined && e.manifest.capabilities.length > 0
          ? { capabilities: Object.freeze([...e.manifest.capabilities].sort()) }
          : {}),
      })
    )
    .sort((a, b) => byText(a.port, b.port) || byText(a.id, b.id));
  return Object.freeze({ level, kits: Object.freeze(kits), drivers: Object.freeze(drivers) });
}

export class Kernel {
  readonly plan: CompositionPlan;
  readonly level: WorkspaceLevel;
  /** The level and the kits and drivers this kernel runs, by version (handed to kits as `handles.deployment`). */
  readonly deployment: DeploymentInfo;
  private readonly store: StoreSlot;
  private readonly bus: BusSlot;
  private readonly driverStopOrder: readonly string[];
  private readonly ports = new Map<string, unknown>();
  private readonly kitInstances = new Map<string, KitInstance>();
  private readonly executor: ExtensionExecutor;
  private readonly resilience: KitResilienceController;
  private readonly tracer: Tracer;
  private readonly issuedBindings = new WeakSet<ContextBinding>();
  /**
   * Ports bound to drivers (as opposed to provided by kits), and the facades kits get for them: one
   * per port and kit, since a facade checks contexts in the name of the kit it was made for.
   */
  private readonly driverPorts = new Set<string>();
  private readonly driverFacades = new Map<string, object>();
  /** The frozen facades kits get for kit-provided ports (review #1). */
  private readonly kitFacades = new Map<string, unknown>();
  private readonly maxEventDepth: number;
  /** The workspace's observation settings, defaults applied. */
  readonly observe: Readonly<Required<ObserveSettings>>;
  /** Tenants with an automatic delivery scheduled that has not started yet. */
  private readonly scheduledDeliveries = new Set<string>();
  /** Automatic deliveries scheduled or running. */
  private readonly activeDeliveries = new Set<Promise<void>>();
  private readonly deliveryRetry: Required<DeliveryRetryOptions>;
  /** Per tenant: the timer of its next delivery retry, and how many retries in a row left work behind. */
  private readonly retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly retryStreaks = new Map<string, number>();
  /** Set once the bus has registered its subscriptions; automatic delivery starts then. */
  private deliveryStarted = false;
  /** Stop handle for the bus's background multi-process watcher (`bus.watch`), when active. */
  private stopBusWatch?: () => Promise<void>;
  private stopping = false;
  private booted = false;
  /** Set once stop() ran: drivers are closed and registrations stay behind, so this kernel never boots again (review #10). */
  private stopped = false;
  /** Set when boot() failed: what it started was stopped, but its registrations stay, so it never boots again. */
  private bootFailed = false;
  /** Hosts told when a tenant's event log may have grown (`watchEvents`). */
  private readonly eventWatchers = new Set<(tenantId: string) => void>();
  /** Per tenant: the end of its latest `migrateTenant` run (settled, never rejecting), while one runs. */
  private readonly tenantMigrations = new Map<string, Promise<void>>();
  /**
   * The clock, ids and sleep every context the kernel issues carries, and every checked copy gets
   * back: the kernel's own, so no copy hands another kit a clock or ids of the caller's choosing.
   */
  private readonly contextNowMs = (): number => this.options.clock.nowMs();
  private readonly contextNowIso = (): string => this.options.clock.nowIso();
  private readonly contextNextId = (prefix?: string): string => this.options.ids.next(prefix);
  private readonly contextSleep = (ms: number): Promise<void> => this.sleep(ms);

  constructor(private readonly options: KernelBootOptions) {
    const storeEntry = options.drivers.get('store');
    if (!storeEntry || storeEntry.manifest.port !== 'store@1') {
      throw new Error('Kernel requires a bound "store" driver providing "store@1" in options.drivers.');
    }
    const busEntry = options.drivers.get('bus');
    if (!busEntry || busEntry.manifest.port !== 'bus@1') {
      throw new Error('Kernel requires a bound "bus" driver providing "bus@1" in options.drivers.');
    }
    const maxEventDepth = options.maxEventDepth ?? DEFAULT_MAX_EVENT_DEPTH;
    if (!Number.isInteger(maxEventDepth) || maxEventDepth < 0) {
      throw new Error(`Kernel maxEventDepth must be a non-negative integer, got ${options.maxEventDepth}.`);
    }
    this.maxEventDepth = maxEventDepth;
    this.observe = resolveObserveSettings(options.observe);
    this.deliveryRetry = resolveDeliveryRetry(options.deliveryRetry);

    // Every commit the kernel or a kit makes goes through this view of the store: it refuses events
    // past the depth limit, and (with automatic delivery) wakes the bus for the committing tenant.
    this.store = this.watchCommits(storeEntry.instance as StoreSlot);
    this.bus = busEntry.instance as BusSlot;

    const driverManifests = new Map<string, DriverManifest>();
    for (const [portName, entry] of options.drivers) {
      driverManifests.set(portName, entry.manifest);
    }

    this.driverStopOrder = options.driverOrder
      ? [...options.driverOrder].reverse()
      : [...orderDriversByDependencies(driverManifests)].reverse();

    const { portContracts, points, events } = collectContracts(options);

    this.plan = planWorkspace({
      level: options.level,
      profile: options.profile,
      kits: options.kits.map((k) => k.manifest),
      drivers: driverManifests,
      portContracts,
      points,
      events,
      grants: options.grants,
      kitConfigs: options.kitConfigs,
      levelRules: options.levelRules,
      extraRules: options.extraRules,
    });

    this.level = this.plan.level;
    this.deployment = describeDeployment(this.level, options);
    if (options.spanMaxInFlight !== undefined && (!Number.isInteger(options.spanMaxInFlight) || options.spanMaxInFlight < 1)) {
      throw new Error(`Kernel spanMaxInFlight must be a positive integer, got ${options.spanMaxInFlight}.`);
    }
    this.tracer = new Tracer(resolveSpanSink(options), options.clock, options.ids, {
      detail: this.observe.spans,
      sessions: this.observe.sessions,
      ...(options.spanMaxInFlight !== undefined ? { maxInFlight: options.spanMaxInFlight } : {}),
    });
    this.resilience = new KitResilienceController(options.clock, options.resilience);
    this.executor = new ExtensionExecutor(
      this.store,
      this.plan.authorities,
      this.level,
      this.plan.points,
      this.tracer,
      (ctx) => this.eventRunContextFor(ctx),
      (original, passed, kitId) => {
        // A host-run chain may start from a context the kernel never issued (the host is trusted):
        // there is no binding to hold a stage to, so the stage's context passes on as before.
        const expected = bindingOf(original);
        return expected === undefined ? passed : this.checkedContext(passed, kitId, expected);
      },
      this.resilience
    );
  }

  /** A view of `raw` whose `commit` enforces the event depth limit and schedules automatic delivery. */
  private watchCommits(raw: StoreSlot): StoreSlot {
    const commit = async (request: CommitRequest): Promise<CommitResult> => {
      for (const ev of request.events ?? []) {
        if ((ev.depth ?? 0) > this.maxEventDepth) {
          throw new StoreError(
            'EVENT_DEPTH_EXCEEDED',
            `Event "${ev.type}" from "${ev.source}" would be ${ev.depth} hops from the work that started its chain; the limit is ${this.maxEventDepth}. Events that keep causing each other are refused here.`,
            { eventType: ev.type, source: ev.source, depth: ev.depth, maxEventDepth: this.maxEventDepth, causationId: ev.causationId }
          );
        }
      }
      const result = await raw.commit(request);
      if (result.events.length > 0) {
        this.scheduleDelivery(request.tenantId);
        this.tellEventWatchers(request.tenantId);
      }
      return result;
    };
    return new Proxy(raw, {
      get(target, prop) {
        if (prop === 'commit') return commit;
        const value: unknown = Reflect.get(target, prop, target);
        return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
  }

  /**
   * Calls `listener` with a tenant whenever its event log may have grown: after each commit with
   * events in this process, and, with automatic delivery on a bus that watches other processes
   * (Postgres), when one of them committed. A hint for hosts that show the log live: read the log
   * to see what is new; a call may repeat or name a tenant with nothing new. Returns the function
   * that stops the calls. A listener that throws is ignored.
   */
  watchEvents(listener: (tenantId: string) => void): () => void {
    this.eventWatchers.add(listener);
    return () => {
      this.eventWatchers.delete(listener);
    };
  }

  private tellEventWatchers(tenantId: string): void {
    for (const listener of [...this.eventWatchers]) {
      try {
        listener(tenantId);
      } catch {
        // A failing listener never fails the commit that told it.
      }
    }
  }

  /** With automatic delivery: one delivery per tenant waiting to start, however many commits asked. */
  private scheduleDelivery(tenantId: string): void {
    if (this.options.eventDelivery !== 'auto' || !this.deliveryStarted || this.stopping) return;
    if (this.scheduledDeliveries.has(tenantId)) return;
    this.scheduledDeliveries.add(tenantId);
    const delivery = Promise.resolve().then(async () => {
      this.scheduledDeliveries.delete(tenantId);
      let issue: DeliveryIssue | undefined;
      let report: BusDeliveryReport | undefined;
      let threw = false;
      try {
        report = await this.bus.drain(tenantId);
        await this.publishDeadLetterEvents(report);
        if (report.failed > 0 || report.roundLimitReached) issue = { tenantId, report };
      } catch (error) {
        threw = true;
        issue = { tenantId, error };
      }
      // A consumer held on a failed event is retried on a timer: no later commit may ever come to
      // wake the bus for this tenant, and a `dead-letter` consumer only reaches its last attempt
      // (and lets the events behind it through) by being retried.
      const retryInMs = leftWorkBehind(report, threw) ? this.scheduleRetry(tenantId) : this.clearRetry(tenantId);
      if (issue) {
        this.reportDeliveryIssue(retryInMs !== undefined ? { ...issue, retryInMs } : issue);
      }
    });
    this.activeDeliveries.add(delivery);
    void delivery.then(() => this.activeDeliveries.delete(delivery));
  }

  private reportDeliveryIssue(issue: DeliveryIssue): void {
    try {
      const returned: unknown = this.options.onDeliveryIssue?.(issue);
      // An async listener's rejection is swallowed too.
      if (returned instanceof Promise) returned.catch(() => undefined);
    } catch {
      // A failing listener must not turn into an unhandled rejection; the next drain reports again.
    }
  }

  /**
   * Schedules the tenant's next delivery retry (unless one is pending) with exponential backoff, and
   * returns its delay. The wait is real time, not `clock.sleep`: a test clock's `sleep` advances at
   * once, which would retry a failing consumer in a tight loop. Timers never keep the process
   * alive, and `stop()` clears them.
   */
  private scheduleRetry(tenantId: string): number | undefined {
    if (this.stopping) return undefined;
    const pending = this.retryTimers.get(tenantId);
    if (pending !== undefined) return undefined;
    const streak = this.retryStreaks.get(tenantId) ?? 0;
    const { baseMs, maxMs } = this.deliveryRetry;
    const delay = Math.min(maxMs, baseMs * 2 ** Math.min(streak, 30));
    this.retryStreaks.set(tenantId, streak + 1);
    const timer = setTimeout(() => {
      this.retryTimers.delete(tenantId);
      this.scheduleDelivery(tenantId);
    }, delay);
    timer.unref?.();
    this.retryTimers.set(tenantId, timer);
    return delay;
  }

  /** The tenant's deliveries caught up: no retry is needed, and the backoff starts over. */
  private clearRetry(tenantId: string): undefined {
    const timer = this.retryTimers.get(tenantId);
    if (timer !== undefined) clearTimeout(timer);
    this.retryTimers.delete(tenantId);
    this.retryStreaks.delete(tenantId);
    return undefined;
  }

  /**
   * The run context events committed from `ctx` carry: run, task, span, mode and session from the
   * context; actor, cause and depth from the kernel's own record of it; capture as the lower of the
   * context's and the record's. The session is left out when sessions are off or nothing may be captured.
   */
  private eventRunContextFor(ctx: RuntimeContext): EventRunContext {
    const binding = (ctx as BoundContext | undefined)?.[CONTEXT_BINDING];
    const issued = binding && this.issuedBindings.has(binding) ? binding : undefined;
    const capture = narrowestCapture(ctx.capture, issued?.capture);
    return eventRunContextOf(ctx, {
      // Non-live work is stamped with the mode it was issued in, whatever a copy claims.
      mode: issued && issued.mode !== 'live' ? issued.mode : (ctx.mode ?? 'live'),
      ...(issued?.actorId !== undefined ? { actorId: issued.actorId } : {}),
      ...(issued?.causationId !== undefined ? { causationId: issued.causationId } : {}),
      // review #6: never shallower than the delivery being handled, whichever context commits.
      depth: Math.max(issued?.eventDepth ?? 0, currentDeliveryDepth()),
      capture,
      ...(this.keepsSession(ctx.sessionId, capture) ? {} : { sessionId: null }),
    });
  }

  /** Whether work may carry `sessionId`: sessions are on, the id is well formed and the work captures something. */
  private keepsSession(sessionId: string | undefined, capture: CaptureLevel): boolean {
    return this.observe.sessions && capture !== 'none' && isValidSessionId(sessionId);
  }

  /** The most work for `tenantId` may capture: the lowest of the workspace's, the tenant's and `requested`. */
  private captureCeiling(tenantId: string, requested?: CaptureLevel): CaptureLevel {
    return narrowestCapture(this.observe.capture, this.observe.tenantCapture[tenantId], requested);
  }

  /**
   * Spans not recorded: the span sink refused them (threw or rejected), `stop()` gave up waiting for
   * them, or they finished while `spanMaxInFlight` writes were pending. The work they measured was
   * unaffected.
   */
  get droppedSpans(): number {
    return this.tracer.droppedSpans;
  }

  /** Returns the current deterministic circuit-breaker snapshot for `kitId`. */
  getKitCircuitSnapshot(kitId: string): KitCircuitSnapshot {
    return this.resilience.snapshot(kitId);
  }

  /**
   * Plans or applies sequential kit schema migrations for `tenantId` across all versioned kits, as
   * boot does for its `migrationTenants`. A host that serves tenants it learns of after boot (an OIDC
   * tenant on its first request) calls it before the tenant's first work: an unstamped tenant counts
   * as version 1, so data a kit already wrote for it at a newer version would be migrated again.
   * Runs for one tenant wait for each other, so callers that onboard the same tenant at once run its
   * migrations once (the others find nothing to apply) instead of taking each other's fence. Only
   * on a booted kernel; `stop()` waits for runs in flight before it closes the store.
   */
  async migrateTenant(
    tenantId: string,
    options?: { readonly dryRun?: boolean }
  ): Promise<readonly KitMigrationPlanReport[]> {
    if (this.stopping || this.stopped) {
      throw Object.assign(new Error('This kernel is stopping or stopped; it migrates no more tenants.'), {
        code: 'KERNEL_STOPPED',
      });
    }
    if (!this.booted) {
      throw Object.assign(new Error('Boot the kernel before migrating a tenant: boot registers the collections migrations use.'), {
        code: 'KERNEL_NOT_BOOTED',
      });
    }
    if (typeof tenantId !== 'string' || tenantId.trim().length === 0) {
      throw new StoreError('TENANT_REQUIRED', 'A non-empty tenantId is required to migrate a tenant.');
    }
    const previous = this.tenantMigrations.get(tenantId) ?? Promise.resolve();
    const run = previous.then(() => this.applyKitMigrations(tenantId, options));
    const settled = run.then(
      () => undefined,
      () => undefined
    );
    this.tenantMigrations.set(tenantId, settled);
    void settled.then(() => {
      if (this.tenantMigrations.get(tenantId) === settled) this.tenantMigrations.delete(tenantId);
    });
    return run;
  }

  /** Runs (or with `dryRun`, plans) every versioned kit's migrations for `tenantId`, providers first. */
  private async applyKitMigrations(
    tenantId: string,
    options?: { readonly dryRun?: boolean }
  ): Promise<readonly KitMigrationPlanReport[]> {
    const reports: KitMigrationPlanReport[] = [];
    for (const def of orderKitsByRequiredPorts(this.options.kits)) {
      if (def.manifest.dataSchemaVersion === undefined) continue;
      const report = await runKitMigrationsForTenant({
        store: this.store,
        tenantId,
        manifest: def.manifest,
        migrations: def.migrations ?? [],
        makeContext: (tid) => this.createContext({ tenantId: tid, actorId: 'kernel:migrator' }),
        dryRun: options?.dryRun === true,
      });
      if (report) reports.push(report);
    }
    return reports;
  }

  /**
   * Starts the workspace: kits are created and started, then automatic delivery. All or nothing: when a
   * step fails, the kits whose start ran (the failing one included) are stopped, newest first, and the
   * error is thrown. The drivers stay open either way; on failure the host that opened them closes them.
   */
  async boot(): Promise<this> {
    if (this.booted) return this;
    if (this.stopped) {
      throw Object.assign(
        new Error('This kernel was stopped and cannot boot again: its drivers are closed. Boot a new kernel.'),
        { code: 'KERNEL_STOPPED' }
      );
    }
    if (this.bootFailed) {
      throw Object.assign(
        new Error('This kernel failed to boot and was rolled back; its kits stay registered. Boot a new kernel.'),
        { code: 'KERNEL_BOOT_FAILED' }
      );
    }
    this.stopping = false;
    const started: KitInstance[] = [];
    try {
      await this.bootSteps(started);
    } catch (err) {
      this.bootFailed = true;
      const rollbackErrors = await this.stopRunningParts(started);
      // stop() must not stop these kits a second time; the drivers are still the host's to close.
      this.kitInstances.clear();
      if (rollbackErrors.length > 0 && err instanceof Error && Object.isExtensible(err)) {
        Object.defineProperty(err, 'rollbackErrors', { value: rollbackErrors, enumerable: false });
      }
      throw err;
    }
    this.booted = true;
    return this;
  }

  private async bootSteps(started: KitInstance[]): Promise<void> {
    // 1. Register declared collections on store (plus internal schema ledger when versioned kits exist)
    const colSpecs = [...this.plan.collections.values()].map((entry) => entry.spec);
    const hasVersionedKits = this.options.kits.some((k) => k.manifest.dataSchemaVersion !== undefined);
    if (hasVersionedKits) {
      colSpecs.push(KIT_SCHEMA_VERSIONS_SPEC);
    }
    if (colSpecs.length > 0) {
      this.store.registerCollections(colSpecs);
    }

    // 2. Expose bound driver ports
    for (const [, entry] of this.options.drivers) {
      this.ports.set(entry.manifest.port, entry.instance);
      this.driverPorts.add(entry.manifest.port);
    }

    // 3. Instantiate kits with least-privilege RuntimeHandles, providers before consumers
    for (const def of orderKitsByRequiredPorts(this.options.kits)) {
      const grantedSystemStore = this.plan.systemStoreGrants.has(def.manifest.id);
      const allowedRuns = new Set(def.manifest.runs);
      const assertCanRun = (point: string): void => {
        if (!allowedRuns.has(point)) {
          throw new Error(
            `Kit "${def.manifest.id}" attempted to run extension point "${point}" without declaring it in its "runs".`
          );
        }
      };

      const declaredPorts = new Set([
        ...def.manifest.requires,
        ...def.manifest.optional,
        ...def.manifest.provides,
      ]);
      const assertPortAccess = (port: string): void => {
        if (KERNEL_SLOT_PORTS.has(port)) {
          throw new Error(
            `Kit "${def.manifest.id}" asked for kernel slot "${port}". Kits use handles.storeFor(ctx) and declarative events instead.`
          );
        }
        if (!declaredPorts.has(port)) {
          throw new Error(
            `Kit "${def.manifest.id}" asked for port "${port}" without declaring it in its "requires" or "optional".`
          );
        }
      };

      const dataScope = createKitDataScope(def.manifest);
      const kitId = def.manifest.id;

      const handles: RuntimeHandles = {
        // Events committed through this view carry the context's run, task, span and mode, and the
        // actor, cause and depth the kernel issued the context with.
        storeFor: (ctx) => {
          const checked = this.checkedContext(ctx, kitId);
          return createTenantStoreView(this.store, checked.tenantId, dataScope, this.eventRunContextFor(checked));
        },
        systemStore: grantedSystemStore ? createSystemStoreView(this.store, dataScope) : undefined,
        // Only for a kit the workspace granted it: the host's own power to issue contexts.
        ...(this.plan.contextIssuerGrants?.has(def.manifest.id)
          ? { issueContext: (input: IssueContextInput) => this.createContext(input) }
          : {}),
        clock: this.options.clock,
        deployment: this.deployment,
        ids: this.options.ids,
        // Driver ports reach kits as method-only facades: a driver's fields (its raw store, its
        // options) are the host's, and a kit holding one could write any tenant's data unchecked.
        getPort: <T = unknown>(port: string): T | undefined => {
          assertPortAccess(port);
          return this.kitPort<T>(port, kitId);
        },
        requirePort: <T = unknown>(port: string): T => {
          assertPortAccess(port);
          this.requirePort(port);
          return this.kitPort<T>(port, kitId) as T;
        },
        // Every runner checks the context: guards read and commit for `ctx.tenantId`, so a forged
        // context would let a kit run them against another tenant's data.
        runGuards: async <TInput>(point: string, ctx: RuntimeContext, input: TInput, options?: RunGuardsOptions) => {
          assertCanRun(point);
          return this.executor.runGuards(point, this.checkedContext(ctx, kitId), input, options);
        },
        runIntercepts: async <TInput, TOutput>(
          point: string,
          ctx: RuntimeContext,
          input: TInput,
          target: InterceptNext<TInput, TOutput>
        ) => {
          assertCanRun(point);
          return this.executor.runIntercepts(point, this.checkedContext(ctx, kitId), input, target);
        },
        runContextPipeline: async <TInput>(
          point: string,
          ctx: RuntimeContext,
          input: TInput,
          initialItems?: readonly ContextItem[]
        ) => {
          assertCanRun(point);
          return this.executor.runContextPipeline(point, this.checkedContext(ctx, kitId), input, initialItems);
        },
        runContextFilters: async <TInput>(
          point: string,
          ctx: RuntimeContext,
          input: TInput,
          items: readonly ContextItem[]
        ) => {
          assertCanRun(point);
          return this.executor.runContextFilters(point, this.checkedContext(ctx, kitId), input, items);
        },
        withSpan: async (ctx, name, fn, attributes) =>
          this.tracer.run(this.checkedContext(ctx, kitId), name, kitId, attributes, fn),
      };

      // Validated config with manifest schema defaults already applied (Rule 11)
      const resolvedConfig = this.plan.resolvedKitConfigs.get(def.manifest.id) ?? {};
      const instance = await def.create(handles, resolvedConfig);
      this.kitInstances.set(def.manifest.id, instance);

      // Synthesize legacy port facades from declared `contractAdapters` before checking `provides`
      const resolvedPorts: Record<string, unknown> = { ...(instance.ports ?? {}) };
      for (const adapter of def.contractAdapters ?? []) {
        if (!(adapter.legacyPort in resolvedPorts) && adapter.targetPort in resolvedPorts) {
          resolvedPorts[adapter.legacyPort] = adapter.adapt(resolvedPorts[adapter.targetPort]);
        }
      }

      // Register provided ports and reject undeclared returned ports (Rule 2)
      const declaredProvides = new Set(def.manifest.provides);
      for (const port of def.manifest.provides) {
        if (!(port in resolvedPorts)) {
          throw new Error(
            `Kit "${def.manifest.id}" declared provides "${port}" but did not return it in instance.ports.`
          );
        }
        this.ports.set(port, resolvedPorts[port]);
      }
      for (const returnedPort of Object.keys(resolvedPorts)) {
        if (!declaredProvides.has(returnedPort)) {
          throw new Error(
            `Kit "${def.manifest.id}" returned undeclared port "${returnedPort}" not listed in manifest.provides.`
          );
        }
      }

      // Register extension stages (also rejects undeclared stages)
      this.executor.registerKit(def.manifest, instance);

      // Validate and register event subscriptions on bus (Rule 2)
      const declaredListens = new Set(def.manifest.events.listens);
      const listeners = instance.events ?? {};
      for (const evType of Object.keys(listeners)) {
        if (!declaredListens.has(evType)) {
          throw new Error(
            `Kit "${def.manifest.id}" returned handler for undeclared event "${evType}" not listed in manifest.events.listens.`
          );
        }
      }
      if (def.manifest.events.listens.length > 0) {
        const delivery = def.manifest.events.delivery;
        this.bus.subscribe({
          consumerId: `kit:${def.manifest.id}`,
          eventTypes: def.manifest.events.listens,
          ...(delivery?.startAt !== undefined ? { startAt: delivery.startAt } : {}),
          ...(delivery?.onFailure !== undefined ? { onFailure: delivery.onFailure } : {}),
          ...(delivery?.maxAttempts !== undefined ? { maxAttempts: delivery.maxAttempts } : {}),
          handler: async (ev) => {
            // §7 #10: bus drivers deliver the stored event only; the kernel alone issues the
            // handler's context, bound to the event's tenant and actor and continuing the event's
            // run, task, span, mode, session and capture. What it commits names this event as its
            // cause and sits one hop deeper.
            const ctx = this.issueContext({
              tenantId: ev.tenantId,
              traceId: ev.traceId,
              runId: ev.runId,
              taskId: ev.taskId,
              spanId: ev.spanId,
              actorId: ev.actorId,
              causationId: ev.id,
              eventDepth: (ev.depth ?? 0) + 1,
              mode: ev.mode ?? 'live',
              sessionId: ev.sessionId,
              capture: ev.capture,
              level: this.level,
              nowMs: this.contextNowMs,
              nowIso: this.contextNowIso,
              nextId: this.contextNextId,
              sleep: this.contextSleep,
            });
            const specific = Object.hasOwn(listeners, ev.type) ? listeners[ev.type] : undefined;
            const wildcard = Object.hasOwn(listeners, '*') ? listeners['*'] : undefined;
            // One span per delivery, under the span that committed the event (detail `stages` only).
                await runInDelivery((ev.depth ?? 0) + 1, () => this.tracer.run(
              ctx,
              `event ${ev.type}`,
              kitId,
              { kind: 'delivery', eventId: ev.id, seq: ev.seq },
              async (span) => {
                if (delivery?.onFailure === 'dead-letter') {
                  if (!this.resilience.canExecuteBypassable(kitId)) {
                    throw Object.assign(new Error(`Circuit open for dead-letter listener "${kitId}".`), {
                      code: CODE_KIT_CIRCUIT_OPEN,
                    });
                  }
                  try {
                    await this.resilience.runWithTimeout(kitId, `${kitId}:event:${ev.type}`, async () => {
                      if (specific) await specific(ev, span.ctx);
                      if (wildcard) await wildcard(ev, span.ctx);
                    });
                    this.resilience.recordSuccess(kitId);
                    return;
                  } catch (err) {
                    this.resilience.recordFailure(kitId);
                    throw err;
                  }
                }
                if (specific) await specific(ev, span.ctx);
                if (wildcard) await wildcard(ev, span.ctx);
              },
              { stage: true }
            ));
          },
        });
      }
    }

    // 4. Register the subscriptions with the store (fixing `latest` start positions) before any kit
    //    can commit, then let commits wake the bus
    await this.bus.start?.();
    this.deliveryStarted = true;

    // 4b. Run fenced kit data schema migrations BEFORE any kit start() executes
    if (hasVersionedKits) {
      const migrationTenants = this.options.migrationTenants ?? ['default'];
      for (const tid of migrationTenants) {
        await this.applyKitMigrations(tid);
      }
    }

    // 5. Start kits. A kit counts as started before its start() returns: one that fails part-way is
    //    stopped too, so what it set up before failing does not outlive the boot.
    for (const instance of this.kitInstances.values()) {
      started.push(instance);
      await instance.start?.();
    }

    // 6. Start multi-process bus watcher (e.g. Postgres LISTEN/NOTIFY + leased fallback sweep) when
    //    automatic delivery is enabled, so events committed in peer processes or left behind before
    //    boot are delivered automatically without manual drain calls.
    if (this.options.eventDelivery === 'auto' && typeof this.bus.watch === 'function') {
      this.stopBusWatch = await this.bus.watch({
        onReport: (tenantId, report) => {
          if (this.stopping) return;
          // The dead-letter notice is a commit: counted with the deliveries settleEvents() waits for,
          // so a host reading the log after it sees the notice, and stop() never closes the store
          // under it.
          const notice = this.publishDeadLetterEvents(report);
          this.activeDeliveries.add(notice);
          void notice.then(() => this.activeDeliveries.delete(notice));
          const retryInMs = leftWorkBehind(report, false) ? this.scheduleRetry(tenantId) : this.clearRetry(tenantId);
          if (report.failed > 0 || report.roundLimitReached) {
            this.reportDeliveryIssue(retryInMs !== undefined ? { tenantId, report, retryInMs } : { tenantId, report });
          }
        },
        onTenantChanged: (tenantId) => {
          if (!this.stopping) this.tellEventWatchers(tenantId);
        },
        onError: (error, tenantId) => {
          if (this.stopping) return;
          const tid = tenantId ?? '*';
          const retryInMs = tenantId !== undefined ? this.scheduleRetry(tenantId) : undefined;
          this.reportDeliveryIssue(retryInMs !== undefined ? { tenantId: tid, error, retryInMs } : { tenantId: tid, error });
        },
      });
    }
  }

  /**
   * Stops what the kernel itself runs, for stop() and for a boot that failed: automatic delivery first
   * (the bus watch and pending retries; what they would retry stays in the log for the next start),
   * then, once deliveries and tenant migrations in flight have ended (they run kit handlers and kit
   * migration steps), `kits` newest first, then the span writes. One failing step must not leave the
   * rest running: every step runs, and the failures are returned.
   */
  private async stopRunningParts(kits: readonly KitInstance[]): Promise<unknown[]> {
    this.stopping = true;
    for (const timer of this.retryTimers.values()) clearTimeout(timer);
    this.retryTimers.clear();
    this.retryStreaks.clear();
    const errors: unknown[] = [];
    const attempt = async (step: () => unknown): Promise<void> => {
      try {
        await step();
      } catch (err) {
        errors.push(err);
      }
    };
    if (this.stopBusWatch) {
      const stopWatch = this.stopBusWatch;
      this.stopBusWatch = undefined;
      await attempt(() => stopWatch());
    }
    await attempt(() => this.settleEvents());
    // A tenant migration still running finishes before the kits stop and the store closes under it.
    await attempt(() => Promise.all([...this.tenantMigrations.values()]));
    for (const instance of [...kits].reverse()) {
      await attempt(() => instance.stop?.());
    }
    // Wait for any in-flight async SpanSink.recordSpan writes before flushing/closing telemetry.
    await attempt(() => this.tracer.flush(this.options.spanFlushTimeoutMs));
    this.deliveryStarted = false;
    return errors;
  }

  async stop(): Promise<void> {
    const errors = await this.stopRunningParts([...this.kitInstances.values()]);
    const attempt = async (step: () => unknown): Promise<void> => {
      try {
        await step();
      } catch (err) {
        errors.push(err);
      }
    };
    // Rule 9: Flush and close ALL bound drivers in reverse dependency order (the store closes last)
    for (const portName of this.driverStopOrder) {
      const inst = this.options.drivers.get(portName)?.instance as DriverInstance | undefined;
      await attempt(() => inst?.flush?.());
      await attempt(() => inst?.close?.());
    }
    this.booted = false;
    this.stopped = true;
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, `Kernel stop: ${errors.length} kits or drivers failed to stop.`);
  }

  /**
   * Asks every bound driver that can tell (`checkReady`) whether it can serve now, all at once, each
   * given `timeoutMs` (default 2 s) before it counts as not ready. For hosts' readiness probes: a
   * kernel not booted, or stopping, is not ready whatever its drivers say.
   */
  async checkReadiness(options: { readonly timeoutMs?: number } = {}): Promise<KernelReadiness> {
    const timeoutMs = Math.max(1, options.timeoutMs ?? DEFAULT_READINESS_TIMEOUT_MS);
    const checks = [...this.options.drivers].map(async ([port, entry]): Promise<DriverReadiness> => {
      const driverId = entry.manifest.id;
      const check = (entry.instance as DriverInstance | null | undefined)?.checkReady;
      if (typeof check !== 'function') return { port, driverId, ready: true };
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.resolve().then(() => check.call(entry.instance)),
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(Object.assign(new Error(`No answer within ${timeoutMs} ms.`), { code: 'READINESS_TIMEOUT' })),
              timeoutMs
            );
          }),
        ]);
        return { port, driverId, ready: true };
      } catch (err) {
        const code = (err as { code?: unknown } | null)?.code;
        return {
          port,
          driverId,
          ready: false,
          code: typeof code === 'string' && code.length > 0 ? code : 'NOT_READY',
          message: err instanceof Error ? err.message : String(err),
        };
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    });
    const drivers = (await Promise.all(checks)).sort((a, b) => byText(a.port, b.port));
    return { ready: this.booted && !this.stopping && drivers.every((d) => d.ready), drivers };
  }

  /**
   * Issues a context for one tenant. This is the trust root for tenant identity: kits can reach a
   * tenant's store only through a context issued here (or a copy of one that keeps its tenant).
   */
  createContext(input: CreateContextInput): RuntimeContext {
    if (!input.tenantId || input.tenantId.trim().length === 0) {
      throw new StoreError('TENANT_REQUIRED', 'A non-empty tenantId is required to create a context.');
    }
    if (input.eventDepth !== undefined && (!Number.isInteger(input.eventDepth) || input.eventDepth < 0)) {
      throw new Error(`createContext eventDepth must be a non-negative integer, got ${input.eventDepth}.`);
    }
    if (input.sessionId !== undefined && !isValidSessionId(input.sessionId)) {
      throw new Error(
        `createContext sessionId must match ${SESSION_ID_PATTERN} (1-128 letters, digits, ".", "_", ":" or "-"), got ${JSON.stringify(input.sessionId)}.`
      );
    }
    if (input.capture !== undefined && !isCaptureLevel(input.capture)) {
      throw new Error(`createContext capture must be one of ${CAPTURE_LEVELS.join(', ')}, got ${JSON.stringify(input.capture)}.`);
    }
    if (input.mode !== undefined && !isExecutionMode(input.mode)) {
      throw new Error(`createContext mode must be one of ${[...EXECUTION_MODES].join(', ')}, got ${JSON.stringify(input.mode)}.`);
    }
    const traceId = input.traceId ?? this.options.ids.next('tr');
    return this.issueContext({
      tenantId: input.tenantId,
      traceId,
      runId: input.runId,
      taskId: input.taskId,
      actorId: input.actorId,
      ...(input.causationId !== undefined ? { causationId: input.causationId } : {}),
      ...(input.eventDepth !== undefined ? { eventDepth: input.eventDepth } : {}),
      mode: input.mode ?? 'live',
      ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
      ...(input.capture !== undefined ? { capture: input.capture } : {}),
      level: this.level,
      nowMs: this.contextNowMs,
      nowIso: this.contextNowIso,
      nextId: this.contextNextId,
      sleep: this.contextSleep,
    });
  }

  /**
   * Binds `base` to its tenant and actor. Its capture becomes the lowest of what it asks for and the
   * workspace's and tenant's ceilings, and its session is kept only when `keepsSession` allows it.
   */
  private issueContext(base: RuntimeContext): RuntimeContext {
    const { sessionId, capture: requested, ...rest } = base;
    const capture = this.captureCeiling(base.tenantId, requested);
    const mode: ExecutionMode = base.mode ?? 'live';
    const binding: ContextBinding = Object.freeze({
      tenantId: base.tenantId,
      ...(base.actorId !== undefined ? { actorId: base.actorId } : {}),
      ...(base.causationId !== undefined ? { causationId: base.causationId } : {}),
      eventDepth: base.eventDepth ?? 0,
      capture,
      mode,
    });
    this.issuedBindings.add(binding);
    const ctx: BoundContext = {
      ...rest,
      mode,
      capture,
      ...(this.keepsSession(sessionId, capture) ? { sessionId } : {}),
      [CONTEXT_BINDING]: binding,
    };
    return ctx;
  }

  /**
   * A checked copy of a context a kit handed in, which is what the kernel passes on. The copy reads
   * every field once (a getter or proxy cannot show the checks one tenant and the work another), and
   * is refused unless this kernel issued its binding (`expected`, when given) and it keeps the
   * binding's tenant and actor (guards decide on `ctx.actorId`), and neither raises its capture above
   * the one it was issued with nor leaves the mode it was issued in (a copy may only narrow them).
   * What only the kernel may say is put back from its own plan, clock and record, whatever the copy
   * set: the level (policy rules match on `ctx.level`), the clock, ids and sleep (providers trust them
   * for expiry and record ids), and the cause and depth (the scheduler carries `ctx.eventDepth` into
   * the timers it fires). Run, task, trace, session and span stay the copy's: kits set those.
   */
  private checkedContext(ctx: RuntimeContext, kitId: string, expected?: ContextBinding): RuntimeContext {
    if (ctx === null || typeof ctx !== 'object') {
      throw new StoreError('CONTEXT_NOT_ISSUED', `Kit "${kitId}" passed no context.`, { kitId });
    }
    const rawSnapshot: BoundContext = { ...ctx };
    const binding = rawSnapshot[CONTEXT_BINDING];
    if (!binding || !this.issuedBindings.has(binding) || (expected !== undefined && binding !== expected)) {
      throw new StoreError(
        'CONTEXT_NOT_ISSUED',
        `Kit "${kitId}" used a context this kernel did not issue. Pass on the context you were handed (or a copy of it).`,
        { kitId }
      );
    }
    if (rawSnapshot.tenantId !== binding.tenantId) {
      throw new StoreError(
        'CONTEXT_TENANT_MISMATCH',
        `Kit "${kitId}" used a context for tenant "${rawSnapshot.tenantId}" that was issued for tenant "${binding.tenantId}".`,
        { kitId, tenantId: rawSnapshot.tenantId, issuedFor: binding.tenantId }
      );
    }
    if (rawSnapshot.actorId !== binding.actorId) {
      throw new StoreError(
        'CONTEXT_ACTOR_MISMATCH',
        `Kit "${kitId}" used a context for actor "${rawSnapshot.actorId ?? '(none)'}" that was issued for actor "${binding.actorId ?? '(none)'}".`,
        { kitId, actorId: rawSnapshot.actorId, issuedFor: binding.actorId }
      );
    }
    if (rawSnapshot.capture !== undefined && !isCaptureLevel(rawSnapshot.capture)) {
      throw new StoreError(
        'CONTEXT_CAPTURE_INVALID',
        `Kit "${kitId}" used a context whose capture ${JSON.stringify(rawSnapshot.capture)} is not one of ${CAPTURE_LEVELS.join(', ')}.`,
        { kitId, capture: rawSnapshot.capture }
      );
    }
    const effectiveCapture = captureOf(rawSnapshot);
    if (!captureAllows(binding.capture, effectiveCapture)) {
      throw new StoreError(
        'CONTEXT_CAPTURE_WIDENED',
        `Kit "${kitId}" used a context that captures "${effectiveCapture}", above the "${binding.capture}" it was issued with. A copy may lower its capture, never raise it.`,
        { kitId, capture: effectiveCapture, issuedWith: binding.capture }
      );
    }
    const mode = rawSnapshot.mode ?? 'live';
    if (!isExecutionMode(mode) || !modeAllows(binding.mode, mode)) {
      throw new StoreError(
        'CONTEXT_MODE_WIDENED',
        `Kit "${kitId}" used a context in mode "${mode}" that was issued in mode "${binding.mode}". A copy of live work may move to shadow or simulation, never back to live or to another mode.`,
        { kitId, mode, issuedWith: binding.mode }
      );
    }
    // Latch any capture or mode narrowing onto a new binding so downstream stages cannot widen it back.
    let activeBinding = binding;
    if (effectiveCapture !== binding.capture || mode !== binding.mode) {
      activeBinding = Object.freeze({
        ...binding,
        capture: effectiveCapture,
        mode,
      });
      this.issuedBindings.add(activeBinding);
    }
    const { sessionId, causationId: _causationId, eventDepth: _eventDepth, ...restSnapshot } = rawSnapshot;
    const snapshot: BoundContext = {
      ...restSnapshot,
      level: this.level,
      nowMs: this.contextNowMs,
      nowIso: this.contextNowIso,
      nextId: this.contextNextId,
      sleep: this.contextSleep,
      ...(activeBinding.causationId !== undefined ? { causationId: activeBinding.causationId } : {}),
      // review #6: never shallower than the delivery being handled, as the events it commits.
      eventDepth: Math.max(activeBinding.eventDepth, currentDeliveryDepth()),
      mode,
      capture: effectiveCapture,
      ...(this.keepsSession(sessionId, effectiveCapture) ? { sessionId } : {}),
      [CONTEXT_BINDING]: activeBinding,
    };
    return snapshot;
  }

  /** Waits `ms` on the kernel's clock: its own `sleep`, or a real timer. */
  private sleep(ms: number): Promise<void> {
    const wait = Number.isFinite(ms) && ms > 0 ? ms : 0;
    const clock = this.options.clock;
    if (clock.sleep) return clock.sleep(wait);
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, wait);
      (timer as { unref?: () => void }).unref?.();
    });
  }

  /**
   * A kernel-issued context handed to another kit's port, checked and with any narrowing of its mode
   * or capture latched onto its binding (review #4). An object without a binding that names a tenant
   * and a trace (the identity every `RuntimeContext` carries) is a context the kernel never issued,
   * and is refused here rather than handed to the provider. Anything else (a `@hostSetup` or
   * `@platformScope` method's first argument: a tool definition, a model request, run options that
   * may name a tenant but never a trace) passes through untouched.
   */
  private latchedContext(arg: unknown, port: string): unknown {
    if (arg === null || typeof arg !== 'object') return arg;
    if (!(CONTEXT_BINDING in arg)) {
      const claimed = arg as { readonly tenantId?: unknown; readonly traceId?: unknown };
      if (typeof claimed.tenantId === 'string' && typeof claimed.traceId === 'string') {
        throw new StoreError(
          'CONTEXT_NOT_ISSUED',
          `A caller of ${port} used a context this kernel did not issue. Pass on the context you were handed (or a copy of it).`,
          { port }
        );
      }
      return arg;
    }
    return this.checkedContext(arg as unknown as RuntimeContext, `caller of ${port}`);
  }

  /** What kits get for `port`: a kit's port as a frozen facade, a driver as a method-only facade. */
  private kitPort<T>(port: string, kitId: string): T | undefined {
    const value = this.ports.get(port);
    if (value === undefined) return undefined;
    if (!this.driverPorts.has(port)) {
      let facade = this.kitFacades.get(port);
      if (facade === undefined) {
        const contract = this.plan.portContracts.get(port);
        facade = kitPortFacade(
          port,
          value,
          (arg) => this.latchedContext(arg, port),
          new Set<PropertyKey>(contract?.hostMembers ?? []),
          contract?.readMembers !== undefined ? new Set<PropertyKey>(contract.readMembers) : undefined
        );
        this.kitFacades.set(port, facade);
      }
      return facade as T;
    }
    const contract = this.plan.portContracts.get(port);
    const binding = contract?.tenantBinding;
    // A tenant-bound port's facade differs by whether the kit may use its platform members, and names
    // the kit in the errors its context checks throw, so each kit gets its own.
    const platform = binding !== undefined && this.plan.contextIssuerGrants?.has(kitId) === true;
    const facadeKey = binding === undefined ? port : `${port}\u0000${kitId}`;
    let facade = this.driverFacades.get(facadeKey);
    if (!facade) {
      // review #2, phase 3: a driver reaches kits only tenant-bound and context-first.
      if (binding === undefined) {
        throw new StoreError(
          'PORT_TENANT_BINDING_UNDECLARED',
          `Driver port "${port}" declares no "tenantBinding" in its contract, so kits cannot be handed it: say for each member how it binds the caller's tenant (see docs/design/driver-tenant-facades.md).`,
          { port }
        );
      }
      const members = contract?.members;
      if (members === undefined) {
        throw new StoreError(
          'PORT_MEMBERS_UNDECLARED',
          `Driver port "${port}" declares no "members" in its contract, so kits cannot be handed it: list the methods and fields kits may use in the contract's "members".`,
          { port }
        );
      }
      facade = methodFacade(
        port,
        value,
        members,
        contract?.readMembers,
        binding === undefined
          ? undefined
          : (member, method) => {
              const b = Object.hasOwn(binding, member) ? binding[member] : undefined;
              if (b === undefined || (b === 'platform' && !platform)) return undefined;
              if (typeof b === 'object' && 'ctx' in b) {
                // The member takes the caller's context itself: checked in place, shape unchanged.
                return (...args: unknown[]) => {
                  args[b.ctx] = this.checkedContext(args[b.ctx] as RuntimeContext, kitId);
                  return method(...args);
                };
              }
              // review #2: context-first; the context is checked like storeFor's, then its tenant bound.
              return (ctx: unknown, ...args: unknown[]) => {
                const checked = this.checkedContext(ctx as RuntimeContext, kitId);
                bindTenant(port, member, b, args, checked.tenantId);
                return method(...args);
              };
            }
      );
      this.driverFacades.set(facadeKey, facade);
    }
    return facade as T;
  }

  getPort<T = unknown>(port: string): T | undefined {
    return this.ports.get(port) as T | undefined;
  }

  requirePort<T = unknown>(port: string): T {
    if (!this.ports.has(port)) {
      throw new Error(`Required port "${port}" is not available in this kernel.`);
    }
    return this.ports.get(port) as T;
  }

  authorizeAction(ctx: RuntimeContext, proposal: ActionProposal): Promise<GuardTallyResult> {
    return this.executor.runGuards('action.authorize', ctx, proposal);
  }

  runGuards<TInput>(
    point: string,
    ctx: RuntimeContext,
    input: TInput,
    options?: RunGuardsOptions
  ): Promise<GuardTallyResult> {
    return this.executor.runGuards(point, ctx, input, options);
  }

  runIntercepts<TInput, TOutput>(
    point: string,
    ctx: RuntimeContext,
    input: TInput,
    target: InterceptNext<TInput, TOutput>
  ): Promise<TOutput> {
    return this.executor.runIntercepts(point, ctx, input, target);
  }

  runContextPipeline<TInput>(
    point: string,
    ctx: RuntimeContext,
    input: TInput,
    initialItems?: readonly ContextItem[]
  ): Promise<readonly ContextItem[]> {
    return this.executor.runContextPipeline(point, ctx, input, initialItems);
  }

  runContextFilters<TInput>(
    point: string,
    ctx: RuntimeContext,
    input: TInput,
    items: readonly ContextItem[]
  ): Promise<readonly ContextItem[]> {
    return this.executor.runContextFilters(point, ctx, input, items);
  }

  private async publishDeadLetterEvents(report: BusDeliveryReport): Promise<void> {
    if (!report.failures || report.failures.length === 0) return;
    const byTenant = new Map<string, BusDeliveryFailure[]>();
    for (const f of report.failures) {
      if (!f.deadLettered || f.eventType === EVENT_BUS_DEAD_LETTERED) continue;
      const list = byTenant.get(f.tenantId) ?? [];
      list.push(f);
      byTenant.set(f.tenantId, list);
    }
    for (const [tenantId, failures] of byTenant) {
      try {
        await this.store.commit({
          tenantId,
          events: failures.map((f) => ({
            type: EVENT_BUS_DEAD_LETTERED,
            source: KERNEL_EVENT_SOURCE,
            traceId: this.options.ids.next('tr'),
            payload: {
              consumerId: f.consumerId,
              eventSeq: f.eventSeq,
              eventType: f.eventType,
              attempts: f.attempts,
            } satisfies BusDeadLetteredPayload,
          })),
        });
      } catch {
        // Best-effort: never turn dead-letter reporting into an unhandled failure.
      }
    }
  }

  /** Delivers every pending event (of one tenant, or of all) until quiet, and reports what happened. */
  async drainEvents(tenantId?: string): Promise<BusDeliveryReport> {
    const report = await this.bus.drain(tenantId);
    await this.publishDeadLetterEvents(report);
    return report;
  }

  async replayEvents(tenantId: string, consumerId?: string): Promise<BusDeliveryReport> {
    const report = await this.bus.replayPending(tenantId, consumerId);
    await this.publishDeadLetterEvents(report);
    return report;
  }

  /**
   * With automatic delivery: resolves once no delivery is scheduled or running, so what listeners
   * build is up to date. Problems are reported to `onDeliveryIssue`; resolves at once in manual mode.
   * A retry still waiting on its timer is not waited for (a consumer held on an event that keeps
   * failing would never settle); it reports to `onDeliveryIssue` when it runs.
   */
  async settleEvents(): Promise<void> {
    while (this.activeDeliveries.size > 0) {
      await Promise.all([...this.activeDeliveries]);
    }
  }

  /**
   * Prunes old events of one tenant (`occurredAt < beforeIso`) while preserving monotonic sequence
   * numbers, every event ahead of any registered consumer cursor, and every event referenced by an
   * unresolved delivery failure (§7 #16). Host-only.
   */
  async pruneEvents(tenantId: string, options: PruneEventsOptions): Promise<PruneEventsResult> {
    if (!tenantId || tenantId.trim().length === 0) {
      throw new StoreError('TENANT_REQUIRED', 'A non-empty tenantId is required to prune events.');
    }
    if (!this.store.pruneEvents) {
      throw new Error('The bound store@1 driver does not support pruneEvents.');
    }
    return this.store.pruneEvents(tenantId, options);
  }

  /**
   * The tenants with events after `afterSeq`, and the log's head when read: from 0, every tenant with
   * an event still in the log. A host that works per tenant (a server sweeping its tenants' unknown
   * operations, whose every change is an event) finds them here after a restart, then scans from the
   * returned `headSeq` for new ones. Read-only, for hosts.
   */
  scanEventTenants(afterSeq = 0): Promise<EventTenantScan> {
    if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) {
      throw new Error(`scanEventTenants afterSeq must be a non-negative integer, got ${afterSeq}.`);
    }
    return this.store.scanEventTenants(afterSeq);
  }

  /**
   * Reads one tenant's event log in `seq` order, optionally narrowed to a run, task, trace, cause or
   * event types. Read-only, for hosts (timelines in a CLI or UI); kits learn of events by listening.
   */
  readEvents(tenantId: string, query: EventQuery = {}): Promise<readonly StoredEvent[]> {
    if (!tenantId || tenantId.trim().length === 0) {
      throw new StoreError('TENANT_REQUIRED', 'A non-empty tenantId is required to read events.');
    }
    return this.store.readEvents({ ...query, tenantId });
  }

  /** The tenant's failed deliveries: those still retried (holding a consumer) and those dead-lettered. */
  listDeliveryFailures(
    tenantId: string,
    filter: { consumerId?: string; status?: DeliveryFailureRecord['status'] } = {}
  ): Promise<readonly DeliveryFailureRecord[]> {
    if (!tenantId || tenantId.trim().length === 0) {
      throw new StoreError('TENANT_REQUIRED', 'A non-empty tenantId is required to list delivery failures.');
    }
    return this.store.listDeliveryFailures({ ...filter, tenantId });
  }

  /**
   * Delivers the tenant's dead-lettered events to their consumers again (after the cause was fixed):
   * every one, one consumer's, or those at `seqs`. What succeeds leaves the dead-letter list; what
   * fails again stays on it with one more attempt counted.
   */
  async redeliverDeadLetters(
    tenantId: string,
    filter: { consumerId?: string; seqs?: readonly number[] } = {}
  ): Promise<BusDeliveryReport> {
    if (!tenantId || tenantId.trim().length === 0) {
      throw new StoreError('TENANT_REQUIRED', 'A non-empty tenantId is required to redeliver dead letters.');
    }
    const deadLetters = await this.store.listDeliveryFailures({
      tenantId,
      status: 'dead_lettered',
      ...(filter.consumerId !== undefined ? { consumerId: filter.consumerId } : {}),
    });
    const wanted = filter.seqs ? new Set(filter.seqs) : undefined;
    const byConsumer = new Map<string, number[]>();
    for (const f of deadLetters) {
      if (wanted && !wanted.has(f.seq)) continue;
      byConsumer.set(f.consumerId, [...(byConsumer.get(f.consumerId) ?? []), f.seq]);
    }
    let delivered = 0;
    const failures: BusDeliveryFailure[] = [];
    for (const [consumerId, seqs] of byConsumer) {
      const report = await this.bus.redeliver(tenantId, consumerId, seqs);
      delivered += report.delivered;
      failures.push(...(report.failures ?? []));
    }
    return { delivered, failed: failures.length, failures };
  }
}

/**
 * Boots an isolated Kernel instance for a single authority unit.
 */
export async function bootKernel(options: KernelBootOptions): Promise<Kernel> {
  const kernel = new Kernel(options);
  return kernel.boot();
}
