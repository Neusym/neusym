import { BUDGET_PORT, type BudgetPort } from '@neusym/contract-budget';
import { CONSTRAINTS_PORT, type ConstraintsPort } from '@neusym/contract-constraints';
import { DIAGNOSTICS_PORT, type DiagnosticsPort } from '@neusym/contract-diagnostics';
import { EXECUTOR_PORT, type ExecutorPort } from '@neusym/contract-executor';
import { GRANTS_PORT, type GrantsPort } from '@neusym/contract-grants';
import { MODEL_ROUTER_PORT, type ModelRouterPort } from '@neusym/contract-model-router';
import { POLICY_PORT, type PolicyPort } from '@neusym/contract-policy';
import {
  RELEASES_PORT,
  releaseTargetOf,
  type ReleaseState,
  type ReleasesPort,
  type ReleaseTargetKind,
} from '@neusym/contract-releases';
import { REVERSIBILITY_PORT, type ReversibilityPort } from '@neusym/contract-reversibility';
import { RULES_PORT, type RulesPort } from '@neusym/contract-rules';
import { SCOPES_PORT, type ScopesPort } from '@neusym/contract-scopes';
import { SKILLS_PORT, type SkillsPort } from '@neusym/contract-skills';
import type { Kernel } from '@neusym/kernel';
import type { ResolvedDomainSeeds } from '@neusym/loader';
import type { RuntimeContext } from '@neusym/sdk';
import {
  compareDomainSeeds,
  isSeedKind,
  narrowDomainSeeds,
  SEED_KIND_KEYS,
  SEED_KINDS,
  type SeedDifference,
  type SeedDifferenceState,
  type SeedKind,
} from './seed-drift.js';
import {
  agentDefSeedDiffers,
  agentDefSeedInput,
  budgetScopeSeedLimits,
  constraintSetSeedDiffers,
  constraintSetSeedInput,
  defectDefinitionSeedInput,
  grantSeedInput,
  modelRouteSeedDiffers,
  modelRouteSeedInput,
  policyRuleSeedInput,
  reversibilityPolicySeedInput,
  ruleTableSeedDiffers,
  ruleTableSeedInput,
  skillSeedDiffers,
  skillSeedInput,
  standingSealSeedInput,
} from './seed-forms.js';

/** The `action` of the `operator.acted` event every apply that changed the store records. */
export const SEEDS_APPLY_ACTION = 'seeds.apply' as const;

/** One declared entry, as `--only <kind>:<id>` names it. */
export interface SeedSelector {
  readonly kind: SeedKind;
  readonly id: string;
}

/** Reads `<kind>:<id>` (the id may hold further colons). */
export function parseSeedSelector(text: string): SeedSelector {
  const at = text.indexOf(':');
  const kind = at > 0 ? text.slice(0, at).trim() : '';
  const id = at > 0 ? text.slice(at + 1).trim() : '';
  if (!isSeedKind(kind) || id.length === 0) {
    throw new Error(`A seed is named <kind>:<id>, with a kind among ${SEED_KINDS.join(', ')}; got "${text}".`);
  }
  return { kind, id };
}

/**
 * - `applied`: the store now holds the declaration for this entry;
 * - `unchanged`: it already did, so nothing was written;
 * - `pending`: a release candidate holds the declared version, but its gate has not let it go live;
 * - `refused`: nothing can make the store match (a revoked entry, a grant or scope changed in place),
 *   or the port refused.
 */
export type SeedApplyOutcome = 'applied' | 'unchanged' | 'pending' | 'refused';

export interface SeedApplyResult {
  readonly kind: SeedKind;
  readonly id: string;
  readonly outcome: SeedApplyOutcome;
  /** How the store stood against the declaration before, when it differed. */
  readonly before?: SeedDifferenceState;
  /** What was done, or what stands in the way, in plain words. */
  readonly detail: string;
  /** The ids written or now pointed at (a version, a release candidate), never content. */
  readonly ids?: readonly string[];
  /** The code of a port's refusal, when it gave one. */
  readonly code?: string;
}

export interface ApplySeedEntriesInput {
  /** The declared entries to make the store match; nothing else is touched. */
  readonly only: readonly SeedSelector[];
  /** Why, in the operator's words: kept on the record (and on a release candidate's description). */
  readonly reason: string;
}

export interface AppliedSeedEntries {
  readonly results: readonly SeedApplyResult[];
  /** The `operator.acted` event that records the apply, when anything was written. */
  readonly recorded?: { readonly eventId: string; readonly seq: number };
}

/** What `applySeedEntries` uses of a kernel: the ports, and the event log for the record. */
export type SeedsApplyKernel = Pick<Kernel, 'getPort' | 'recordOperatorAct'>;

/** Release states a candidate for the declared version is taken up again from, instead of a new one. */
const REUSABLE_RELEASE_STATES: ReadonlySet<ReleaseState> = new Set(['candidate', 'evaluating', 'blocked', 'canary', 'active']);
const RELEASE_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
const MAX_DESCRIPTION_CHARS = 500;

const RELEASE_TARGET_KINDS: Readonly<Partial<Record<SeedKind, ReleaseTargetKind>>> = {
  'agent-def': 'agent_def',
  skill: 'skill',
  'rule-table': 'rule_table',
  'model-route': 'model_route',
  'constraint-set': 'constraint_set',
};

type EntryOutcome = Omit<SeedApplyResult, 'kind' | 'id' | 'before'>;

/** Set as soon as an entry writes anything, so a failure after a write is still recorded. */
interface EntryRun {
  wrote: boolean;
}

/** One versioned kind's port, as `applyVersioned` needs it. */
interface VersionedPort<TSeed> {
  readonly list: (name: string) => Promise<readonly { readonly id: string }[]>;
  readonly differs: (seed: TSeed, stored: never) => string[];
  readonly register: (seed: TSeed) => Promise<{ readonly id: string }>;
  /** Points the name at `versionId` directly; used only while no releases provider is loaded. */
  readonly activate: (versionId: string) => Promise<void>;
}

function errorCode(err: unknown): string | undefined {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : undefined;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Makes the store match the declaration of a versioned entry: the declared version (registered when
 * no stored version holds it) goes live. While `releases@1` is loaded that is a release candidate and
 * a promotion, so the release gate, canary and rollback apply: a candidate for that version is taken
 * up again rather than made twice, and when the gate does not let it through the entry is `pending`.
 * Without a releases provider the name's active pointer is moved directly.
 */
async function applyVersioned<TSeed extends { readonly name: string; readonly activate?: boolean }>(
  kernel: SeedsApplyKernel,
  ctx: RuntimeContext,
  kind: SeedKind,
  seed: TSeed,
  port: VersionedPort<TSeed>,
  reason: string,
  run: EntryRun,
  state: SeedDifferenceState
): Promise<EntryOutcome> {
  let version = (await port.list(seed.name)).find((v) => port.differs(seed, v as never).length === 0);
  if (!version) {
    run.wrote = true;
    version = await port.register(seed);
  }
  if (seed.activate === false) {
    return { outcome: 'applied', detail: `${version.id} is registered (the seed does not ask to be active)`, ids: [version.id] };
  }
  const releases = kernel.getPort<ReleasesPort>(RELEASES_PORT);
  if (!releases) {
    run.wrote = true;
    await port.activate(version.id);
    return { outcome: 'applied', detail: `${version.id} is active`, ids: [version.id] };
  }
  const targetKind = RELEASE_TARGET_KINDS[kind]!;
  // Releases of a non-agent target are named as the learning loop names them, so they share one history.
  const releaseName = kind === 'agent-def' ? seed.name : `${targetKind}.${seed.name}`.slice(0, 64);
  if (!RELEASE_NAME_RE.test(releaseName)) {
    return {
      outcome: 'refused',
      detail: `"${seed.name}" cannot name a release (letters, digits, ".", "_" and "-" only), and ${RELEASES_PORT} lets a version go live only by a release`,
      ids: [version.id],
    };
  }
  const versionId = version.id;
  let release = (await releases.listReleases(ctx, { name: releaseName }))
    .filter((r) => releaseTargetOf(r).id === versionId && REUSABLE_RELEASE_STATES.has(r.state))
    .sort((a, b) => b.version - a.version)[0];
  if (!release) {
    const description = `Seed ${kind}:${seed.name} applied by ${ctx.actorId ?? 'an operator'}: ${reason}`.slice(0, MAX_DESCRIPTION_CHARS);
    run.wrote = true;
    release = await releases.createCandidate(
      ctx,
      kind === 'agent-def'
        ? { name: releaseName, agentDefId: versionId, description }
        : { name: releaseName, target: { kind: targetKind, id: versionId, name: seed.name }, description }
    );
  }
  try {
    // Only a name with no live version may go live unevaluated, as when a start seeds it. The releases
    // provider cannot tell by itself: a start puts skills, rule tables, routes and constraint sets live
    // without a release, so their first release would pass for a first activation.
    const promoted = await releases.promote(ctx, { releaseId: release.id, ...(state === 'absent' ? { bootstrap: true } : {}) });
    run.wrote = true;
    return { outcome: 'applied', detail: `${versionId} is active (release ${promoted.id})`, ids: [versionId, promoted.id] };
  } catch (err) {
    const code = errorCode(err);
    return {
      outcome: 'pending',
      detail:
        `release ${release.id} holds ${versionId}, but its gate did not let it go live: ${errorMessage(err)} ` +
        `Evaluate it (neusym releases evaluate <dir> ${release.id} --suite <suite>), then apply again or promote it (neusym releases promote).`,
      ids: [versionId, release.id],
      ...(code !== undefined ? { code } : {}),
    };
  }
}

function portMissing(port: string, what: string): EntryOutcome {
  return { outcome: 'refused', detail: `the "${port}" provider cannot ${what}` };
}

async function applyEntry(
  kernel: SeedsApplyKernel,
  ctx: RuntimeContext,
  seeds: ResolvedDomainSeeds,
  difference: SeedDifference,
  reason: string,
  run: EntryRun
): Promise<EntryOutcome> {
  const { kind, id, state } = difference;
  if (state === 'revoked') {
    return {
      outcome: 'refused',
      detail: `revoked in the store: a revoked ${kind} is never issued again (declare it under a new id, and take this one out of the files)`,
    };
  }
  switch (kind) {
    case 'agent-def': {
      const executor = kernel.getPort<ExecutorPort>(EXECUTOR_PORT);
      if (!executor?.listAgentDefs || !executor.registerAgentDef || !executor.setActiveAgentDef || !executor.getActiveAgentDef) {
        return portMissing(EXECUTOR_PORT, 'register and activate agent definitions');
      }
      const seed = seeds.agentDefs[0]!;
      return applyVersioned(kernel, ctx, kind, seed, {
        list: (name) => executor.listAgentDefs!(ctx, name),
        differs: agentDefSeedDiffers as VersionedPort<typeof seed>['differs'],
        register: (s) => executor.registerAgentDef!(ctx, agentDefSeedInput(s)),
        activate: async (agentDefId) => {
          // The default definition follows this name when it already did, or when there is none.
          const current = await executor.getActiveAgentDef!(ctx);
          await executor.setActiveAgentDef!(ctx, {
            agentDefId,
            setAsDefault: seed.name === 'default' || current === undefined || current.name === seed.name,
          });
        },
      }, reason, run, state);
    }
    case 'skill': {
      const skills = kernel.getPort<SkillsPort>(SKILLS_PORT);
      if (!skills) return portMissing(SKILLS_PORT, 'store skills');
      const seed = seeds.versionedSkills[0]!;
      return applyVersioned(kernel, ctx, kind, seed, {
        list: (name) => skills.listSkills(ctx, name),
        differs: skillSeedDiffers as VersionedPort<typeof seed>['differs'],
        register: (s) => skills.registerSkill(ctx, skillSeedInput(s)),
        activate: async (skillVersionId) => void (await skills.setActiveSkill(ctx, { skillVersionId })),
      }, reason, run, state);
    }
    case 'rule-table': {
      const rules = kernel.getPort<RulesPort>(RULES_PORT);
      if (!rules) return portMissing(RULES_PORT, 'store rule tables');
      const seed = seeds.versionedRuleTables[0]!;
      return applyVersioned(kernel, ctx, kind, seed, {
        list: (name) => rules.listRuleTables(ctx, name),
        differs: ruleTableSeedDiffers as VersionedPort<typeof seed>['differs'],
        register: (s) => rules.registerRuleTable(ctx, ruleTableSeedInput(s)),
        activate: async (ruleTableVersionId) => void (await rules.setActiveRuleTable(ctx, { ruleTableVersionId })),
      }, reason, run, state);
    }
    case 'model-route': {
      const router = kernel.getPort<ModelRouterPort>(MODEL_ROUTER_PORT);
      if (!router?.listRouteVersions || !router.registerRouteVersion || !router.setActiveRouteVersion) {
        return portMissing(MODEL_ROUTER_PORT, 'store versioned routes');
      }
      const seed = seeds.versionedModelRoutes[0]!;
      return applyVersioned(kernel, ctx, kind, seed, {
        list: (name) => router.listRouteVersions!(ctx, name),
        differs: modelRouteSeedDiffers as VersionedPort<typeof seed>['differs'],
        register: (s) => router.registerRouteVersion!(ctx, modelRouteSeedInput(s)),
        activate: async (routeVersionId) => void (await router.setActiveRouteVersion!(ctx, { routeVersionId })),
      }, reason, run, state);
    }
    case 'constraint-set': {
      const constraints = kernel.getPort<ConstraintsPort>(CONSTRAINTS_PORT);
      if (!constraints) return portMissing(CONSTRAINTS_PORT, 'store constraint sets');
      const seed = seeds.versionedConstraintSets[0]!;
      return applyVersioned(kernel, ctx, kind, seed, {
        list: (name) => constraints.listConstraintSets(ctx, name),
        differs: constraintSetSeedDiffers as VersionedPort<typeof seed>['differs'],
        register: (s) => constraints.registerConstraintSet(ctx, constraintSetSeedInput(s)),
        activate: async (constraintSetVersionId) =>
          void (await constraints.setActiveConstraintSet(ctx, { constraintSetVersionId })),
      }, reason, run, state);
    }
    case 'policy-rule': {
      const policy = kernel.getPort<PolicyPort>(POLICY_PORT);
      if (!policy) return portMissing(POLICY_PORT, 'store policy rules');
      run.wrote = true;
      // Adding under the same id replaces the rule (a dual-controlled enforced deny is refused by the port).
      const rule = await policy.addRule(ctx, policyRuleSeedInput(seeds.policyRules[0]!));
      return { outcome: 'applied', detail: `rule ${rule.id} ${state === 'absent' ? 'added' : 'replaced'}`, ids: [rule.id] };
    }
    case 'reversibility-policy': {
      const reversibility = kernel.getPort<ReversibilityPort>(REVERSIBILITY_PORT);
      if (!reversibility) return portMissing(REVERSIBILITY_PORT, 'store reversibility policies');
      run.wrote = true;
      const policy = await reversibility.upsertPolicy(ctx, reversibilityPolicySeedInput(seeds.reversibilityPolicies[0]!));
      return { outcome: 'applied', detail: `policy ${policy.name} ${state === 'absent' ? 'added' : 'replaced'}`, ids: [policy.id] };
    }
    case 'defect-definition': {
      const diagnostics = kernel.getPort<DiagnosticsPort>(DIAGNOSTICS_PORT);
      if (!diagnostics?.registerDefectDefinition) return portMissing(DIAGNOSTICS_PORT, 'store defect definitions');
      run.wrote = true;
      const definition = await diagnostics.registerDefectDefinition(ctx, defectDefinitionSeedInput(seeds.defectDefinitions[0]!));
      return { outcome: 'applied', detail: `definition ${definition.id} ${state === 'absent' ? 'added' : 'replaced'}`, ids: [definition.id] };
    }
    case 'budget-scope': {
      const budget = kernel.getPort<BudgetPort>(BUDGET_PORT);
      if (!budget) return portMissing(BUDGET_PORT, 'store budget scopes');
      const seed = seeds.budgetScopes[0]!;
      run.wrote = true;
      // Only the limits change: the ledger keeps what the scope has spent.
      await budget.setScopeBudget(ctx, seed.scopeId, budgetScopeSeedLimits(seed));
      return {
        outcome: 'applied',
        detail: state === 'absent' ? 'scope created with its limits' : 'limits set; what the scope has spent is kept',
        ids: [seed.scopeId],
      };
    }
    case 'standing-seal': {
      const grants = kernel.getPort<GrantsPort>(GRANTS_PORT);
      if (!grants) return portMissing(GRANTS_PORT, 'store standing seals');
      const input = standingSealSeedInput(seeds.standingSeals[0]!);
      if (state === 'absent') {
        run.wrote = true;
        const seal = await grants.issueStandingSeal(ctx, input);
        return { outcome: 'applied', detail: `seal ${seal.id} issued`, ids: [seal.id] };
      }
      if (!grants.replaceStandingSeal) return portMissing(GRANTS_PORT, 'replace a standing seal');
      run.wrote = true;
      const seal = await grants.replaceStandingSeal(ctx, { ...input, id: id });
      return { outcome: 'applied', detail: `seal ${seal.id} replaced`, ids: [seal.id] };
    }
    case 'grant': {
      if (state !== 'absent') {
        return {
          outcome: 'refused',
          detail: 'a grant is never changed in place: declare the new one under a new id, and revoke this one (neusym grants revoke)',
        };
      }
      const grants = kernel.getPort<GrantsPort>(GRANTS_PORT);
      if (!grants) return portMissing(GRANTS_PORT, 'issue grants');
      const seed = seeds.grants[0]!;
      // As at seeding: commit grants come only from approvals.
      if ((seed.effects as readonly string[] | undefined)?.includes('commit')) {
        return { outcome: 'refused', detail: 'a grant seed cannot cover "commit"; commit grants are issued only by approvals' };
      }
      run.wrote = true;
      const grant = await grants.issueGrant(ctx, grantSeedInput(seed));
      return { outcome: 'applied', detail: `grant ${grant.id} issued`, ids: [grant.id] };
    }
    case 'actor-scope': {
      if (state !== 'absent') {
        return {
          outcome: 'refused',
          detail: 'an actor scope is never changed in place: declare the new one under a new id, and revoke this one',
        };
      }
      const scopes = kernel.getPort<ScopesPort>(SCOPES_PORT);
      if (!scopes) return portMissing(SCOPES_PORT, 'grant actor scopes');
      const seed = seeds.actorScopes[0]!;
      run.wrote = true;
      const scope = await scopes.grantScope(ctx, {
        id: seed.id,
        tenantId: ctx.tenantId,
        actorId: seed.actorId,
        ...(seed.allowedProducers !== undefined ? { allowedProducers: seed.allowedProducers } : {}),
      });
      return { outcome: 'applied', detail: `scope ${scope.id} granted to ${scope.actorId}`, ids: [scope.id] };
    }
  }
}

/**
 * Makes `ctx.tenantId`'s store match the workspace's declaration for the named entries, and for no
 * other, on an operator's say (`ctx.actorId` is the operator):
 * - a versioned kind (agent definition, skill, rule table, model route, constraint set): the declared
 *   version goes live, through `releases@1` when it is loaded (a candidate and a promotion, so its
 *   gate and rollback apply), otherwise through the name's active pointer;
 * - a policy rule, reversibility policy, defect definition or standing seal: replaced under its id;
 * - a budget scope: its limits set, never what it has spent;
 * - a revoked policy rule, seal, grant or actor scope is never brought back, and a grant or actor
 *   scope is never changed in place: those are reported (`refused`), not applied.
 * Each entry is compared first, and one the store already holds is left alone, so applying twice
 * changes nothing the second time. When anything was written, the apply is recorded as an
 * `operator.acted` event (`seeds.apply`, ids and outcomes, the reason), which the audit ledger keeps.
 *
 * Every entry named must be declared, or nothing is done. A port's refusal of one entry is its result
 * and the others still run. This is a host's operator command: no run reaches it.
 */
export async function applySeedEntries(
  kernel: SeedsApplyKernel,
  ctx: RuntimeContext,
  seeds: ResolvedDomainSeeds,
  input: ApplySeedEntriesInput
): Promise<AppliedSeedEntries> {
  const reason = input.reason.trim();
  if (reason.length === 0) throw new Error('Say why the seeds are applied (a reason).');
  if (input.only.length === 0) throw new Error('Name at least one seed to apply, as <kind>:<id>.');
  const selected = [...new Map(input.only.map((s) => [`${s.kind}:${s.id}`, s])).values()];
  for (const { kind, id } of selected) {
    if ((narrowDomainSeeds(seeds, kind, id)[SEED_KIND_KEYS[kind]] as readonly unknown[]).length === 0) {
      throw new Error(`No seed ${kind}:${id} is declared in this workspace.`);
    }
  }

  const results: SeedApplyResult[] = [];
  let wroteAny = false;
  for (const { kind, id } of selected) {
    const narrowed = narrowDomainSeeds(seeds, kind, id);
    const comparison = await compareDomainSeeds(kernel, ctx, narrowed);
    const notCompared = comparison.notCompared[0];
    if (notCompared) {
      results.push({ kind, id, outcome: 'refused', detail: `not compared: ${notCompared.reason}` });
      continue;
    }
    const difference = comparison.differences[0];
    if (!difference) {
      results.push({ kind, id, outcome: 'unchanged', detail: 'the store already holds the declaration' });
      continue;
    }
    const run: EntryRun = { wrote: false };
    let outcome: EntryOutcome;
    try {
      outcome = await applyEntry(kernel, ctx, narrowed, difference, reason, run);
    } catch (err) {
      const code = errorCode(err);
      outcome = { outcome: 'refused', detail: errorMessage(err), ...(code !== undefined ? { code } : {}) };
    }
    wroteAny ||= run.wrote;
    results.push({ kind, id, before: difference.state, ...outcome });
  }

  if (!wroteAny) return { results };
  const event = await kernel.recordOperatorAct(ctx, {
    action: SEEDS_APPLY_ACTION,
    reason,
    subjects: results.map((r) => ({
      ref: `${r.kind}:${r.id}`,
      outcome: r.outcome,
      ...(r.ids !== undefined && r.ids.length > 0 ? { ids: r.ids } : {}),
    })),
  });
  return { results, recorded: { eventId: event.id, seq: event.seq } };
}
