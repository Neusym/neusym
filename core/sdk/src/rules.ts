import type { ActionEffectKind, RuntimeContext } from './context.js';
import type {
  AuthorityLevel,
  CollectionSpec,
  DriverManifest,
  ExtensionPointKind,
  KitManifest,
  ProfileManifest,
  WorkspaceLevel,
} from './manifests.js';
import { compareWorkspaceLevel } from './manifests.js';

export interface CompositionDiagnostic {
  rule: string;
  severity: 'error' | 'warning';
  message: string;
  subject?: string;
}

export interface PlannedDriver {
  port: string;
  manifest: DriverManifest;
}

/**
 * How one member of a driver port binds the calling kit's tenant (review #2). Kits call a bound
 * member context-first, `member(ctx, ...args)`; the kernel checks `ctx` and then binds its tenant:
 * - `{ arg }`: argument `arg` is a tenant id, and must be the context's;
 * - `{ arg, field }`: argument `arg` is an object (absent: `{}`) whose `field` must be the context's
 *   tenant, and is set to it when absent (so a filter never reaches across tenants);
 * - `{ arg, field, each: true }`: argument `arg` is an array, and every element's `field` is bound so;
 * - `{ ctx }`: the member already takes the caller's context, at argument `ctx` (a model call, say);
 *   its shape is unchanged, and the kernel checks that context like `storeFor`'s;
 * - `"none"`: the member takes no tenant, but is still called context-first;
 * - `"platform"`: the member crosses tenants by design (leasing queued work); only kits granted
 *   `contextIssuer`, which already act for every tenant, get it.
 */
export type TenantBinding =
  | 'none'
  | 'platform'
  | { readonly arg: number; readonly field?: string; readonly each?: boolean }
  | { readonly ctx: number };

export interface PortContract {
  readonly port: string;
  readonly kind: 'driver' | 'kit';
  /**
   * Who may use the port. `kits` (the default): any kit may list it in `requires` or `optional`.
   * `host`: only the host reaches it (`kernel.getPort`); composition refuses a kit that lists it.
   */
  readonly audience?: 'kits' | 'host';
  readonly capabilities?: readonly string[];
  /**
   * Public method and readonly property names exposed to kits on a driver port facade.
   * Keeps driver internals (private helpers, injected callbacks, lifecycle methods) unreachable.
   */
  readonly members?: readonly string[];
  /**
   * The members of the port that only read (review #5): on a driver port, names from `members`; on
   * a kit port, names of its methods. While a guard is evaluated (Phase 1 is read-only) a kit may
   * call only these; every other method of the facade refuses with `PHASE1_WRITE_FORBIDDEN`.
   * Without the list, no method of a driver port may be called during a guard, while every member
   * of a kit port stays callable.
   */
  readonly readMembers?: readonly string[];
  /**
   * When present, kits get this driver port context-first and tenant-bound (review #2): each
   * member listed here is called as `member(ctx, ...args)` with its tenant bound as the binding
   * says, and a member not listed here is not on the kit's facade at all.
   */
  readonly tenantBinding?: Readonly<Record<string, TenantBinding>>;
  /**
   * On a kit port: methods only the host reaches (contract review #20). The frozen facade other
   * kits get leaves them off, so a kit can read through the port but cannot call, say, an
   * operator's grant or revoke. The host's own `kernel.getPort` still has them.
   */
  readonly hostMembers?: readonly string[];
  readonly rules?: readonly CompositionRule[];
  readonly description?: string;
}

/** What a kit calls a driver port with `tenantBinding` as: every method takes the caller's context first. */
export type KitDriverPort<T> = {
  // An optional driver method stays optional, and is context-first too when present.
  readonly [K in keyof T]: NonNullable<T[K]> extends (...args: infer A) => infer R
    ? (ctx: RuntimeContext, ...args: A) => R
    : T[K];
};

export interface ExtensionPointContract {
  readonly point: string;
  readonly phases: Readonly<Partial<Record<ExtensionPointKind, readonly string[]>>>;
  /**
   * When `true`, any workspace where a loaded kit runs `point` requires an authority kit claiming `point`.
   * When an `AuthorityLevel`, requires an authority at that level and above.
   */
  readonly requiresAuthority?: boolean | AuthorityLevel;
  readonly description?: string;
}

export interface EventContract {
  readonly type: string;
  readonly description?: string;
  /** `kernel` for an event only the kernel publishes (`KERNEL_EVENT_TYPES`); no kit may declare it in `publishes`. */
  readonly publisher?: 'kernel';
}

export interface ContractBundle {
  readonly ports?: readonly PortContract[];
  readonly points?: readonly ExtensionPointContract[];
  readonly events?: readonly EventContract[];
}

export interface CompositionPlan {
  readonly profile: ProfileManifest;
  readonly level: WorkspaceLevel;
  /** The loaded kits, in the order they were given. */
  readonly kits: readonly KitManifest[];
  readonly drivers: ReadonlyMap<string, PlannedDriver>;
  readonly portProviders: ReadonlyMap<string, string>;
  /** Capabilities advertised by the provider of each versioned port (e.g. `store@1` -> Set(['durable', 'fencing'])). */
  readonly portCapabilities: ReadonlyMap<string, ReadonlySet<string>>;
  readonly portContracts: ReadonlyMap<string, PortContract>;
  readonly points: ReadonlyMap<string, ExtensionPointContract>;
  readonly events: ReadonlyMap<string, EventContract>;
  /** Extension points declared in `runs` by at least one loaded kit. */
  readonly runPoints: ReadonlySet<string>;
  /** Contributed `(point, kind, phase)` tuples keyed as `${point}[${kind}]:${phase}`. */
  readonly contributedPhases: ReadonlySet<string>;
  readonly authorities: ReadonlyMap<string, string>;
  readonly systemStoreGrants: ReadonlySet<string>;
  /** Kits the workspace lets issue contexts (`requests.contextIssuer`); none when absent. */
  readonly contextIssuerGrants?: ReadonlySet<string>;
  readonly collections: ReadonlyMap<string, { ownerKitId: string; spec: CollectionSpec }>;
  /** Validated kit configs (with manifest schema defaults applied), keyed by kit id. */
  readonly resolvedKitConfigs: ReadonlyMap<string, Record<string, unknown>>;
}

export interface CompositionRule {
  readonly id: string;
  readonly description: string;
  check(plan: CompositionPlan): readonly CompositionDiagnostic[];
}

export function phaseSocketKey(point: string, kind: ExtensionPointKind, phase: string): string {
  return `${point}[${kind}]:${phase}`;
}

export interface RequiredPhaseSocket {
  readonly point: string;
  readonly kind: ExtensionPointKind;
  readonly phase: string;
  /** When true, only required if a loaded kit declares `point` in `runs`. */
  readonly whenRun?: boolean;
}

export interface LevelSocketSpec {
  readonly ports: readonly string[];
  readonly authorities: readonly string[];
  readonly phases: readonly RequiredPhaseSocket[];
}

/**
 * What each authority level requires of a workspace (Rule 8): ports, authorities and extension-point
 * phases, never kit ids. Requirements are cumulative: reaching `execute` enforces `review`, `draft`
 * and `execute`. The SDK only defines the shape and how it is checked; the platform's own policy is
 * data in `@neusym/contract-levels`, which hosts pass to the planner.
 */
export type LevelPolicy = Readonly<Record<AuthorityLevel, LevelSocketSpec>>;

/** The composition rule id that checks each level's sockets. */
export const LEVEL_RULE_IDS: Readonly<Record<AuthorityLevel, string>> = {
  review: 'Z5',
  draft: 'Z6',
  execute: 'Z7',
  commit: 'Z8',
};

const MAX_EFFECT_BY_LEVEL: Readonly<Record<WorkspaceLevel, ActionEffectKind | 'none'>> = {
  empty: 'none',
  review: 'read',
  draft: 'draft',
  execute: 'execute',
  commit: 'commit',
};

const EFFECT_RANK: Readonly<Record<ActionEffectKind | 'none', number>> = {
  none: 0,
  read: 1,
  draft: 2,
  execute: 3,
  commit: 4,
};

/**
 * Checks whether an action effect is permitted under the workspace's active authority level.
 * Enforces the vertical authority ceiling (`empty < review < draft < execute < commit`).
 */
export function isEffectAllowedAtLevel(level: WorkspaceLevel, effect: ActionEffectKind): boolean {
  const ceiling = MAX_EFFECT_BY_LEVEL[level];
  return EFFECT_RANK[effect] <= EFFECT_RANK[ceiling];
}

function checkLevelSockets(
  ruleId: string,
  requiredLevel: AuthorityLevel,
  spec: LevelSocketSpec,
  plan: CompositionPlan
): CompositionDiagnostic[] {
  if (compareWorkspaceLevel(plan.level, requiredLevel) < 0) return [];
  const diags: CompositionDiagnostic[] = [];

  for (const port of spec.ports) {
    if (!plan.portProviders.has(port)) {
      diags.push({
        rule: ruleId,
        severity: 'error',
        subject: port,
        message: `Level "${plan.level}" requires socket port "${port}" (from "${requiredLevel}" contract), which has no provider.`,
      });
    }
  }

  for (const point of spec.authorities) {
    if (!plan.authorities.has(point)) {
      diags.push({
        rule: ruleId,
        severity: 'error',
        subject: point,
        message: `Level "${plan.level}" requires an explicit authority claiming "${point}".`,
      });
    }
  }

  for (const req of spec.phases) {
    if (req.whenRun && !plan.runPoints.has(req.point)) continue;
    const key = phaseSocketKey(req.point, req.kind, req.phase);
    if (!plan.contributedPhases.has(key)) {
      diags.push({
        rule: ruleId,
        severity: 'error',
        subject: key,
        message: `Level "${plan.level}" requires a ${req.kind} in phase "${req.phase}" on "${req.point}".`,
      });
    }
  }

  return diags;
}

const LEVEL_RULE_DESCRIPTIONS: Readonly<Record<AuthorityLevel, string>> = {
  review: 'Review level and above require the read-only safety sockets of the level policy.',
  draft: 'Draft level and above require the drafting sockets of the level policy.',
  execute: 'Execute level and above require the execution sockets of the level policy.',
  commit: 'Commit level requires the commit sockets of the level policy.',
};

/**
 * The composition rules (`Z5`-`Z8`) that check a workspace against `policy`. A workspace at level
 * `empty` loads no kits at all; the planner checks that itself, whatever the policy.
 */
export function levelContractRules(policy: LevelPolicy): readonly CompositionRule[] {
  return (['review', 'draft', 'execute', 'commit'] as const).map((level) => ({
    id: LEVEL_RULE_IDS[level],
    description: LEVEL_RULE_DESCRIPTIONS[level],
    check: (plan: CompositionPlan) => checkLevelSockets(LEVEL_RULE_IDS[level], level, policy[level], plan),
  }));
}

/** Ports through which learned or candidate memory can be read (review #12). */
export const CANDIDATE_MEMORY_PORTS = ['memory@1', 'retrieval@1', 'search-index@1'] as const;

/** Ports through which harness-refinement session overlays or online refinements can be read (Z15). */
export const HARNESS_REFINEMENT_PORTS = ['harness-refinement@1'] as const;

function transitivePortReach(
  plan: CompositionPlan,
  kit: KitManifest,
  targetPorts: readonly string[]
): Map<string, string> {
  const byId = new Map(plan.kits.map((k) => [k.id, k] as const));
  const seen = new Map<string, string>();
  const reached = new Map<string, string>();
  const queue: [string, string][] = [...kit.requires, ...kit.optional].map((p) => [p, 'directly']);
  while (queue.length > 0) {
    const [port, via] = queue.shift()!;
    if (seen.has(port)) continue;
    seen.set(port, via);
    if (targetPorts.includes(port) && !reached.has(port)) reached.set(port, via);
    // Providers are recorded as "kit:<id>" or "driver:<id>"; drivers read no kit state of their own.
    const providerRef = plan.portProviders.get(port) ?? '';
    const provider = providerRef.startsWith('kit:') ? byId.get(providerRef.slice('kit:'.length)) : undefined;
    if (!provider || provider.id === kit.id) continue;
    for (const held of provider.provides) {
      if (targetPorts.includes(held) && !reached.has(held)) {
        reached.set(held, `through ${provider.id} (${port}), which also provides ${held}`);
      }
    }
    for (const next of [...provider.requires, ...provider.optional]) {
      queue.push([next, `through ${provider.id} (${port})`]);
    }
  }
  return reached;
}

/**
 * Which candidate-memory ports (`CANDIDATE_MEMORY_PORTS`) `kit` can read, and how: directly, through
 * the providers of the ports it depends on (and theirs), or because one of those providers also
 * provides a candidate-memory port itself and so holds that data (contract review #16: a provider
 * of `facts@1` that also provides `memory@1` can hand memory over through `facts@1`).
 */
export function candidateMemoryReach(plan: CompositionPlan, kit: KitManifest): Map<string, string> {
  return transitivePortReach(plan, kit, CANDIDATE_MEMORY_PORTS);
}

/**
 * Which harness-refinement ports (`HARNESS_REFINEMENT_PORTS`) `kit` can reach, directly or
 * transitively through the providers of ports it depends on (Z15).
 */
export function harnessRefinementReach(plan: CompositionPlan, kit: KitManifest): Map<string, string> {
  return transitivePortReach(plan, kit, HARNESS_REFINEMENT_PORTS);
}

/**
 * Whether a kit contributes a stage that decides, rewrites or drops something: a guard, an
 * intercept or a filter. Only collectors (which add context) may read learned memory (contract
 * review #16: a `context.build` taint filter or an `action.execute` gate intercept is as much a
 * safety decision as a guard).
 */
function contributesControlStage(kit: KitManifest): boolean {
  return kit.contributes.some((c) => c.kind === 'guard' || c.kind === 'intercept' || c.kind === 'filter');
}

/**
 * Z14, shared by every contract that declares it (memory@1, policy@1): no guard, intercept or
 * filter stage may be fed by learned or candidate memory. A kit contributing one may not provide
 * memory@1, enable candidate claims, or depend on memory@1, retrieval@1 or search-index@1, directly, through
 * the providers of the ports it depends on, or through a provider that also provides one of them
 * (review #12, contract review #16).
 */
export function checkNoMemoryInGuards(plan: CompositionPlan): CompositionDiagnostic[] {
  const diags: CompositionDiagnostic[] = [];
  for (const kit of plan.kits) {
    if (!contributesControlStage(kit)) continue;
    if (kit.provides.includes('memory@1')) {
      diags.push({
        rule: 'Z14',
        severity: 'error',
        subject: kit.id,
        message: `Kit "${kit.id}" provides memory@1 and also contributes a guard, intercept or filter stage, violating Z14 guard isolation.`,
      });
    }
    for (const [port, via] of candidateMemoryReach(plan, kit)) {
      diags.push({
        rule: 'Z14',
        severity: 'error',
        subject: kit.id,
        message: `Kit "${kit.id}", which contributes a guard, intercept or filter stage, depends on "${port}" ${via}; learned or candidate memory cannot feed safety decisions (Z14).`,
      });
    }
    if (plan.resolvedKitConfigs.get(kit.id)?.allowCandidateClaims === true) {
      diags.push({
        rule: 'Z14',
        severity: 'error',
        subject: kit.id,
        message: `Guard-contributing kit "${kit.id}" sets allowCandidateClaims=true, which Z14 forbids.`,
      });
    }
  }
  return diags;
}

/**
 * Z15 — Guard, intercept, and filter isolation from harness-refinement online refinements:
 * No kit contributing a guard, intercept, or filter stage may provide `harness-refinement@1` or
 * depend on `harness-refinement@1` directly or transitively through any provider.
 */
export function checkNoHarnessRefinementInGuards(plan: CompositionPlan): CompositionDiagnostic[] {
  const diags: CompositionDiagnostic[] = [];
  for (const kit of plan.kits) {
    if (!contributesControlStage(kit)) continue;
    if (kit.provides.includes('harness-refinement@1')) {
      diags.push({
        rule: 'Z15',
        severity: 'error',
        subject: kit.id,
        message: `Kit "${kit.id}" provides harness-refinement@1 and also contributes a guard, intercept or filter stage, violating Z15 guard isolation.`,
      });
    }
    for (const [port, via] of harnessRefinementReach(plan, kit)) {
      diags.push({
        rule: 'Z15',
        severity: 'error',
        subject: kit.id,
        message: `Kit "${kit.id}", which contributes a guard, intercept or filter stage, depends on "${port}" ${via}; harness-refinement refinements cannot feed safety decisions (Z15).`,
      });
    }
  }
  return diags;
}
