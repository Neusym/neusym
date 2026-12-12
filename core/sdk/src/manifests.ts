import type { ObserveSettings } from './capture.js';
import type { ConfigSchema } from './schema.js';

export type AuthorityLevel = 'review' | 'draft' | 'execute' | 'commit';
export type WorkspaceLevel = 'empty' | AuthorityLevel;

export const AUTHORITY_LEVEL_ORDER: readonly WorkspaceLevel[] = [
  'empty',
  'review',
  'draft',
  'execute',
  'commit',
];

export function isWorkspaceLevel(value: unknown): value is WorkspaceLevel {
  return typeof value === 'string' && (AUTHORITY_LEVEL_ORDER as readonly string[]).includes(value);
}

export function compareWorkspaceLevel(a: WorkspaceLevel, b: WorkspaceLevel): number {
  return AUTHORITY_LEVEL_ORDER.indexOf(a) - AUTHORITY_LEVEL_ORDER.indexOf(b);
}

export type ExtensionPointKind = 'guard' | 'intercept' | 'collect' | 'filter';

export interface CollectionIndexSpec {
  name: string;
  fields: readonly string[];
}

export interface CollectionSpec {
  name: string;
  indexes: readonly CollectionIndexSpec[];
}

export interface ContributionSpec {
  point: string;
  kind: ExtensionPointKind;
  stage: string;
  /** Named phase defined by the extension point's contract. Multiple kits may share a phase. */
  phase: string;
  /**
   * When true, contributing to a point that no loaded kit runs is permitted (dormant).
   * Unknown points, kinds, or phases are always errors even when `optional: true`.
   */
  optional?: boolean;
}

export interface KitRequests {
  systemStore?: boolean;
  network?: boolean;
  /**
   * The power to issue contexts (`handles.issueContext`) for any tenant and actor, to run work that
   * no caller hands a context for, such as a queued task. Only the workspace can grant it.
   */
  contextIssuer?: boolean;
}

/** The section folders under `kits/`. Only for repo organization; nothing at runtime reads a section. */
export const KIT_SECTIONS = [
  'runtime',
  'tasks',
  'knowledge',
  'model',
  'reasoning',
  'safety',
  'tools',
  'collaboration',
  'assurance',
] as const;
export type KitSection = (typeof KIT_SECTIONS)[number];

export interface KitNeeds {
  /** Lowest workspace level this kit can be loaded into. */
  minLevel: AuthorityLevel;
  /** Required provider capabilities keyed by versioned port (e.g. `{ "store@1": ["durable", "fencing"] }`). */
  capabilities?: Readonly<Record<string, readonly string[]>>;
}

/**
 * How the bus delivers events to a kit's listeners (`kit.json` `events.delivery`). A projection
 * keeps the defaults; a kit that reacts to events (starting work, notifying) usually wants
 * `startAt: "latest"`, so installing it does not replay history, and `onFailure: "dead-letter"`.
 */
export interface KitEventDelivery {
  /** Where the kit's consumer starts the first time a store sees it (default `beginning`). */
  startAt?: 'beginning' | 'latest';
  /** What a handler failure does (default `block`). */
  onFailure?: 'block' | 'dead-letter';
  /** For `dead-letter`: failed attempts before an event is set aside. */
  maxAttempts?: number;
}

/**
 * A kit: one package with one `kit.json` and one default `KitDefinition` export.
 * The kernel confines a kit strictly to what this manifest declares (ports, own collections for
 * reads and writes, events, extension points, and config schema).
 */
export interface KitManifest {
  id: string;
  version: string;
  /** Optional persisted collection schema version (>= 1) managed by kernel migrations. */
  dataSchemaVersion?: number;
  /** Minimum workspace level and required port capabilities. */
  needs: KitNeeds;
  /** Set only on a kit that is planned but not built: added when its need shows up, or shelved. */
  status?: 'optional' | 'shelved';
  /** For a kit with `status`: the need that would bring it in. */
  when?: string;
  /** Versioned ports this kit provides (e.g. `["tasks@1"]`). */
  provides: readonly string[];
  /** Versioned ports (kit or driver) this kit requires (e.g. `["tasks@1", "queue@1"]`). */
  requires: readonly string[];
  /** Versioned ports (kit or driver) this kit uses if present. */
  optional: readonly string[];
  /** Capabilities advertised for ports provided by this kit (validated against port contracts). */
  capabilities?: readonly string[];
  requests?: KitRequests;
  owns: readonly string[];
  collections: readonly CollectionSpec[];
  runs: readonly string[];
  contributes: readonly ContributionSpec[];
  events: {
    publishes: readonly string[];
    listens: readonly string[];
    /** How the bus delivers to this kit's listeners (defaults: `beginning`, `block`). */
    delivery?: KitEventDelivery;
  };
  /** Extension points for which this kit claims explicit `allow` authority. Only one loaded kit may claim a point. */
  authorityFor?: readonly string[];
  /** JSON Schema for this kit's configuration. Defaults live only here; unknown keys stop boot. */
  configSchema: ConfigSchema;
}

/** What the workspace (the host) grants to kits that request it. A kit never grants to itself. */
export interface WorkspaceGrants {
  /** Ids of the kits allowed a cross-tenant view over their own collections. */
  systemStore?: readonly string[];
  /** Ids of the kits allowed to issue contexts (`handles.issueContext`): grant only to the worker that runs queued work. */
  contextIssuer?: readonly string[];
}

export type DriverProfileKind = 'test' | 'test-only' | 'local' | 'self-host' | 'by-need';

export interface DriverManifest {
  id: string;
  version: string;
  port: string;
  profile: DriverProfileKind;
  network: boolean;
  /** A preview: built and tested, but not ready for production work (its README says what is missing). */
  preview?: boolean;
  capabilities: readonly string[];
  /** Versioned driver ports this driver depends on (e.g. `["store@1"]`). */
  requires: readonly string[];
  /** Capabilities required on those driver ports (e.g. `{ "store@1": ["dialect:postgres"] }`). */
  requiresCapabilities?: Readonly<Record<string, readonly string[]>>;
  /** JSON Schema for this driver's binding config. Defaults live only here; unknown keys stop boot. */
  configSchema: ConfigSchema;
  description: string;
}

export interface ProfileBinding {
  /** Package name of the driver (e.g. `"@neusym/driver-store-memory"`). */
  driver: string;
  config: Record<string, unknown>;
  secrets: Record<string, string>;
}

export interface ProfileManifest {
  id: 'test' | 'local' | 'self-host';
  version: string;
  description: string;
  bindings: Record<string, ProfileBinding>;
}

export interface DomainSeedsManifest {
  readonly agentDefFiles?: readonly string[];
  readonly agentDefs?: readonly Readonly<Record<string, unknown>>[];
  readonly defectDefinitionFiles?: readonly string[];
  readonly defectDefinitions?: readonly Readonly<Record<string, unknown>>[];
  readonly policyRuleFiles?: readonly string[];
  readonly policyRules?: readonly Readonly<Record<string, unknown>>[];
  readonly versionedSkillFiles?: readonly string[];
  readonly versionedSkills?: readonly Readonly<Record<string, unknown>>[];
  readonly versionedRuleTableFiles?: readonly string[];
  readonly versionedRuleTables?: readonly Readonly<Record<string, unknown>>[];
  readonly versionedModelRouteFiles?: readonly string[];
  readonly versionedModelRoutes?: readonly Readonly<Record<string, unknown>>[];
  readonly versionedConstraintSetFiles?: readonly string[];
  readonly versionedConstraintSets?: readonly Readonly<Record<string, unknown>>[];
  readonly reversibilityPolicyFiles?: readonly string[];
  readonly reversibilityPolicies?: readonly Readonly<Record<string, unknown>>[];
  readonly budgetScopeFiles?: readonly string[];
  readonly budgetScopes?: readonly Readonly<Record<string, unknown>>[];
  readonly standingSealFiles?: readonly string[];
  readonly standingSeals?: readonly Readonly<Record<string, unknown>>[];
  readonly grantFiles?: readonly string[];
  readonly grants?: readonly Readonly<Record<string, unknown>>[];
  readonly actorScopeFiles?: readonly string[];
  readonly actorScopes?: readonly Readonly<Record<string, unknown>>[];
  /** Credential refs (`{ id, target, vaultKey, ttlSeconds?, dynamic? }`): which vault key a target leases, through `secrets@1`. */
  readonly credentialRefFiles?: readonly string[];
  readonly credentialRefs?: readonly Readonly<Record<string, unknown>>[];
  /** Trial suites and their created cases (`{ suite, cases: [{ name, input, check }] }`), applied through `evals@1`. */
  readonly trialSuiteFiles?: readonly string[];
  readonly trialSuites?: readonly Readonly<Record<string, unknown>>[];
}

export interface DomainConfigManifest {
  readonly ontologyFiles?: readonly string[];
  readonly ontology?: Readonly<Record<string, unknown>>;
  readonly ruleFiles?: readonly string[];
  readonly rules?: readonly Readonly<Record<string, unknown>>[];
  readonly skillFiles?: readonly string[];
  readonly skills?: readonly Readonly<Record<string, unknown>>[];
  readonly triggerFiles?: readonly string[];
  readonly triggers?: readonly Readonly<Record<string, unknown>>[];
  readonly eventRouteFiles?: readonly string[];
  readonly eventRoutes?: readonly Readonly<Record<string, unknown>>[];
  readonly seeds?: DomainSeedsManifest;
}

export interface KitResilienceBudget {
  readonly stageTimeoutMs?: number;
  readonly circuitFailureThreshold?: number;
  readonly circuitResetMs?: number;
}

export interface WorkspaceResilienceConfig {
  readonly kitBudgets?: Readonly<Record<string, KitResilienceBudget>>;
}

export type KitIsolationMode = 'inproc' | 'worker';

export interface WorkspaceConfig {
  /** Authority level of this workspace. The kernel checks the level's required sockets at boot. */
  level: WorkspaceLevel;
  /** Profile name (`test`, `local`, `self-host`), package specifier, or relative JSON/YAML file path. */
  profile: string;
  packs?: readonly string[];
  /** The kits this workspace loads, by package name (`@neusym/kit-intake`, `@neusym/kit-intake@0.1.0`). */
  kits: readonly string[];
  grants?: WorkspaceGrants;
  /** Per-kit config overrides keyed by kit id. Unknown kit ids or unknown keys stop boot. */
  kitConfigs?: Readonly<Record<string, Record<string, unknown>>>;
  /** Per-connector config overrides keyed by connector id. Unknown connector ids or unknown keys stop plan and boot. */
  connectorConfigs?: Readonly<Record<string, Record<string, unknown>>>;
  /** Declarative domain assets (YAML/JSON/Markdown ontology, rules, skills, triggers, and bootstrap seeds). */
  domain?: DomainConfigManifest;
  bindingOverrides?: Record<string, Partial<ProfileBinding>>;
  /** What the observing kits may keep (capture ceilings per workspace and tenant), span detail, and sessions. */
  observe?: ObserveSettings;
  /** Per-kit stage latency budgets and circuit-breaker policies. */
  resilience?: WorkspaceResilienceConfig;
  /** Per-kit isolation mode (`inproc` default or `worker` isolate sandbox). */
  isolation?: Readonly<Record<string, KitIsolationMode>>;
}

/**
 * A connector of a product pack: tools registered through `tools@1`. A connector is not a kit
 * and is never loaded by the kernel.
 */
export interface ConnectorManifest {
  id: string;
  version: string;
  requires: readonly string[];
  optional: readonly string[];
  /** True when the connector makes outbound network calls. */
  network: boolean;
  /** JSON Schema for this connector's configuration. Defaults live only here. */
  configSchema: ConfigSchema;
}

export interface PackManifest {
  id: string;
  version: string;
  minLevel?: AuthorityLevel;
  /** Versioned ports this pack requires from the workspace (never kit ids). */
  needsPorts: readonly string[];
  connectors: Record<string, string>;
  line: readonly string[];
  /** Declarative domain assets bundled by this pack (never naming kit ids). */
  domain?: DomainConfigManifest;
}
