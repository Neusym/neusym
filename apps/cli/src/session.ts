import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import {
  SUPPLY_CHAIN_PORT,
  supplyChainInstallCheck,
  type SupplyChainPort,
} from '@neusym/contract-supply-chain';
import { selectSpans, type SpanQuery, type TelemetryDriver } from '@neusym/contract-telemetry';
import { TOOLS_PORT, type ToolDefinition, type ToolsPort } from '@neusym/contract-tools';
import { WORKERS_PORT, type WorkersPort } from '@neusym/contract-workers';
import { PLATFORM_LEVEL_POLICY, PLATFORM_LEVEL_RULES } from '@neusym/contract-levels';
import type { DeliveryIssue, Kernel } from '@neusym/kernel';
import {
  openWorkspaceSession,
  type ResolvedDomainSeeds,
  type SecretRefreshSettings,
  type VerifyPackageFn,
} from '@neusym/loader';
import { applyDomainSeeds, createTrustedProducerTokens, hasDomainSeeds, type TaskProducer } from '@neusym/operator';
import {
  type BusDeliveryFailure,
  type BusDeliveryReport,
  type CaptureLevel,
  type Clock,
  type IdGenerator,
  type RuntimeContext,
  type SpanRecord,
  type SpanSink,
  type WorkspaceLevel,
} from '@neusym/sdk';

/** Wall-clock time for a real process (the deterministic layers never read it themselves). */
/**
 * Rounds of "deliver, run the kit jobs deferred" one `flushEvents` makes at most: a job's commits are
 * events, whose handlers may defer more jobs.
 */
const MAX_FLUSH_JOB_ROUNDS = 10;

export const systemClock: Clock = {
  nowMs: () => Date.now(),
  nowIso: () => new Date().toISOString(),
};

/** Time-ordered, process-unique ids: a run started later sorts later. */
export function createProcessIds(): IdGenerator {
  let counter = 0;
  const nonce = crypto.randomUUID().replace(/-/g, '').slice(0, 8);
  return {
    next(prefix = 'id') {
      counter++;
      return `${prefix}_${Date.now().toString(36)}${nonce}${counter.toString(36).padStart(3, '0')}`;
    },
  };
}

export interface OpenWorkspaceOptions {
  /** Extra directory to resolve packages from (the repository root when run from a checkout). */
  fallbackRoot?: string;
  tenantId?: string;
  /** Non-serializable driver injections, merged per driver port (for example a scripted model's `turns`). */
  runtimeOverrides?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  /** Where notice lines go (the CLI notifier's only output): the `neusym` bin passes stderr. See `openWorkspaceSession`. */
  onNoticeLine?: (line: string) => void;
  /** Where `env:*` and the env vault read secrets (default `process.env`). */
  env?: Readonly<Record<string, string | undefined>>;
  clock?: Clock;
  ids?: IdGenerator;
  /**
   * What the work of this invocation may capture (`--capture`). It can only lower what the
   * workspace's `observe` settings allow, never raise it.
   */
  capture?: CaptureLevel;
  /** Optional pre-import supply-chain verifier for kits, drivers, contracts, and pack connectors. */
  verifyPackage?: VerifyPackageFn;
  /** Path to a `PackageDigestLock` JSON file (also read from `NEUSYM_PACKAGE_LOCK`). */
  packageLockPath?: string;
  /** Optional trusted Ed25519 public keys keyed by `keyId` (also read from `NEUSYM_TRUSTED_PUBKEYS`). */
  trustedPublicKeys?: Readonly<Record<string, string>>;
  /** Tenant context used when automatically verifying pack connectors via loaded `supply-chain@1` (default `'default'`). */
  supplyChainTenantId?: string;
  /** Host-asserted package registry forwarded to `supply-chain@1.checkInstall` (also `NEUSYM_SUPPLY_CHAIN_REGISTRY`). */
  supplyChainRegistry?: string;
  /** How the drivers' `vault:` secrets are kept alive after boot (`@neusym/loader`'s `secretRefresh`). */
  secretRefresh?: SecretRefreshSettings;
  /**
   * When true, no tenant's kit data migrations run as the kernel boots: `neusym migrate` plans or
   * applies them itself, and `neusym db migrate` leaves them to it.
   */
  skipBootMigrations?: boolean;
  /**
   * When true, the workspace's domain seeds are not applied (`neusym migrate` and `neusym db migrate`,
   * which must not write a tenant's data; the next session applies them, after its tenant's data is
   * migrated; `neusym seeds`, which compares them with the store and applies only the entries named).
   */
  skipDomainSeeds?: boolean;
  /**
   * `manual` boots without automatic event delivery: nothing is delivered and no bus watcher starts
   * (`neusym db migrate`, which prepares the database and touches no events). Default `auto`.
   */
  eventDelivery?: 'auto' | 'manual';
}

export interface WorkspaceSession {
  readonly kernel: Kernel;
  readonly level: WorkspaceLevel;
  readonly tenantId: string;
  /** The workspace's merged per-kit configuration (including resolved pack/workspace domain assets), keyed by kit id. */
  readonly kitConfigs: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  /** Declarative domain bootstrap seeds resolved from packs and workspace.domain. */
  readonly seeds: ResolvedDomainSeeds;
  /** What the domain files say that has no effect, such as an agent definition key no agent definition has. */
  readonly seedWarnings: readonly string[];
  /** Every span recorded while the session was open (also sent on to the bound telemetry driver). */
  readonly spans: readonly SpanRecord[];
  /**
   * A context for one operation, with its own trace id, in `sessionId`'s session when one is given
   * (and sessions are on), capturing at most the invocation's `capture`. It acts as `cli` unless
   * `actorId` names the person the operator decides for (`--as`).
   */
  newContext(options?: { sessionId?: string; actorId?: string }): RuntimeContext;
  /** A new session id, or none when the workspace turns sessions off. */
  newSessionId(): string | undefined;
  /**
   * Recorded spans of this tenant, also those of earlier invocations when the bound telemetry driver
   * can read (`read` capability); otherwise only the spans recorded while this session was open.
   */
  readSpans(query: Omit<SpanQuery, 'tenantId'>): Promise<readonly SpanRecord[]>;
  /**
   * The `cli` intake source the session's tasks come from (`admitOrCreateTask`): its token is made
   * from a CSPRNG and registered on `intake@1` in a tenant the first time a task is admitted there,
   * so a command that admits nothing writes no registration.
   */
  readonly taskProducer: TaskProducer;
  /** Drains and returns any dead-lettered failures collected by automatic background delivery. */
  takeDeliveryFailures?(): readonly BusDeliveryFailure[];
  /**
   * Events are delivered automatically after every commit. This waits for those deliveries, delivers
   * anything still pending for the tenant, and reports what failed since the last call: failures the
   * final delivery still hit, and events set aside (dead-lettered) along the way. With `workers@1`
   * loaded it also runs the tenant's pending kit jobs (`jobs@1`: work handlers deferred, such as
   * automatic consolidation and embedding), never tasks, and delivers what they commit; a job that
   * fails waits for its retry (`neusym work` runs it).
   */
  flushEvents(): Promise<BusDeliveryReport>;
  port<T>(name: string): T | undefined;
  /** Stops the drivers' secret refresher, then the kernel (its kits, then its drivers). Runs once. */
  close(): Promise<void>;
}

/**
 * Boots a workspace directory the way a host does (`openWorkspaceSession` from @neusym/loader, as
 * @neusym/server does): kits and drivers by package name (never by folder), connectors of its packs
 * registered as tools, and a span sink that keeps the session's spans for display while forwarding
 * them to the bound telemetry driver. `close()` stops the drivers' secret refresher, then the kernel.
 */
export async function openWorkspace(workspaceDir: string, options: OpenWorkspaceOptions = {}): Promise<WorkspaceSession> {
  const env = options.env ?? process.env;
  const clock = options.clock ?? systemClock;
  const ids = options.ids ?? createProcessIds();
  const tenantId = options.tenantId ?? 'default';

  const spans: SpanRecord[] = [];
  let telemetry: (Partial<SpanSink> & Partial<Pick<TelemetryDriver, 'readSpans'>>) | undefined;
  const spanSink: SpanSink = {
    recordSpan(span) {
      spans.push(span);
      return typeof telemetry?.recordSpan === 'function' ? telemetry.recordSpan(span) : undefined;
    },
  };

  // Listeners run as events are committed, not only when a command remembers to drain.
  const deliveryIssues: DeliveryIssue[] = [];
  // The loader opens the workspace (lock, kits, packs, drivers with the packs' ports, kernel,
  // connectors) and closes it again on any failure; the CLI chooses the kernel options and wires
  // what only a host knows: supply-chain@1 for the connectors, its producer token, tools and seeds.
  const loaded = await openWorkspaceSession<ToolDefinition>({
    workspaceDir,
    fallbackDirs: options.fallbackRoot ? [resolve(options.fallbackRoot)] : [],
    levelPolicy: PLATFORM_LEVEL_POLICY,
    levelRules: PLATFORM_LEVEL_RULES,
    clock,
    ids,
    env,
    ...(options.verifyPackage ? { verifyPackage: options.verifyPackage } : {}),
    ...(options.packageLockPath !== undefined ? { packageLockPath: options.packageLockPath } : {}),
    ...(options.trustedPublicKeys ? { trustedPublicKeys: options.trustedPublicKeys } : {}),
    ...(options.runtimeOverrides ? { runtimeOverrides: options.runtimeOverrides } : {}),
    ...(options.onNoticeLine ? { onNoticeLine: options.onNoticeLine } : {}),
    ...(options.secretRefresh ? { secretRefresh: options.secretRefresh } : {}),
    kernel: (drivers) => {
      telemetry = drivers.drivers.get('telemetry')?.instance as typeof telemetry;
      return {
        spanSink,
        eventDelivery: options.eventDelivery ?? 'auto',
        onDeliveryIssue: (issue) => deliveryIssues.push(issue),
        // An empty list, not a missing one: the kernel migrates `default` when given no list.
        migrationTenants: options.skipBootMigrations ? [] : [tenantId],
      };
    },
    connectorVerifier: (kernel) => {
      const supplyChain = kernel.getPort<SupplyChainPort>(SUPPLY_CHAIN_PORT);
      if (!supplyChain) return undefined;
      const vettingTenantId = options.supplyChainTenantId ?? env.NEUSYM_SUPPLY_CHAIN_TENANT_ID ?? 'default';
      return supplyChainInstallCheck(
        supplyChain,
        () => kernel.createContext({ tenantId: vettingTenantId, actorId: 'loader' }),
        options.supplyChainRegistry ?? env.NEUSYM_SUPPLY_CHAIN_REGISTRY
      );
    },
    async prepare(session) {
      const { kernel } = session;
      const tools = kernel.getPort<ToolsPort>(TOOLS_PORT);
      for (const tool of session.connectorItems) {
        tools?.registerTool(tool);
      }
      if (!options.skipDomainSeeds && hasDomainSeeds(session.seeds)) {
        const seedCtx = kernel.createContext({ tenantId, actorId: 'loader' });
        await applyDomainSeeds(kernel, seedCtx, session.seeds);
      }
    },
  });
  const kernel: Kernel = loaded.kernel;

  const takeDeliveryFailures = (): readonly BusDeliveryFailure[] => {
    const earlier = deliveryIssues.splice(0);
    const broken = earlier.find((issue) => issue.error !== undefined);
    if (broken) {
      throw new Error(
        `Event delivery failed: ${broken.error instanceof Error ? broken.error.message : String(broken.error)}`
      );
    }
    return earlier.flatMap((issue) => issue.report?.failures ?? []).filter((f) => f.deadLettered);
  };
  return {
    kernel,
    level: loaded.workspace.level,
    tenantId,
    kitConfigs: loaded.kitConfigs,
    seeds: loaded.seeds,
    seedWarnings: loaded.seedWarnings,
    spans,
    // The registration is kept in the tenant's store, so it waits for the first task admitted: a
    // session that skips its migrations (`neusym migrate`, `neusym db migrate`) never writes it.
    taskProducer: createTrustedProducerTokens({ newToken: () => randomBytes(24).toString('hex') }).producer('cli'),
    newContext: (opts = {}) =>
      kernel.createContext({
        tenantId,
        actorId: opts.actorId ?? 'cli',
        ...(opts.sessionId !== undefined ? { sessionId: opts.sessionId } : {}),
        ...(options.capture !== undefined ? { capture: options.capture } : {}),
      }),
    newSessionId: () => (kernel.observe.sessions ? ids.next('ses') : undefined),
    async readSpans(query) {
      const full: SpanQuery = { ...query, tenantId };
      if (typeof telemetry?.readSpans === 'function') return telemetry.readSpans(full);
      return selectSpans(spans, full);
    },
    takeDeliveryFailures,
    async flushEvents() {
      await kernel.settleEvents();
      // What handlers deferred runs before the command returns, as it did when they did the work
      // themselves; tasks still run only through `neusym run` and `neusym work`.
      const workers = kernel.getPort<WorkersPort>(WORKERS_PORT);
      for (let round = 0; workers && round < MAX_FLUSH_JOB_ROUNDS; round++) {
        await kernel.drainEvents(tenantId);
        if ((await workers.runPending({ only: 'jobs', refill: true, tenantId })).leased === 0) break;
        await kernel.settleEvents();
      }
      const final = await kernel.drainEvents(tenantId);
      // A failure an earlier delivery still retries shows up in the final one; a dead letter does not.
      const setAside = takeDeliveryFailures();
      const failures = [...setAside, ...(final.failures ?? [])];
      return { ...final, failed: failures.length, failures };
    },
    port: <T>(name: string) => kernel.getPort<T>(name),
    // The secret refresher first, then the kernel, which closes its kits and drivers.
    close: loaded.close,
  };
}
