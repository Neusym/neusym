import type { BudgetLedger, BudgetLimits } from '@neusym/contract-budget';
import type {
  ConstraintEntry,
  ConstraintSetVersionRecord,
  RegisterConstraintSetInput,
} from '@neusym/contract-constraints';
import type { DefectDefinition, RegisterDefectDefinitionInput } from '@neusym/contract-diagnostics';
import type { AgentDefRecord, RegisterAgentDefInput } from '@neusym/contract-executor';
import type {
  GrantRecord,
  IssueGrantInput,
  IssueStandingSealInput,
  StandingSealRecord,
} from '@neusym/contract-grants';
import type { ModelRouteVersionRecord, RegisterRouteVersionInput } from '@neusym/contract-model-router';
import type { AddPolicyRuleInput, PolicyRuleRecord } from '@neusym/contract-policy';
import type {
  ReversibilityPolicyRecord,
  ReversibilityRule,
  UpsertReversibilityPolicyInput,
} from '@neusym/contract-reversibility';
import type { DeclarativeRule, RegisterRuleTableInput, RuleTableVersionRecord } from '@neusym/contract-rules';
import type { ScopeRecord } from '@neusym/contract-scopes';
import type { RegisterSkillInput, SkillVersionRecord } from '@neusym/contract-skills';
import type {
  DomainActorScopeSeed,
  DomainAgentDefSeed,
  DomainBudgetScopeSeed,
  DomainDefectDefinitionSeed,
  DomainGrantSeed,
  DomainPolicyRuleSeed,
  DomainStandingSealSeed,
  DomainVersionedModelRouteSeed,
  DomainVersionedRuleTableSeed,
  DomainVersionedSkillSeed,
  ResolvedDomainSeeds,
} from '@neusym/loader';
import { stableJson } from '@neusym/sdk';

type DomainReversibilityPolicySeed = ResolvedDomainSeeds['reversibilityPolicies'][number];
type DomainVersionedConstraintSetSeed = ResolvedDomainSeeds['versionedConstraintSets'][number];

// How each kind of seed compares with what its port stored. Each function brings the seed to the
// form its provider stores (trimmed text, de-duplicated lists, defaults filled in) and returns the
// names of the fields that differ, never their values: an empty list means the store holds the
// declaration. `applyDomainSeeds` finds a matching version with them, and `compareDomainSeeds`
// reports the rest, so the two can never disagree about what "the same" is.

type FieldPairs = Readonly<Record<string, readonly [stored: unknown, declared: unknown]>>;

/** The fields whose two values differ (`undefined` and `null` count as the same: not set). */
function differing(pairs: FieldPairs): string[] {
  return Object.entries(pairs)
    .filter(([, [stored, declared]]) => stableJson(stored) !== stableJson(declared))
    .map(([field]) => field);
}

/** A list of names as a set: trimmed, without blanks or repeats, sorted. Order carries no meaning. */
function nameSet(values: readonly string[] | undefined): string[] | undefined {
  return values === undefined ? undefined : [...new Set(values.map((v) => v.trim()).filter(Boolean))].sort();
}

export function agentDefSeedDiffers(seed: DomainAgentDefSeed, stored: AgentDefRecord): string[] {
  // The executor stores the allow-list de-duplicated and sorted.
  const toolAllowlist = seed.toolAllowlist ? [...new Set(seed.toolAllowlist)].sort() : undefined;
  return differing({
    instructions: [stored.instructions, seed.instructions],
    model: [stored.model, seed.model],
    maxSteps: [stored.maxSteps, seed.maxSteps],
    temperature: [stored.temperature, seed.temperature],
    effort: [stored.effort, seed.effort],
    toolAllowlist: [stored.toolAllowlist, toolAllowlist],
  });
}

export function skillSeedDiffers(seed: DomainVersionedSkillSeed, stored: SkillVersionRecord): string[] {
  // The skills kit stores trimmed text, de-duplicated non-empty triggers, and no empty list.
  const triggers = seed.triggers !== undefined ? [...new Set(seed.triggers.map((t) => t.trim()).filter(Boolean))] : [];
  return differing({
    workKind: [stored.workKind, seed.workKind.trim()],
    title: [stored.title, seed.title.trim()],
    instructions: [stored.instructions, seed.instructions],
    triggers: [stored.triggers ?? [], triggers],
    script: [stored.script, seed.script],
  });
}

export function ruleTableSeedDiffers(seed: DomainVersionedRuleTableSeed, stored: RuleTableVersionRecord): string[] {
  return differing({
    domain: [stored.domain, seed.domain.trim()],
    rules: [stored.rules, seed.rules],
  });
}

export function modelRouteSeedDiffers(seed: DomainVersionedModelRouteSeed, stored: ModelRouteVersionRecord): string[] {
  // The router stores candidates trimmed and de-duplicated in order.
  const candidates = [...new Set(seed.candidates.map((c) => c.trim()).filter(Boolean))];
  return differing({
    candidates: [stored.rule.candidates, candidates],
    maxInputUsdPerMillion: [stored.rule.maxInputUsdPerMillion, seed.maxInputUsdPerMillion],
    maxOutputUsdPerMillion: [stored.rule.maxOutputUsdPerMillion, seed.maxOutputUsdPerMillion],
    requireTools: [stored.rule.requireTools, seed.requireTools],
    requireJsonSchema: [stored.rule.requireJsonSchema, seed.requireJsonSchema],
  });
}

export function constraintSetSeedDiffers(
  seed: DomainVersionedConstraintSetSeed,
  stored: ConstraintSetVersionRecord
): string[] {
  return differing({
    domain: [stored.domain, seed.domain],
    entries: [stored.entries, seed.entries],
  });
}

export function defectDefinitionSeedDiffers(seed: DomainDefectDefinitionSeed, stored: DefectDefinition): string[] {
  return differing({
    title: [stored.title, seed.title],
    severity: [stored.severity, seed.severity],
    ownerLayer: [stored.ownerLayer, seed.ownerLayer],
    remediationTarget: [stored.remediationTarget, seed.remediationTarget],
    description: [stored.description, seed.description],
  });
}

/** A seeded policy rule declares no mode or conditions: one stored with either is not as declared. */
export function policyRuleSeedDiffers(seed: DomainPolicyRuleSeed, stored: PolicyRuleRecord): string[] {
  return differing({
    resourceType: [stored.resourceType, seed.resourceType],
    resource: [stored.resource, seed.resource],
    relation: [stored.relation, seed.relation],
    actorId: [stored.actorId, seed.actorId],
    effect: [stored.effect, seed.effect],
    mode: [stored.mode ?? 'enforce', 'enforce'],
    conditions: [stored.conditions !== undefined && stored.conditions.length > 0 ? stored.conditions : undefined, undefined],
  });
}

/**
 * Every field a policy is upserted with is compared, so a field the store holds and the seed leaves
 * out differs (upserting the seed would drop it). `active` is compared only when the seed sets it:
 * otherwise an upsert keeps the stored one.
 */
export function reversibilityPolicySeedDiffers(
  seed: DomainReversibilityPolicySeed,
  stored: ReversibilityPolicyRecord
): string[] {
  // The reversibility kit stores each rule with its id trimmed and its path lists trimmed and
  // de-duplicated, and the tool lists de-duplicated.
  const pathList = (v: unknown): unknown =>
    Array.isArray(v) ? [...new Set((v as unknown[]).map((x) => (typeof x === 'string' ? x.trim() : x)))] : v;
  const rules = seed.rules.map((r: Readonly<Record<string, unknown>>) => ({
    ...r,
    ...(typeof r.id === 'string' ? { id: r.id.trim() } : {}),
    ...(r.mutatedPathSegments !== undefined ? { mutatedPathSegments: pathList(r.mutatedPathSegments) } : {}),
    ...(r.mutatedPathsOutsidePrefixes !== undefined
      ? { mutatedPathsOutsidePrefixes: pathList(r.mutatedPathsOutsidePrefixes) }
      : {}),
  }));
  const toolList = (v: readonly string[] | undefined): string[] | undefined =>
    v === undefined ? undefined : [...new Set(v.map((t) => t.trim()))];
  return differing({
    ...(seed.active !== undefined ? { active: [stored.active, seed.active] } : {}),
    defaultTierByEffect: [stored.defaultTierByEffect, seed.defaultTierByEffect],
    rules: [stored.rules, rules],
    labelTierMap: [stored.labelTierMap, seed.labelTierMap],
    unknownLabelTier: [stored.unknownLabelTier, seed.unknownLabelTier],
    requireTrustedEvidenceTiers: [stored.requireTrustedEvidenceTiers, seed.requireTrustedEvidenceTiers],
    requiredTraceToolsForCleanup: [stored.requiredTraceToolsForCleanup, seed.requiredTraceToolsForCleanup],
    evidenceScope: [stored.evidenceScope, seed.evidenceScope],
    evidenceTools: [stored.evidenceTools, toolList(seed.evidenceTools)],
    appliesToTools: [stored.appliesToTools, toolList(seed.appliesToTools)],
  });
}

/** The limits a budget scope seed sets, in the form `setScopeBudget` takes them. */
export function budgetScopeSeedLimits(seed: DomainBudgetScopeSeed): BudgetLimits {
  return {
    ...(seed.maxSteps !== undefined ? { maxSteps: seed.maxSteps } : {}),
    ...(seed.maxActions !== undefined ? { maxActions: seed.maxActions } : {}),
    ...(seed.maxCostUsd !== undefined ? { maxCostUsd: seed.maxCostUsd } : {}),
    ...(seed.maxTokens !== undefined ? { maxTokens: seed.maxTokens } : {}),
    ...(seed.maxDurationMs !== undefined ? { maxDurationMs: seed.maxDurationMs } : {}),
  };
}

/** Only the limits are compared: what the scope has spent is the store's alone. */
export function budgetScopeSeedDiffers(seed: DomainBudgetScopeSeed, stored: BudgetLedger): string[] {
  const declared = budgetScopeSeedLimits(seed);
  const keys = [...new Set([...Object.keys(declared), ...Object.keys(stored.limits)])].sort();
  return differing(
    Object.fromEntries(
      keys.map((k) => [k, [stored.limits[k as keyof BudgetLimits], declared[k as keyof BudgetLimits]] as const])
    )
  );
}

/** Tools and effects are compared as sets; a seal without effects covers `execute`. */
export function standingSealSeedDiffers(seed: DomainStandingSealSeed, stored: StandingSealRecord): string[] {
  return differing({
    workKind: [stored.workKind, seed.workKind.trim()],
    tools: [nameSet(stored.tools), nameSet(seed.tools)],
    effects: [nameSet(stored.effects), nameSet(seed.effects ?? ['execute'])],
    ...(seed.policyVersion !== undefined ? { policyVersion: [stored.policyVersion, seed.policyVersion.trim()] } : {}),
  });
}

/** Tools and effects are compared as sets; a grant without effects covers `execute`. */
export function grantSeedDiffers(seed: DomainGrantSeed, stored: GrantRecord): string[] {
  return differing({
    tools: [nameSet(stored.tools), nameSet(seed.tools)],
    effects: [nameSet(stored.effects), nameSet(seed.effects ?? ['execute'])],
    actorId: [stored.actorId, seed.actorId],
    goalId: [stored.goalId, seed.goalId],
    goalRevision: [stored.goalRevision, seed.goalRevision],
    paramsHash: [stored.paramsHash, seed.paramsHash],
    opKey: [stored.opKey, seed.opKey],
    taskId: [stored.taskId, seed.taskId],
    maxUses: [stored.maxUses, seed.maxUses],
    expiresAtMs: [stored.expiresAtMs, seed.expiresAtMs],
    ...(seed.policyVersion !== undefined ? { policyVersion: [stored.policyVersion, seed.policyVersion.trim()] } : {}),
  });
}

export function actorScopeSeedDiffers(seed: DomainActorScopeSeed, stored: ScopeRecord): string[] {
  return differing({
    actorId: [stored.actorId, seed.actorId],
    allowedProducers: [nameSet(stored.allowedProducers), nameSet(seed.allowedProducers)],
  });
}

// What each port is handed for a seed: one place, so seeding at start and `neusym seeds apply`
// write exactly the same thing.

export function agentDefSeedInput(seed: DomainAgentDefSeed): RegisterAgentDefInput {
  const sortedAllowlist = seed.toolAllowlist ? [...new Set(seed.toolAllowlist)].sort() : undefined;
  return {
    name: seed.name,
    instructions: seed.instructions,
    ...(seed.model !== undefined ? { model: seed.model } : {}),
    ...(sortedAllowlist !== undefined ? { toolAllowlist: sortedAllowlist } : {}),
    ...(seed.maxSteps !== undefined ? { maxSteps: seed.maxSteps } : {}),
    ...(seed.temperature !== undefined ? { temperature: seed.temperature } : {}),
    ...(seed.effort !== undefined ? { effort: seed.effort } : {}),
  };
}

export function skillSeedInput(seed: DomainVersionedSkillSeed): RegisterSkillInput {
  return {
    name: seed.name,
    workKind: seed.workKind,
    title: seed.title,
    instructions: seed.instructions,
    ...(seed.triggers !== undefined ? { triggers: seed.triggers } : {}),
    ...(seed.script !== undefined ? { script: seed.script } : {}),
  };
}

export function ruleTableSeedInput(seed: DomainVersionedRuleTableSeed): RegisterRuleTableInput {
  return { name: seed.name, domain: seed.domain, rules: seed.rules as unknown as readonly DeclarativeRule[] };
}

export function modelRouteSeedInput(seed: DomainVersionedModelRouteSeed): RegisterRouteVersionInput {
  return {
    name: seed.name,
    candidates: seed.candidates,
    ...(seed.maxInputUsdPerMillion !== undefined ? { maxInputUsdPerMillion: seed.maxInputUsdPerMillion } : {}),
    ...(seed.maxOutputUsdPerMillion !== undefined ? { maxOutputUsdPerMillion: seed.maxOutputUsdPerMillion } : {}),
    ...(seed.requireTools !== undefined ? { requireTools: seed.requireTools } : {}),
    ...(seed.requireJsonSchema !== undefined ? { requireJsonSchema: seed.requireJsonSchema } : {}),
  };
}

export function constraintSetSeedInput(seed: DomainVersionedConstraintSetSeed): RegisterConstraintSetInput {
  return {
    name: seed.name,
    ...(seed.domain !== undefined ? { domain: seed.domain } : {}),
    entries: seed.entries as unknown as readonly ConstraintEntry[],
  };
}

export function defectDefinitionSeedInput(seed: DomainDefectDefinitionSeed): RegisterDefectDefinitionInput {
  return {
    id: seed.id,
    title: seed.title,
    severity: seed.severity,
    ...(seed.ownerLayer !== undefined ? { ownerLayer: seed.ownerLayer } : {}),
    ...(seed.remediationTarget !== undefined ? { remediationTarget: seed.remediationTarget } : {}),
    ...(seed.description !== undefined ? { description: seed.description } : {}),
  };
}

export function policyRuleSeedInput(seed: DomainPolicyRuleSeed): AddPolicyRuleInput {
  return {
    ...(seed.id !== undefined ? { id: seed.id } : {}),
    resourceType: seed.resourceType,
    ...(seed.resource !== undefined ? { resource: seed.resource } : {}),
    relation: seed.relation,
    actorId: seed.actorId,
    effect: seed.effect,
  };
}

export function reversibilityPolicySeedInput(seed: DomainReversibilityPolicySeed): UpsertReversibilityPolicyInput {
  return {
    name: seed.name,
    ...(seed.active !== undefined ? { active: seed.active } : {}),
    ...(seed.defaultTierByEffect !== undefined ? { defaultTierByEffect: seed.defaultTierByEffect } : {}),
    rules: seed.rules as unknown as readonly ReversibilityRule[],
    ...(seed.labelTierMap !== undefined ? { labelTierMap: seed.labelTierMap } : {}),
    ...(seed.unknownLabelTier !== undefined ? { unknownLabelTier: seed.unknownLabelTier } : {}),
    ...(seed.requireTrustedEvidenceTiers !== undefined
      ? { requireTrustedEvidenceTiers: seed.requireTrustedEvidenceTiers }
      : {}),
    ...(seed.requiredTraceToolsForCleanup !== undefined
      ? { requiredTraceToolsForCleanup: seed.requiredTraceToolsForCleanup }
      : {}),
    ...(seed.evidenceScope !== undefined ? { evidenceScope: seed.evidenceScope } : {}),
    ...(seed.evidenceTools !== undefined ? { evidenceTools: seed.evidenceTools } : {}),
    ...(seed.appliesToTools !== undefined ? { appliesToTools: seed.appliesToTools } : {}),
  };
}

export function standingSealSeedInput(seed: DomainStandingSealSeed): IssueStandingSealInput {
  return {
    id: seed.id,
    workKind: seed.workKind,
    ...(seed.policyVersion !== undefined ? { policyVersion: seed.policyVersion } : {}),
    tools: seed.tools,
    ...(seed.effects !== undefined ? { effects: seed.effects } : {}),
  };
}

export function grantSeedInput(seed: DomainGrantSeed): IssueGrantInput {
  return {
    id: seed.id,
    ...(seed.policyVersion !== undefined ? { policyVersion: seed.policyVersion } : {}),
    ...(seed.actorId !== undefined ? { actorId: seed.actorId } : {}),
    ...(seed.goalId !== undefined ? { goalId: seed.goalId } : {}),
    ...(seed.goalRevision !== undefined ? { goalRevision: seed.goalRevision } : {}),
    ...(seed.paramsHash !== undefined ? { paramsHash: seed.paramsHash } : {}),
    ...(seed.opKey !== undefined ? { opKey: seed.opKey } : {}),
    ...(seed.taskId !== undefined ? { taskId: seed.taskId } : {}),
    tools: seed.tools,
    ...(seed.effects !== undefined ? { effects: seed.effects } : {}),
    ...(seed.maxUses !== undefined ? { maxUses: seed.maxUses } : {}),
    ...(seed.expiresAtMs !== undefined ? { expiresAtMs: seed.expiresAtMs } : {}),
  };
}
