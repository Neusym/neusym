import { BUDGET_PORT, type BudgetPort } from '@neusym/contract-budget';
import { CONSTRAINTS_PORT, type ConstraintsPort } from '@neusym/contract-constraints';
import { DIAGNOSTICS_PORT, type DiagnosticsPort } from '@neusym/contract-diagnostics';
import { EXECUTOR_PORT, type ExecutorPort } from '@neusym/contract-executor';
import { GRANTS_PORT, type GrantsPort, type StandingSealRecord } from '@neusym/contract-grants';
import { MODEL_ROUTER_PORT, type ModelRouterPort } from '@neusym/contract-model-router';
import { POLICY_PORT, type PolicyPort } from '@neusym/contract-policy';
import { REVERSIBILITY_PORT, type ReversibilityPort } from '@neusym/contract-reversibility';
import { RULES_PORT, type RulesPort } from '@neusym/contract-rules';
import { SCOPES_PORT, type ScopesPort } from '@neusym/contract-scopes';
import { SKILLS_PORT, type SkillsPort } from '@neusym/contract-skills';
import type { ResolvedDomainSeeds } from '@neusym/loader';
import type { RuntimeContext } from '@neusym/sdk';
import {
  actorScopeSeedDiffers,
  agentDefSeedDiffers,
  budgetScopeSeedDiffers,
  constraintSetSeedDiffers,
  defectDefinitionSeedDiffers,
  grantSeedDiffers,
  modelRouteSeedDiffers,
  policyRuleSeedDiffers,
  reversibilityPolicySeedDiffers,
  ruleTableSeedDiffers,
  skillSeedDiffers,
  standingSealSeedDiffers,
} from './seed-forms.js';
import type { SeedsKernel } from './seeds.js';

/**
 * The kinds of seed `compareDomainSeeds` compares, in the order it reports them, by the names
 * `neusym seeds apply --only <kind>:<id>` takes. Credential refs are left out: they are written at
 * every start, so they never differ for long, and `secrets@1` cannot read one back. So are trial
 * suites: a stored case is never rewritten (a changed case takes a new name).
 */
export const SEED_KINDS = [
  'agent-def',
  'skill',
  'rule-table',
  'model-route',
  'constraint-set',
  'policy-rule',
  'reversibility-policy',
  'defect-definition',
  'budget-scope',
  'standing-seal',
  'grant',
  'actor-scope',
] as const;

export type SeedKind = (typeof SEED_KINDS)[number];

export function isSeedKind(value: string): value is SeedKind {
  return (SEED_KINDS as readonly string[]).includes(value);
}

/** Which list of `ResolvedDomainSeeds` holds each kind. */
export const SEED_KIND_KEYS: Readonly<Record<SeedKind, keyof ResolvedDomainSeeds>> = {
  'agent-def': 'agentDefs',
  skill: 'versionedSkills',
  'rule-table': 'versionedRuleTables',
  'model-route': 'versionedModelRoutes',
  'constraint-set': 'versionedConstraintSets',
  'policy-rule': 'policyRules',
  'reversibility-policy': 'reversibilityPolicies',
  'defect-definition': 'defectDefinitions',
  'budget-scope': 'budgetScopes',
  'standing-seal': 'standingSeals',
  grant: 'grants',
  'actor-scope': 'actorScopes',
};

/**
 * How the store stands against a declared seed:
 * - `changed`: the store holds the same id or name with other content (for a versioned kind: no
 *   stored version holds the declared content, and another version is active);
 * - `inactive` (versioned kinds): a stored version holds the declared content, but another one is
 *   active;
 * - `revoked` (policy rules, standing seals, grants, actor scopes): stored under the same id and
 *   revoked; a declaration never brings it back;
 * - `absent`: nothing is stored yet (for a versioned kind: its name has no active version), so the
 *   next start seeds it. Not drift: opening the workspace closes it on its own.
 */
export type SeedDifferenceState = 'changed' | 'inactive' | 'revoked' | 'absent';

export interface SeedDifference {
  readonly kind: SeedKind;
  /** The seed's id or name: what `--only <kind>:<id>` takes. */
  readonly id: string;
  readonly state: SeedDifferenceState;
  /** `changed`: the declared fields whose stored value differs, by name. Never a value. */
  readonly fields?: readonly string[];
  /** Versioned kinds: the stored version that holds the declared content, when one does. */
  readonly declaredVersionId?: string;
  /** Versioned kinds: the version active now, when one is. */
  readonly activeVersionId?: string;
}

export interface SeedComparison {
  readonly tenantId: string;
  /** Every difference, in `SEED_KINDS` order, then by id. */
  readonly differences: readonly SeedDifference[];
  /** How many differences are drift (`changed`, `inactive`, `revoked`): what is not closed on its own. */
  readonly drift: number;
  /** Declared kinds the bound provider cannot read back, so they were not compared. */
  readonly notCompared: readonly { readonly kind: SeedKind; readonly reason: string }[];
}

/** Whether a difference is drift: one that opening the workspace does not close. */
export function isSeedDrift(difference: Pick<SeedDifference, 'state'>): boolean {
  return difference.state !== 'absent';
}

/** A seed's id or name, as `SeedDifference.id` gives it. Undefined for a policy rule with no id. */
export function seedIdOf(kind: SeedKind, seed: unknown): string | undefined {
  const s = seed as { readonly name?: string; readonly id?: string; readonly scopeId?: string };
  switch (kind) {
    case 'agent-def':
    case 'skill':
    case 'rule-table':
    case 'model-route':
    case 'constraint-set':
    case 'reversibility-policy':
      return s.name;
    case 'budget-scope':
      return s.scopeId;
    default:
      return s.id;
  }
}

/** `seeds` with only the one declared entry `kind:id` (or none, when nothing has that id). */
export function narrowDomainSeeds(seeds: ResolvedDomainSeeds, kind: SeedKind, id: string): ResolvedDomainSeeds {
  const key = SEED_KIND_KEYS[kind];
  return Object.fromEntries(
    Object.entries(seeds).map(([k, list]) => [
      k,
      k === key ? (list as readonly unknown[]).filter((seed) => seedIdOf(kind, seed) === id) : [],
    ])
  ) as unknown as ResolvedDomainSeeds;
}

interface VersionedRecord {
  readonly id: string;
}

/** The comparison every versioned kind shares (agent definitions, skills, rule tables, routes, constraint sets). */
async function compareVersioned<TSeed extends { readonly name: string; readonly activate?: boolean }, TRecord extends VersionedRecord>(
  kind: SeedKind,
  seeds: readonly TSeed[],
  list: (name: string) => Promise<readonly TRecord[]>,
  activeId: (name: string) => Promise<string | undefined>,
  differs: (seed: TSeed, stored: TRecord) => string[],
  out: SeedDifference[]
): Promise<void> {
  for (const seed of seeds) {
    const versions = await list(seed.name);
    const match = versions.find((v) => differs(seed, v).length === 0);
    // A seed that does not ask to be active is only ever registered, and the next start does that.
    if (seed.activate === false) {
      if (!match) out.push({ kind, id: seed.name, state: 'absent' });
      continue;
    }
    const active = await activeId(seed.name);
    if (active === undefined) {
      out.push({ kind, id: seed.name, state: 'absent', ...(match ? { declaredVersionId: match.id } : {}) });
      continue;
    }
    if (match?.id === active) continue;
    if (match) {
      out.push({ kind, id: seed.name, state: 'inactive', declaredVersionId: match.id, activeVersionId: active });
      continue;
    }
    const activeRecord = versions.find((v) => v.id === active);
    out.push({
      kind,
      id: seed.name,
      state: 'changed',
      ...(activeRecord ? { fields: differs(seed, activeRecord) } : {}),
      activeVersionId: active,
    });
  }
}

/** The comparison of a kind stored once under its id: absent, revoked, or other content. */
function compareSingle<TSeed, TRecord>(
  kind: SeedKind,
  id: string,
  seed: TSeed,
  stored: TRecord | undefined,
  revoked: (stored: TRecord) => boolean,
  differs: (seed: TSeed, stored: TRecord) => string[],
  out: SeedDifference[]
): void {
  if (stored === undefined) {
    out.push({ kind, id, state: 'absent' });
    return;
  }
  if (revoked(stored)) {
    out.push({ kind, id, state: 'revoked' });
    return;
  }
  const fields = differs(seed, stored);
  if (fields.length > 0) out.push({ kind, id, state: 'changed', fields });
}

const never = (): boolean => false;

/**
 * Compares the seeds a workspace declares with what `ctx.tenantId`'s store holds, kind by kind, and
 * returns the differences (`SeedDifference`) by id and field name, never a value, so no secret can
 * be in it. It only reads. Opening a workspace seeds what is absent and changes nothing else, so
 * after a start `drift` counts what a person must decide on (`neusym seeds apply`).
 *
 * It takes one workspace's kernel and seeds; a host with several workspaces calls it once for each.
 * Policy rules declared without an id are matched by their tuple and only ever added, so they are
 * not compared.
 */
export async function compareDomainSeeds(
  kernel: SeedsKernel,
  ctx: RuntimeContext,
  seeds: ResolvedDomainSeeds
): Promise<SeedComparison> {
  const out: SeedDifference[] = [];
  const notCompared: { kind: SeedKind; reason: string }[] = [];
  const cannotRead = (kind: SeedKind, port: string): void => {
    notCompared.push({ kind, reason: `the "${port}" provider cannot list what it stores` });
  };

  if (seeds.agentDefs.length > 0) {
    const executor = kernel.getPort<ExecutorPort>(EXECUTOR_PORT);
    if (!executor?.listAgentDefs || !executor.getActiveAgentDef) cannotRead('agent-def', EXECUTOR_PORT);
    else {
      await compareVersioned(
        'agent-def',
        seeds.agentDefs,
        (name) => executor.listAgentDefs!(ctx, name),
        async (name) => (await executor.getActiveAgentDef!(ctx, name))?.agentDefId,
        agentDefSeedDiffers,
        out
      );
    }
  }

  if (seeds.versionedSkills.length > 0) {
    const skills = kernel.getPort<SkillsPort>(SKILLS_PORT);
    if (!skills) cannotRead('skill', SKILLS_PORT);
    else {
      await compareVersioned(
        'skill',
        seeds.versionedSkills,
        (name) => skills.listSkills(ctx, name),
        async (name) => (await skills.getActiveSkill(ctx, name))?.skillVersionId,
        skillSeedDiffers,
        out
      );
    }
  }

  if (seeds.versionedRuleTables.length > 0) {
    const rules = kernel.getPort<RulesPort>(RULES_PORT);
    if (!rules) cannotRead('rule-table', RULES_PORT);
    else {
      await compareVersioned(
        'rule-table',
        seeds.versionedRuleTables,
        (name) => rules.listRuleTables(ctx, name),
        async (name) => (await rules.getActiveRuleTable(ctx, name))?.ruleTableVersionId,
        ruleTableSeedDiffers,
        out
      );
    }
  }

  if (seeds.versionedModelRoutes.length > 0) {
    const router = kernel.getPort<ModelRouterPort>(MODEL_ROUTER_PORT);
    if (!router?.listRouteVersions || !router.getActiveRouteVersion) cannotRead('model-route', MODEL_ROUTER_PORT);
    else {
      await compareVersioned(
        'model-route',
        seeds.versionedModelRoutes,
        (name) => router.listRouteVersions!(ctx, name),
        async (name) => (await router.getActiveRouteVersion!(ctx, name))?.routeVersionId,
        modelRouteSeedDiffers,
        out
      );
    }
  }

  if (seeds.versionedConstraintSets.length > 0) {
    const constraints = kernel.getPort<ConstraintsPort>(CONSTRAINTS_PORT);
    if (!constraints) cannotRead('constraint-set', CONSTRAINTS_PORT);
    else {
      await compareVersioned(
        'constraint-set',
        seeds.versionedConstraintSets,
        (name) => constraints.listConstraintSets(ctx, name),
        async (name) => (await constraints.getActiveConstraintSet(ctx, name))?.constraintSetVersionId,
        constraintSetSeedDiffers,
        out
      );
    }
  }

  const rulesWithIds = seeds.policyRules.filter((r) => r.id !== undefined);
  if (rulesWithIds.length > 0) {
    const policy = kernel.getPort<PolicyPort>(POLICY_PORT);
    if (!policy) cannotRead('policy-rule', POLICY_PORT);
    else {
      const stored = new Map((await policy.listRules(ctx)).map((r) => [r.id, r]));
      for (const seed of rulesWithIds) {
        compareSingle('policy-rule', seed.id!, seed, stored.get(seed.id!), (r) => r.revokedAt !== undefined, policyRuleSeedDiffers, out);
      }
    }
  }

  if (seeds.reversibilityPolicies.length > 0) {
    const reversibility = kernel.getPort<ReversibilityPort>(REVERSIBILITY_PORT);
    if (!reversibility) cannotRead('reversibility-policy', REVERSIBILITY_PORT);
    else {
      for (const seed of seeds.reversibilityPolicies) {
        const stored = await reversibility.getPolicy(ctx, seed.name);
        compareSingle('reversibility-policy', seed.name, seed, stored, never, reversibilityPolicySeedDiffers, out);
      }
    }
  }

  if (seeds.defectDefinitions.length > 0) {
    const diagnostics = kernel.getPort<DiagnosticsPort>(DIAGNOSTICS_PORT);
    if (!diagnostics?.listDefectDefinitions) cannotRead('defect-definition', DIAGNOSTICS_PORT);
    else {
      const stored = new Map((await diagnostics.listDefectDefinitions(ctx)).map((d) => [d.id, d]));
      for (const seed of seeds.defectDefinitions) {
        compareSingle('defect-definition', seed.id, seed, stored.get(seed.id), never, defectDefinitionSeedDiffers, out);
      }
    }
  }

  if (seeds.budgetScopes.length > 0) {
    const budget = kernel.getPort<BudgetPort>(BUDGET_PORT);
    if (!budget) cannotRead('budget-scope', BUDGET_PORT);
    else {
      for (const seed of seeds.budgetScopes) {
        const stored = await budget.getScopeBudget(ctx, seed.scopeId);
        compareSingle('budget-scope', seed.scopeId, seed, stored, never, budgetScopeSeedDiffers, out);
      }
    }
  }

  if (seeds.standingSeals.length > 0 || seeds.grants.length > 0) {
    const grants = kernel.getPort<GrantsPort>(GRANTS_PORT);
    if (!grants) {
      if (seeds.standingSeals.length > 0) cannotRead('standing-seal', GRANTS_PORT);
      if (seeds.grants.length > 0) cannotRead('grant', GRANTS_PORT);
    } else {
      if (seeds.standingSeals.length > 0) {
        const listed =
          !grants.getStandingSeal && grants.listStandingSeals
            ? new Map((await grants.listStandingSeals(ctx)).map((s) => [s.id, s]))
            : undefined;
        if (!grants.getStandingSeal && !listed) cannotRead('standing-seal', GRANTS_PORT);
        else {
          for (const seed of seeds.standingSeals) {
            const stored: StandingSealRecord | undefined = grants.getStandingSeal
              ? await grants.getStandingSeal(ctx, seed.id)
              : listed!.get(seed.id);
            compareSingle('standing-seal', seed.id, seed, stored, (s) => !s.active, standingSealSeedDiffers, out);
          }
        }
      }
      for (const seed of seeds.grants) {
        const stored = await grants.getGrant(ctx, seed.id);
        compareSingle('grant', seed.id, seed, stored, (g) => g.status === 'revoked', grantSeedDiffers, out);
      }
    }
  }

  if (seeds.actorScopes.length > 0) {
    const scopes = kernel.getPort<ScopesPort>(SCOPES_PORT);
    if (!scopes) cannotRead('actor-scope', SCOPES_PORT);
    else {
      for (const seed of seeds.actorScopes) {
        const stored = (await scopes.listActorScopes(ctx, seed.actorId)).find((s) => s.id === seed.id);
        compareSingle('actor-scope', seed.id, seed, stored, (s) => s.revoked, actorScopeSeedDiffers, out);
      }
    }
  }

  const order = (k: SeedKind): number => SEED_KINDS.indexOf(k);
  const differences = out.sort((a, b) => order(a.kind) - order(b.kind) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return {
    tenantId: ctx.tenantId,
    differences,
    drift: differences.filter(isSeedDrift).length,
    notCompared,
  };
}

/** A difference in plain words, for a person reading `neusym seeds status` or a log. */
export function describeSeedDifference(difference: SeedDifference): string {
  switch (difference.state) {
    case 'changed': {
      const fields = difference.fields?.length ? `differs in ${difference.fields.join(', ')}` : 'differs';
      const active = difference.activeVersionId !== undefined ? ` (active: ${difference.activeVersionId})` : '';
      return `the store ${fields}${active}`;
    }
    case 'inactive':
      return `the declared version ${difference.declaredVersionId ?? ''} is stored, but ${difference.activeVersionId ?? 'another'} is active`;
    case 'revoked':
      return 'revoked in the store; a declaration never brings it back (remove it, or declare it under a new id)';
    case 'absent':
      return 'not in the store yet; the next start adds it';
  }
}

/**
 * One line for a host's log at start when seeds differ from the store, or undefined when none do:
 * how many, and the first few by `<state> <kind>:<id>`.
 */
export function summarizeSeedDrift(comparison: SeedComparison, shown = 5): string | undefined {
  const drift = comparison.differences.filter(isSeedDrift);
  if (drift.length === 0) return undefined;
  const named = drift.slice(0, shown).map((d) => `${d.state} ${d.kind}:${d.id}`);
  const more = drift.length > shown ? `, and ${drift.length - shown} more` : '';
  return `${drift.length} seed${drift.length === 1 ? '' : 's'} differ${drift.length === 1 ? 's' : ''} from the store for tenant ${comparison.tenantId}: ${named.join(', ')}${more}`;
}
