import { EVENT_OPERATOR_ACTED, KERNEL_EVENT_SOURCE, StoreError } from '@neusym/sdk';
import type {
  ObserveSettings,
  DeploymentInfo,
  ActionProposal,
  BusDeliveryReport,
  BusSlot,
  Clock,
  CompositionPlan,
  CompositionRule,
  ContextItem,
  ContractBundle,
  DeliveryFailureRecord,
  EventTenantScan,
  DriverManifest,
  GuardTallyResult,
  IdGenerator,
  InterceptNext,
  KitDefinition,
  OperatorActedPayload,
  OperatorActSubject,
  PortContract,
  ProfileManifest,
  PruneEventsOptions,
  PruneEventsResult,
  ReadEventsOptions,
  RunGuardsOptions,
  RuntimeContext,
  SpanSink,
  StoredEvent,
  StoreSlot,
  WorkspaceGrants,
  WorkspaceLevel,
  WorkspaceResilienceConfig,
} from '@neusym/sdk';
import {
  bindingOf,
  ContextIssuer,
  resolveObserveSettings,
  type CreateContextInput,
} from './context-binding.js';
import { mergeContractBundles, type ContractSource, type MergedContracts } from './contracts.js';
import { orderDriversByDependencies } from './driver-order.js';
import {
  DEFAULT_MAX_EVENT_DEPTH,
  EventDelivery,
  type DeliveryIssue,
  type DeliveryRetryOptions,
  type EventDeliveryMode,
} from './delivery.js';
import { ExtensionExecutor } from './executor.js';
import { PortRegistry } from './facades.js';
import { byText, KernelLifecycle, type KernelReadiness } from './lifecycle.js';
import type { KitMigrationPlanReport } from './migrations.js';
import { planWorkspace } from './planner.js';
import { KitResilienceController, type KitCircuitSnapshot } from './resilience.js';
import { Tracer } from './tracer.js';

export type { CreateContextInput } from './context-binding.js';
export type { DriverReadiness, KernelReadiness } from './lifecycle.js';
export {
  DEFAULT_DELIVERY_RETRY,
  DEFAULT_MAX_EVENT_DEPTH,
  type DeliveryIssue,
  type DeliveryRetryOptions,
  type EventDeliveryMode,
} from './delivery.js';

/** The driver port whose driver receives spans when no `spanSink` is given. */
const TELEMETRY_DRIVER_SLOT = 'telemetry';
/** `<kind>:<id>`: the colon keeps a consumer that is not a kit apart from every kit id. */
const CONSUMER_ID_RE = /^[a-z]+:[A-Za-z0-9._-]{1,64}$/;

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

/** A read of one tenant's event log (`readEvents` options without the tenant). */
export type EventQuery = Omit<ReadEventsOptions, 'tenantId'>;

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
  private readonly executor: ExtensionExecutor;
  private readonly resilience: KitResilienceController;
  private readonly tracer: Tracer;
  /** The ports this kernel serves, and the facades kits get for them. */
  private readonly ports: PortRegistry;
  /** Issues contexts, checks the copies kits hand back, and says what their events carry. */
  private readonly contexts: ContextIssuer;
  /** Automatic delivery, dead letters, and the hosts watching the event log. */
  private readonly delivery: EventDelivery;
  /** Boot, stop, tenant migrations and readiness. */
  private readonly lifecycle: KernelLifecycle;
  /** The workspace's observation settings, defaults applied. */
  readonly observe: Readonly<Required<ObserveSettings>>;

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
    this.observe = resolveObserveSettings(options.observe);
    this.bus = busEntry.instance as BusSlot;
    // Every commit the kernel or a kit makes goes through delivery's view of the store: it refuses
    // events past the depth limit, and (with automatic delivery) wakes the bus for the committing tenant.
    // It reads whether the kernel is stopping from the lifecycle made last below, and only once boot began.
    this.delivery = new EventDelivery(options, storeEntry.instance as StoreSlot, this.bus, maxEventDepth, () =>
      this.lifecycle.isStopping()
    );
    this.store = this.delivery.store;

    const driverManifests = new Map<string, DriverManifest>();
    for (const [portName, entry] of options.drivers) {
      driverManifests.set(portName, entry.manifest);
    }

    const driverStopOrder = options.driverOrder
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
    this.contexts = new ContextIssuer(options, this.level, this.observe);
    this.ports = new PortRegistry(this.plan, this.contexts);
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
      (ctx) => this.contexts.eventRunContextFor(ctx),
      (original, passed, kitId) => {
        // A host-run chain may start from a context the kernel never issued (the host is trusted):
        // there is no binding to hold a stage to, so the stage's context passes on as before.
        const expected = bindingOf(original);
        return expected === undefined ? passed : this.contexts.checkedContext(passed, kitId, expected);
      },
      this.resilience
    );
    this.lifecycle = new KernelLifecycle(
      {
        options,
        plan: this.plan,
        level: this.level,
        deployment: this.deployment,
        store: this.store,
        bus: this.bus,
        ports: this.ports,
        contexts: this.contexts,
        executor: this.executor,
        resilience: this.resilience,
        tracer: this.tracer,
        delivery: this.delivery,
      },
      driverStopOrder
    );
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
  migrateTenant(
    tenantId: string,
    options?: { readonly dryRun?: boolean }
  ): Promise<readonly KitMigrationPlanReport[]> {
    return this.lifecycle.migrateTenant(tenantId, options);
  }

  /**
   * Starts the workspace: kits are created and started, then automatic delivery. All or nothing: when a
   * step fails, the kits whose start ran (the failing one included) are stopped, newest first, and the
   * error is thrown. The drivers stay open either way; on failure the host that opened them closes them.
   */
  async boot(): Promise<this> {
    await this.lifecycle.boot();
    return this;
  }

  stop(): Promise<void> {
    return this.lifecycle.stop();
  }

  /**
   * Asks every bound driver that can tell (`checkReady`) whether it can serve now, all at once, each
   * given `timeoutMs` (default 2 s) before it counts as not ready. For hosts' readiness probes: a
   * kernel not booted, or stopping, is not ready whatever its drivers say.
   */
  checkReadiness(options: { readonly timeoutMs?: number } = {}): Promise<KernelReadiness> {
    return this.lifecycle.checkReadiness(options);
  }

  /**
   * Issues a context for one tenant. This is the trust root for tenant identity: kits can reach a
   * tenant's store only through a context issued here (or a copy of one that keeps its tenant).
   */
  createContext(input: CreateContextInput): RuntimeContext {
    return this.contexts.createContext(input);
  }

  getPort<T = unknown>(port: string): T | undefined {
    return this.ports.get(port) as T | undefined;
  }

  requirePort<T = unknown>(port: string): T {
    return this.ports.require(port) as T;
  }

  /**
   * A read-only view of kit-provided `port` for code the host loads that is not a kit, such as a
   * pack's connector (`consumerId` `connector:<id>`): the facade a kit would get (each context must be
   * one this kernel issued, and keeps its tenant and actor; the provider reads `consumerId` as its
   * caller, `handles.callerKitId()`), with only the members the port's contract lists as
   * `readMembers`. `undefined` for a driver port, a port nothing provides, or a contract that lists
   * no read members, so no write is reachable through it.
   */
  readOnlyPortView<T = unknown>(port: string, consumerId: string): T | undefined {
    if (!CONSUMER_ID_RE.test(consumerId)) {
      throw new Error(`A port view's consumer is named "<kind>:<id>" (such as "connector:forge"), got "${consumerId}".`);
    }
    return this.ports.readOnlyView<T>(port, consumerId);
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

  /**
   * Puts an operator's act on the tenant's event log as `operator.acted` (source `kernel`, which no
   * kit may publish), stamped with `ctx`'s actor: a host records there a change a person made through
   * it outside any run, such as `neusym seeds apply`, so the act is on the log (and in the audit
   * ledger, which records every event) beside the changes the ports themselves record. Only a host
   * holds the kernel, so no run can write one. The payload is copied field by field: codes and ids,
   * and the operator's reason.
   */
  async recordOperatorAct(ctx: RuntimeContext, act: OperatorActedPayload): Promise<StoredEvent> {
    const text = (value: unknown, what: string): string => {
      if (typeof value !== 'string' || value.trim().length === 0) {
        throw new Error(`An operator act's ${what} must be a non-empty string.`);
      }
      return value.trim();
    };
    const subjects: readonly OperatorActSubject[] = act.subjects;
    if (!Array.isArray(subjects)) throw new Error("An operator act's subjects must be an array.");
    const payload: OperatorActedPayload = {
      action: text(act.action, 'action'),
      subjects: subjects.map((s: OperatorActSubject) => ({
        ref: text(s.ref, 'subject ref'),
        outcome: text(s.outcome, 'subject outcome'),
        ...(s.ids !== undefined ? { ids: s.ids.map((id: string) => text(id, 'subject id')) } : {}),
      })),
      ...(act.reason !== undefined ? { reason: text(act.reason, 'reason') } : {}),
    };
    const result = await this.store.commit({
      tenantId: ctx.tenantId,
      events: [
        {
          type: EVENT_OPERATOR_ACTED,
          source: KERNEL_EVENT_SOURCE,
          traceId: ctx.traceId,
          payload,
          ...this.contexts.eventRunContextFor(ctx),
        },
      ],
    });
    return result.events[0]!;
  }

  /**
   * Calls `listener` with a tenant whenever its event log may have grown: after each commit with
   * events in this process, and, with automatic delivery on a bus that watches other processes
   * (Postgres), when one of them committed. A hint for hosts that show the log live: read the log
   * to see what is new; a call may repeat or name a tenant with nothing new. Returns the function
   * that stops the calls. A listener that throws is ignored.
   */
  watchEvents(listener: (tenantId: string) => void): () => void {
    return this.delivery.watchEvents(listener);
  }

  /** Delivers every pending event (of one tenant, or of all) until quiet, and reports what happened. */
  drainEvents(tenantId?: string): Promise<BusDeliveryReport> {
    return this.delivery.drainEvents(tenantId);
  }

  replayEvents(tenantId: string, consumerId?: string): Promise<BusDeliveryReport> {
    return this.delivery.replayEvents(tenantId, consumerId);
  }

  /**
   * With automatic delivery: resolves once no delivery is scheduled or running, so what listeners
   * build is up to date. Problems are reported to `onDeliveryIssue`; resolves at once in manual mode.
   * A retry still waiting on its timer is not waited for (a consumer held on an event that keeps
   * failing would never settle); it reports to `onDeliveryIssue` when it runs.
   */
  settleEvents(): Promise<void> {
    return this.delivery.settleEvents();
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
  redeliverDeadLetters(
    tenantId: string,
    filter: { consumerId?: string; seqs?: readonly number[] } = {}
  ): Promise<BusDeliveryReport> {
    return this.delivery.redeliverDeadLetters(tenantId, filter);
  }
}

/**
 * Boots an isolated Kernel instance for a single authority unit.
 */
export async function bootKernel(options: KernelBootOptions): Promise<Kernel> {
  const kernel = new Kernel(options);
  return kernel.boot();
}
