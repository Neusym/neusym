import { PLATFORM_LEVEL_RULES } from '@neusym/contract-levels';
import {
  bootKernel,
  type BoundEngineEntry,
  type DeliveryIssue,
  type DeliveryRetryOptions,
  type EventDeliveryMode,
  type Kernel,
} from '@neusym/kernel';
import { instantiateEnginesFromProfile } from '@neusym/loader';
import {
  compareWorkspaceLevel,
  EMPTY_CONFIG_SCHEMA,
  type BusSlot,
  type CompositionRule,
  type ContractBundle,
  type ContributionSpec,
  type EngineDefinition,
  type ExtensionPointContract,
  type GuardHandler,
  type KitDefinition,
  type ObserveSettings,
  type ProfileBinding,
  type ProfileManifest,
  type SpanSink,
  type StoreSlot,
  type WorkspaceGrants,
  type WorkspaceLevel,
} from '@neusym/sdk';
import { FakeClock } from './clock.js';
import { FaultInjector } from './faults.js';
import { SeqIdGenerator } from './ids.js';

export interface BaseplateHarnessOptions {
  /** Workspace authority level (defaults to `'empty'` when no kits are passed, otherwise must be specified). */
  level?: WorkspaceLevel;
  profile?: ProfileManifest;
  kits?: readonly KitDefinition[];
  /** Pre-built bound engines (must include `store` and `bus`), OR pass `engineDefinitions`. */
  engines?: ReadonlyMap<string, BoundEngineEntry>;
  /** Engine definitions instantiated via the profile engine loader in dependency order. */
  engineDefinitions?: ReadonlyMap<string, EngineDefinition>;
  bindingOverrides?: Readonly<Record<string, Partial<ProfileBinding>>>;
  bootstrapSecrets?: Readonly<Record<string, string | undefined>>;
  runtimeOverrides?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  clock?: FakeClock;
  ids?: SeqIdGenerator;
  faults?: FaultInjector;
  contracts?: ContractBundle;
  /** Level socket rules; defaults to the platform policy (`PLATFORM_LEVEL_RULES`). */
  levelRules?: readonly CompositionRule[];
  extraRules?: readonly CompositionRule[];
  grants?: WorkspaceGrants;
  kitConfigs?: Readonly<Record<string, Record<string, unknown>>>;
  /** Where the kernel sends spans (defaults to the bound telemetry engine; `false` records none). */
  spanSink?: SpanSink | false;
  /** How long `stop()` waits for in-flight span writes (see the kernel option). */
  spanFlushTimeoutMs?: number;
  /** How committed events reach listeners (default `manual`: tests call `kernel.drainEvents`). */
  eventDelivery?: EventDeliveryMode;
  maxEventDepth?: number;
  onDeliveryIssue?: (issue: DeliveryIssue) => void;
  /** With automatic delivery: when a delivery that left a consumer held on a failed event is retried. */
  deliveryRetry?: DeliveryRetryOptions;
  /** Observation settings (capture ceilings, span detail, sessions), as in `workspace.json` `observe`. */
  observe?: ObserveSettings;
}

export interface BaseplateHarness {
  readonly kernel: Kernel;
  readonly clock: FakeClock;
  readonly ids: SeqIdGenerator;
  readonly faults: FaultInjector;
  readonly store: StoreSlot;
  readonly bus: BusSlot;
  stop(): Promise<void>;
}

const DEFAULT_TEST_PROFILE: ProfileManifest = {
  id: 'test',
  version: '0.1.0',
  description: 'In-memory deterministic test profile',
  bindings: {},
};

export async function createBaseplateHarness(
  options: BaseplateHarnessOptions
): Promise<BaseplateHarness> {
  const clock = options.clock ?? new FakeClock();
  const ids = options.ids ?? new SeqIdGenerator();
  const faults = options.faults ?? new FaultInjector();
  const profile = options.profile ?? DEFAULT_TEST_PROFILE;
  const kits = options.kits ?? [];
  const level: WorkspaceLevel = options.level ?? (kits.length === 0 ? 'empty' : 'review');

  let engines = options.engines;
  let engineOrder: readonly string[] | undefined;
  let loadedToClose: { stop(): Promise<void> } | undefined;

  if (!engines) {
    if (!options.engineDefinitions) {
      throw new Error('createBaseplateHarness requires either `engines` or `engineDefinitions`.');
    }
    const loaded = await instantiateEnginesFromProfile({
      profile,
      definitions: options.engineDefinitions,
      bindingOverrides: options.bindingOverrides,
      clock,
      ids,
      bootstrapSecrets: options.bootstrapSecrets,
      runtimeOverrides: options.runtimeOverrides,
    });
    engines = loaded.engines;
    engineOrder = loaded.orderedPorts;
    loadedToClose = loaded;
  }

  const store = engines.get('store')?.instance as StoreSlot | undefined;
  const bus = engines.get('bus')?.instance as BusSlot | undefined;
  if (!store || !bus) {
    await loadedToClose?.stop().catch(() => undefined);
    throw new Error('createBaseplateHarness requires bound `store` and `bus` engines.');
  }

  let kernel: Kernel;
  try {
    kernel = await bootKernel({
      level,
      profile,
      kits,
      engines,
      engineOrder,
      clock,
      ids,
      contracts: options.contracts,
      levelRules: options.levelRules ?? PLATFORM_LEVEL_RULES,
      extraRules: options.extraRules,
      grants: options.grants,
      kitConfigs: options.kitConfigs,
      spanSink: options.spanSink,
      ...(options.spanFlushTimeoutMs !== undefined ? { spanFlushTimeoutMs: options.spanFlushTimeoutMs } : {}),
      ...(options.eventDelivery !== undefined ? { eventDelivery: options.eventDelivery } : {}),
      ...(options.maxEventDepth !== undefined ? { maxEventDepth: options.maxEventDepth } : {}),
      ...(options.onDeliveryIssue !== undefined ? { onDeliveryIssue: options.onDeliveryIssue } : {}),
      ...(options.deliveryRetry !== undefined ? { deliveryRetry: options.deliveryRetry } : {}),
      ...(options.observe !== undefined ? { observe: options.observe } : {}),
    });
  } catch (err) {
    await loadedToClose?.stop().catch(() => undefined);
    throw err;
  }

  return {
    kernel,
    clock,
    ids,
    faults,
    store,
    bus,
    stop: () => kernel.stop(),
  };
}

export interface IsolatedKitOptions {
  /** Engine definitions to build via the engine loader (must include `store` and `bus`). */
  engineDefinitions?: ReadonlyMap<string, EngineDefinition>;
  /** Or pre-built bound engines (must include `store` and `bus`). */
  engines?: ReadonlyMap<string, BoundEngineEntry>;
  profile?: ProfileManifest;
  bindingOverrides?: Readonly<Record<string, Partial<ProfileBinding>>>;
  bootstrapSecrets?: Readonly<Record<string, string | undefined>>;
  runtimeOverrides?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  /** Stub port implementations provided to the kit under test (e.g. `{ 'tasks@1': fakeTasks }`). */
  stubPorts?: Readonly<Record<string, unknown>>;
  /** Workspace level to boot at (defaults to `kit.manifest.needs.minLevel`). */
  level?: WorkspaceLevel;
  /** Config overrides for the kit under test (validated against its `configSchema`). */
  kitConfig?: Record<string, unknown>;
  grants?: WorkspaceGrants;
  clock?: FakeClock;
  ids?: SeqIdGenerator;
  extraContracts?: ContractBundle;
  /** Additional helper kits (e.g. a second test kit); defaults to none so the kit boots alone. */
  extraKits?: readonly KitDefinition[];
}

/**
 * Boots a single kit alone inside a real `Kernel` with ALL confinement, own-collection read/write,
 * configSchema, phase, and contract checks active, while supplying stub runners/ports and skipping
 * multi-kit workspace level socket requirements (Rule 12).
 */
export async function bootKitInIsolation(
  kit: KitDefinition,
  options: IsolatedKitOptions
): Promise<BaseplateHarness> {
  const level = options.level ?? kit.manifest.needs.minLevel;
  const stubPorts = options.stubPorts ?? {};
  const stubPortNames = Object.keys(stubPorts);

  // Supply a synthetic runner for any extension point the kit under test contributes to
  // (so Rule 7 dead-contribution checks stay active without pulling in other real kits)
  const extraRunners = new Set<string>();
  for (const k of [kit, ...(options.extraKits ?? [])]) {
    for (const r of k.manifest.runs) extraRunners.add(r);
  }
  const stubRuns = [
    ...new Set(
      kit.manifest.contributes
        .filter((c) => !c.optional && !extraRunners.has(c.point))
        .map((c) => c.point)
    ),
  ];

  // Point contracts come from the kits themselves (each kit carries the contracts it uses), exactly as
  // in a real workspace, plus any extra contracts the test supplies.
  const allPoints: ExtensionPointContract[] = [
    ...[kit, ...(options.extraKits ?? [])].flatMap((k) => k.contracts?.points ?? []),
    ...(options.extraContracts?.points ?? []),
  ];
  const pointByName = new Map(allPoints.map((p) => [p.point, p]));
  const claimedAuthorities = new Set<string>();
  for (const k of [kit, ...(options.extraKits ?? [])]) {
    for (const pt of k.manifest.authorityFor ?? []) claimedAuthorities.add(pt);
  }

  // Supply a synthetic runner (and stub allow-authority when the point contract requires one at
  // `level` and the kit under test does not claim it) so isolated tests work at any level.
  const stubContributes: ContributionSpec[] = [];
  const stubAuthorities: string[] = [];
  const stubGuards: Record<string, GuardHandler> = {};
  for (const pt of stubRuns) {
    const pc = pointByName.get(pt);
    if (!pc?.requiresAuthority || claimedAuthorities.has(pt)) continue;
    const needsAuth =
      pc.requiresAuthority === true || compareWorkspaceLevel(level, pc.requiresAuthority) >= 0;
    const guardPhases = pc.phases.guard;
    if (needsAuth && guardPhases?.length) {
      const phase = guardPhases.includes('authority') ? 'authority' : guardPhases[guardPhases.length - 1]!;
      const stage = `stub-authority-${pt}`;
      stubContributes.push({ point: pt, kind: 'guard', stage, phase });
      stubAuthorities.push(pt);
      stubGuards[stage] = () => ({ decision: 'allow' });
    }
  }

  const kits: KitDefinition[] = [kit, ...(options.extraKits ?? [])];

  if (stubPortNames.length > 0 || stubRuns.length > 0) {
    const stubKit: KitDefinition = {
      manifest: {
        id: '__test_stubs__',
        version: '0.1.0',
        needs: { minLevel: 'review' },
        provides: stubPortNames,
        requires: [],
        optional: [],
        owns: [],
        collections: [],
        runs: stubRuns,
        contributes: stubContributes,
        events: { publishes: [], listens: [] },
        ...(stubAuthorities.length > 0 ? { authorityFor: stubAuthorities } : {}),
        configSchema: EMPTY_CONFIG_SCHEMA,
      },
      create: () => ({
        ports: { ...stubPorts },
        ...(Object.keys(stubGuards).length > 0 ? { guards: stubGuards } : {}),
      }),
    };
    kits.push(stubKit);
  }

  return createBaseplateHarness({
    level,
    profile: options.profile,
    kits,
    engines: options.engines,
    engineDefinitions: options.engineDefinitions,
    bindingOverrides: options.bindingOverrides,
    bootstrapSecrets: options.bootstrapSecrets,
    runtimeOverrides: options.runtimeOverrides,
    clock: options.clock,
    ids: options.ids,
    grants: options.grants,
    kitConfigs: options.kitConfig ? { [kit.manifest.id]: options.kitConfig } : undefined,
    contracts: {
      ports: options.extraContracts?.ports,
      points: options.extraContracts?.points,
      events: options.extraContracts?.events,
    },
    levelRules: [],
  });
}
