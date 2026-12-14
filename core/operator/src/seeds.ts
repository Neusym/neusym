import { BUDGET_PORT, type BudgetPort } from '@neusym/contract-budget';
import { CONSTRAINTS_PORT, type ConstraintEntry, type ConstraintsPort } from '@neusym/contract-constraints';
import { DIAGNOSTICS_PORT, type DiagnosticsPort } from '@neusym/contract-diagnostics';
import {
  CODE_EVAL_SUITE_NOT_TRIAL,
  EVALS_PORT,
  type CreateTrialCaseInput,
  type EvalsPort,
} from '@neusym/contract-evals';
import { EXECUTOR_PORT, type ExecutorPort } from '@neusym/contract-executor';
import {
  CODE_STANDING_SEAL_COMMIT_FORBIDDEN,
  GRANTS_PORT,
  type GrantsPort,
} from '@neusym/contract-grants';
import { MODEL_ROUTER_PORT, type ModelRouterPort } from '@neusym/contract-model-router';
import { POLICY_PORT, type PolicyPort } from '@neusym/contract-policy';
import {
  CODE_EVAL_GATE_REQUIRED,
  RELEASES_PORT,
  type ReleasesPort,
} from '@neusym/contract-releases';
import {
  REVERSIBILITY_PORT,
  type ReversibilityPort,
  type ReversibilityRule,
} from '@neusym/contract-reversibility';
import { RULES_PORT, type DeclarativeRule, type RulesPort } from '@neusym/contract-rules';
import { SCOPES_PORT, type ScopesPort } from '@neusym/contract-scopes';
import { SECRETS_PORT, type SecretsPort } from '@neusym/contract-secrets';
import { SKILLS_PORT, type SkillsPort } from '@neusym/contract-skills';
import type { Kernel } from '@neusym/kernel';
import type { ResolvedDomainSeeds } from '@neusym/loader';
import { stableJson, type RuntimeContext } from '@neusym/sdk';

export interface AppliedDomainSeeds {
  readonly agentDefsRegistered: number;
  readonly agentDefsActivated: number;
  readonly defectDefinitionsRegistered: number;
  readonly policyRulesAdded: number;
  readonly versionedSkillsRegistered: number;
  readonly versionedSkillsActivated: number;
  readonly versionedRuleTablesRegistered: number;
  readonly versionedRuleTablesActivated: number;
  readonly versionedModelRoutesRegistered: number;
  readonly versionedModelRoutesActivated: number;
  readonly versionedConstraintSetsRegistered: number;
  readonly versionedConstraintSetsActivated: number;
  readonly reversibilityPoliciesCreated: number;
  readonly budgetScopesCreated: number;
  readonly standingSealsIssued: number;
  readonly grantsIssued: number;
  readonly actorScopesGranted: number;
  /** Every declared credential ref, registered on every apply: the declaration is what a target leases. */
  readonly credentialRefsRegistered: number;
  readonly trialSuitesConfigured: number;
  readonly trialCasesCreated: number;
  /** Declared cases a locked suite does not hold: a locked suite takes no new case, so they are left out. */
  readonly trialCasesSkippedLocked: number;
}

/** What `applyDomainSeeds` uses of a kernel. */
export type SeedsKernel = Pick<Kernel, 'getPort'>;

export function hasDomainSeeds(seeds: ResolvedDomainSeeds): boolean {
  return (
    seeds.agentDefs.length > 0 ||
    seeds.defectDefinitions.length > 0 ||
    seeds.policyRules.length > 0 ||
    seeds.versionedSkills.length > 0 ||
    seeds.versionedRuleTables.length > 0 ||
    seeds.versionedModelRoutes.length > 0 ||
    seeds.versionedConstraintSets.length > 0 ||
    seeds.reversibilityPolicies.length > 0 ||
    seeds.budgetScopes.length > 0 ||
    seeds.standingSeals.length > 0 ||
    seeds.grants.length > 0 ||
    seeds.actorScopes.length > 0 ||
    seeds.credentialRefs.length > 0 ||
    seeds.trialSuites.length > 0
  );
}

/** Verifies at plan time that ports needed by declared domain seeds are provided by the workspace. */
export function assertSeedPortsAvailable(
  portProviders: ReadonlyMap<string, unknown> | ReadonlySet<string>,
  seeds: ResolvedDomainSeeds
): void {
  const hasPort = (port: string): boolean =>
    portProviders instanceof Set
      ? portProviders.has(port)
      : (portProviders as ReadonlyMap<string, unknown>).has(port);
  if (seeds.agentDefs.length > 0 && !hasPort(EXECUTOR_PORT)) {
    throw new Error(`Declarative domain.seeds.agentDefs requires port "${EXECUTOR_PORT}", which has no provider.`);
  }
  if (seeds.defectDefinitions.length > 0 && !hasPort(DIAGNOSTICS_PORT)) {
    throw new Error(
      `Declarative domain.seeds.defectDefinitions requires port "${DIAGNOSTICS_PORT}", which has no provider.`
    );
  }
  if (seeds.policyRules.length > 0 && !hasPort(POLICY_PORT)) {
    throw new Error(`Declarative domain.seeds.policyRules requires port "${POLICY_PORT}", which has no provider.`);
  }
  if (seeds.versionedSkills.length > 0 && !hasPort(SKILLS_PORT)) {
    throw new Error(`Declarative domain.seeds.versionedSkills requires port "${SKILLS_PORT}", which has no provider.`);
  }
  if (seeds.versionedRuleTables.length > 0 && !hasPort(RULES_PORT)) {
    throw new Error(
      `Declarative domain.seeds.versionedRuleTables requires port "${RULES_PORT}", which has no provider.`
    );
  }
  if (seeds.versionedModelRoutes.length > 0 && !hasPort(MODEL_ROUTER_PORT)) {
    throw new Error(
      `Declarative domain.seeds.versionedModelRoutes requires port "${MODEL_ROUTER_PORT}", which has no provider.`
    );
  }
  if (seeds.versionedConstraintSets.length > 0 && !hasPort(CONSTRAINTS_PORT)) {
    throw new Error(
      `Declarative domain.seeds.versionedConstraintSets requires port "${CONSTRAINTS_PORT}", which has no provider.`
    );
  }
  if (seeds.reversibilityPolicies.length > 0 && !hasPort(REVERSIBILITY_PORT)) {
    throw new Error(
      `Declarative domain.seeds.reversibilityPolicies requires port "${REVERSIBILITY_PORT}", which has no provider.`
    );
  }
  if (seeds.budgetScopes.length > 0 && !hasPort(BUDGET_PORT)) {
    throw new Error(`Declarative domain.seeds.budgetScopes requires port "${BUDGET_PORT}", which has no provider.`);
  }
  if ((seeds.standingSeals.length > 0 || seeds.grants.length > 0) && !hasPort(GRANTS_PORT)) {
    throw new Error(
      `Declarative domain.seeds.standingSeals/grants requires port "${GRANTS_PORT}", which has no provider.`
    );
  }
  if (seeds.actorScopes.length > 0 && !hasPort(SCOPES_PORT)) {
    throw new Error(`Declarative domain.seeds.actorScopes requires port "${SCOPES_PORT}", which has no provider.`);
  }
  if (seeds.credentialRefs.length > 0 && !hasPort(SECRETS_PORT)) {
    throw new Error(`Declarative domain.seeds.credentialRefs requires port "${SECRETS_PORT}", which has no provider.`);
  }
  if (seeds.trialSuites.length > 0 && !hasPort(EVALS_PORT)) {
    throw new Error(`Declarative domain.seeds.trialSuites requires port "${EVALS_PORT}", which has no provider.`);
  }
}

/**
 * Applies declarative domain bootstrap seeds idempotently for `ctx.tenantId`:
 * - Agent definitions, versioned skills, versioned rule tables, and versioned model routes are
 *   registered only when no existing version matches the same spec, and activated only when no
 *   active pointer exists yet for that name (never overriding a promoted release).
 * - Defect definitions are registered only when absent.
 * - Policy rules are added only when no active rule with the same id or tuple exists.
 * - Budget scopes are created only when absent (never resetting spent usage on restart).
 * - Standing seals (never covering `commit`) and grants are issued only when their id is absent.
 * - Actor scopes are granted only when their id does not exist (never un-revoking a revoked scope).
 * - Credential refs are passed to `secrets@1` `registerRef` on every apply (it replaces a ref by
 *   id): a ref holds no state of its own, only which vault key a target leases, so the declaration
 *   wins and a changed `vaultKey` takes effect at the next start. `registerRef` writes nothing for
 *   a ref already stored as declared, so an unchanged ref never moves the tenant's refs epoch (which
 *   would make every other process refuse releases until it warmed up again). The secrets kit checks
 *   each key against its `allowedVaultKeys`.
 * - Trial suites are configured only when absent, and a case is created only when its suite holds
 *   no case of that name: a stored case is never rewritten (give a changed case a new name), and a
 *   locked suite takes no new case.
 */
export async function applyDomainSeeds(
  kernel: SeedsKernel,
  ctx: RuntimeContext,
  seeds: ResolvedDomainSeeds
): Promise<AppliedDomainSeeds> {
  let agentDefsRegistered = 0;
  let agentDefsActivated = 0;
  let defectDefinitionsRegistered = 0;
  let policyRulesAdded = 0;
  let versionedSkillsRegistered = 0;
  let versionedSkillsActivated = 0;
  let versionedRuleTablesRegistered = 0;
  let versionedRuleTablesActivated = 0;
  let versionedModelRoutesRegistered = 0;
  let versionedModelRoutesActivated = 0;
  let versionedConstraintSetsRegistered = 0;
  let versionedConstraintSetsActivated = 0;
  let reversibilityPoliciesCreated = 0;
  let budgetScopesCreated = 0;
  let standingSealsIssued = 0;
  let grantsIssued = 0;
  let actorScopesGranted = 0;
  let credentialRefsRegistered = 0;
  let trialSuitesConfigured = 0;
  let trialCasesCreated = 0;
  let trialCasesSkippedLocked = 0;

  if (seeds.agentDefs.length > 0) {
    const executor = kernel.getPort<ExecutorPort>(EXECUTOR_PORT);
    if (
      !executor?.registerAgentDef ||
      !executor.listAgentDefs ||
      !executor.getActiveAgentDef ||
      !executor.setActiveAgentDef
    ) {
      throw new Error(
        `Declarative domain.seeds.agentDefs requires an "${EXECUTOR_PORT}" provider supporting agent definitions.`
      );
    }
    const releases = kernel.getPort<ReleasesPort>(RELEASES_PORT);
    for (const seed of seeds.agentDefs) {
      const existing = await executor.listAgentDefs(ctx, seed.name);
      const sortedAllowlist = seed.toolAllowlist ? [...new Set(seed.toolAllowlist)].sort() : undefined;
      let match = existing.find(
        (d) =>
          d.instructions === seed.instructions &&
          d.model === seed.model &&
          d.maxSteps === seed.maxSteps &&
          d.temperature === seed.temperature &&
          d.effort === seed.effort &&
          stableJson(d.toolAllowlist ?? null) === stableJson(sortedAllowlist ?? null)
      );
      if (!match) {
        match = await executor.registerAgentDef(ctx, {
          name: seed.name,
          instructions: seed.instructions,
          ...(seed.model !== undefined ? { model: seed.model } : {}),
          ...(sortedAllowlist !== undefined ? { toolAllowlist: sortedAllowlist } : {}),
          ...(seed.maxSteps !== undefined ? { maxSteps: seed.maxSteps } : {}),
          ...(seed.temperature !== undefined ? { temperature: seed.temperature } : {}),
          ...(seed.effort !== undefined ? { effort: seed.effort } : {}),
        });
        agentDefsRegistered++;
      }
      if (seed.activate !== false) {
        const activeNamed = await executor.getActiveAgentDef(ctx, seed.name);
        if (!activeNamed) {
          const activeDefault = await executor.getActiveAgentDef(ctx);
          let bootstrappedViaRelease = false;
          // When `releases@1` is bound, bootstrap a baseline release record for the seeded agent
          // definition so the first subsequent promotion records it as `previousReleaseId` and
          // can roll back to it.
          if (releases && /^[A-Za-z0-9._-]{1,64}$/.test(seed.name)) {
            const existingReleases = await releases.listReleases(ctx, { name: seed.name });
            if (existingReleases.length === 0) {
              const candidate = await releases.createCandidate(ctx, {
                name: seed.name,
                agentDefId: match.id,
                description: `Seeded agent definition "${seed.name}"`,
              });
              try {
                await releases.promote(ctx, { releaseId: candidate.id, bootstrap: true });
                bootstrappedViaRelease = true;
              } catch (err) {
                const code = (err as { code?: unknown } | null)?.code;
                if (code !== CODE_EVAL_GATE_REQUIRED) throw err;
              }
            }
          }
          if (!bootstrappedViaRelease) {
            await executor.setActiveAgentDef(ctx, {
              agentDefId: match.id,
              setAsDefault: seed.name === 'default' || activeDefault === undefined,
            });
          } else if (seed.name === 'default' && (await executor.getActiveAgentDef(ctx))?.agentDefId !== match.id) {
            await executor.setActiveAgentDef(ctx, {
              agentDefId: match.id,
              setAsDefault: true,
            });
          }
          agentDefsActivated++;
        }
      }
    }
  }

  if (seeds.defectDefinitions.length > 0) {
    const diagnostics = kernel.getPort<DiagnosticsPort>(DIAGNOSTICS_PORT);
    if (!diagnostics?.registerDefectDefinition || !diagnostics.listDefectDefinitions) {
      throw new Error(
        `Declarative domain.seeds.defectDefinitions requires a "${DIAGNOSTICS_PORT}" provider supporting defect definitions.`
      );
    }
    const existingIds = new Set((await diagnostics.listDefectDefinitions(ctx)).map((d) => d.id));
    for (const seed of seeds.defectDefinitions) {
      if (existingIds.has(seed.id)) continue;
      await diagnostics.registerDefectDefinition(ctx, {
        id: seed.id,
        title: seed.title,
        severity: seed.severity,
        ...(seed.ownerLayer !== undefined ? { ownerLayer: seed.ownerLayer } : {}),
        ...(seed.remediationTarget !== undefined ? { remediationTarget: seed.remediationTarget } : {}),
        ...(seed.description !== undefined ? { description: seed.description } : {}),
      });
      existingIds.add(seed.id);
      defectDefinitionsRegistered++;
    }
  }

  if (seeds.policyRules.length > 0) {
    const policy = kernel.getPort<PolicyPort>(POLICY_PORT);
    if (!policy) {
      throw new Error(`Declarative domain.seeds.policyRules requires a "${POLICY_PORT}" provider.`);
    }
    const existing = await policy.listRules(ctx, { activeOnly: true });
    for (const seed of seeds.policyRules) {
      const exists = existing.some((r) =>
        seed.id !== undefined
          ? r.id === seed.id
          : r.resourceType === seed.resourceType &&
            r.resource === seed.resource &&
            r.relation === seed.relation &&
            r.actorId === seed.actorId &&
            r.effect === seed.effect
      );
      if (exists) continue;
      await policy.addRule(ctx, {
        ...(seed.id !== undefined ? { id: seed.id } : {}),
        resourceType: seed.resourceType,
        ...(seed.resource !== undefined ? { resource: seed.resource } : {}),
        relation: seed.relation,
        actorId: seed.actorId,
        effect: seed.effect,
      });
      policyRulesAdded++;
    }
  }

  if (seeds.versionedSkills.length > 0) {
    const skills = kernel.getPort<SkillsPort>(SKILLS_PORT);
    if (!skills) {
      throw new Error(`Declarative domain.seeds.versionedSkills requires a "${SKILLS_PORT}" provider.`);
    }
    for (const seed of seeds.versionedSkills) {
      const existing = await skills.listSkills(ctx, seed.name);
      // Compare in the form the skills kit stores (trimmed text, de-duplicated non-empty triggers, no
      // empty list), so an unchanged seed never registers a new version on restart.
      const triggers =
        seed.triggers !== undefined ? [...new Set(seed.triggers.map((t) => t.trim()).filter(Boolean))] : [];
      let match = existing.find(
        (s) =>
          s.workKind === seed.workKind.trim() &&
          s.title === seed.title.trim() &&
          s.instructions === seed.instructions &&
          stableJson(s.triggers ?? []) === stableJson(triggers) &&
          stableJson(s.script ?? null) === stableJson(seed.script ?? null)
      );
      if (!match) {
        match = await skills.registerSkill(ctx, {
          name: seed.name,
          workKind: seed.workKind,
          title: seed.title,
          instructions: seed.instructions,
          ...(seed.triggers !== undefined ? { triggers: seed.triggers } : {}),
          ...(seed.script !== undefined ? { script: seed.script } : {}),
        });
        versionedSkillsRegistered++;
      }
      if (seed.activate !== false) {
        const active = await skills.getActiveSkill(ctx, seed.name);
        if (!active) {
          await skills.setActiveSkill(ctx, { skillVersionId: match.id });
          versionedSkillsActivated++;
        }
      }
    }
  }

  if (seeds.versionedRuleTables.length > 0) {
    const rules = kernel.getPort<RulesPort>(RULES_PORT);
    if (!rules) {
      throw new Error(`Declarative domain.seeds.versionedRuleTables requires a "${RULES_PORT}" provider.`);
    }
    for (const seed of seeds.versionedRuleTables) {
      const existing = await rules.listRuleTables(ctx, seed.name);
      let match = existing.find(
        (t) => t.domain === seed.domain.trim() && stableJson(t.rules) === stableJson(seed.rules)
      );
      if (!match) {
        match = await rules.registerRuleTable(ctx, {
          name: seed.name,
          domain: seed.domain,
          rules: seed.rules as unknown as readonly DeclarativeRule[],
        });
        versionedRuleTablesRegistered++;
      }
      if (seed.activate !== false) {
        const active = await rules.getActiveRuleTable(ctx, seed.name);
        if (!active) {
          await rules.setActiveRuleTable(ctx, { ruleTableVersionId: match.id });
          versionedRuleTablesActivated++;
        }
      }
    }
  }

  if (seeds.versionedModelRoutes.length > 0) {
    const router = kernel.getPort<ModelRouterPort>(MODEL_ROUTER_PORT);
    if (
      !router?.registerRouteVersion ||
      !router.listRouteVersions ||
      !router.getActiveRouteVersion ||
      !router.setActiveRouteVersion
    ) {
      throw new Error(
        `Declarative domain.seeds.versionedModelRoutes requires a "${MODEL_ROUTER_PORT}" provider supporting versioned routes.`
      );
    }
    for (const seed of seeds.versionedModelRoutes) {
      const existing = await router.listRouteVersions(ctx, seed.name);
      // The router stores candidates trimmed and de-duplicated in order; compare in that form.
      const candidates = [...new Set(seed.candidates.map((c) => c.trim()).filter(Boolean))];
      let match = existing.find(
        (v) =>
          stableJson(v.rule.candidates) === stableJson(candidates) &&
          v.rule.maxInputUsdPerMillion === seed.maxInputUsdPerMillion &&
          v.rule.maxOutputUsdPerMillion === seed.maxOutputUsdPerMillion &&
          v.rule.requireTools === seed.requireTools &&
          v.rule.requireJsonSchema === seed.requireJsonSchema
      );
      if (!match) {
        match = await router.registerRouteVersion(ctx, {
          name: seed.name,
          candidates: seed.candidates,
          ...(seed.maxInputUsdPerMillion !== undefined ? { maxInputUsdPerMillion: seed.maxInputUsdPerMillion } : {}),
          ...(seed.maxOutputUsdPerMillion !== undefined ? { maxOutputUsdPerMillion: seed.maxOutputUsdPerMillion } : {}),
          ...(seed.requireTools !== undefined ? { requireTools: seed.requireTools } : {}),
          ...(seed.requireJsonSchema !== undefined ? { requireJsonSchema: seed.requireJsonSchema } : {}),
        });
        versionedModelRoutesRegistered++;
      }
      if (seed.activate !== false) {
        const active = await router.getActiveRouteVersion(ctx, seed.name);
        if (!active) {
          await router.setActiveRouteVersion(ctx, { routeVersionId: match.id });
          versionedModelRoutesActivated++;
        }
      }
    }
  }

  if (seeds.versionedConstraintSets.length > 0) {
    const constraints = kernel.getPort<ConstraintsPort>(CONSTRAINTS_PORT);
    if (!constraints) {
      throw new Error(`Declarative domain.seeds.versionedConstraintSets requires a "${CONSTRAINTS_PORT}" provider.`);
    }
    for (const seed of seeds.versionedConstraintSets) {
      const existing = await constraints.listConstraintSets(ctx, seed.name);
      let match = existing.find(
        (c) => (c.domain ?? undefined) === seed.domain && stableJson(c.entries) === stableJson(seed.entries)
      );
      if (!match) {
        match = await constraints.registerConstraintSet(ctx, {
          name: seed.name,
          ...(seed.domain !== undefined ? { domain: seed.domain } : {}),
          entries: seed.entries as unknown as readonly ConstraintEntry[],
        });
        versionedConstraintSetsRegistered++;
      }
      if (seed.activate !== false) {
        const active = await constraints.getActiveConstraintSet(ctx, seed.name);
        if (!active) {
          await constraints.setActiveConstraintSet(ctx, { constraintSetVersionId: match.id });
          versionedConstraintSetsActivated++;
        }
      }
    }
  }

  if (seeds.reversibilityPolicies.length > 0) {
    const reversibility = kernel.getPort<ReversibilityPort>(REVERSIBILITY_PORT);
    if (!reversibility) {
      throw new Error(`Declarative domain.seeds.reversibilityPolicies requires a "${REVERSIBILITY_PORT}" provider.`);
    }
    for (const seed of seeds.reversibilityPolicies) {
      const existing = await reversibility.getPolicy(ctx, seed.name);
      if (existing !== undefined) continue;
      await reversibility.upsertPolicy(ctx, {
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
      });
      reversibilityPoliciesCreated++;
    }
  }

  if (seeds.budgetScopes.length > 0) {
    const budget = kernel.getPort<BudgetPort>(BUDGET_PORT);
    if (!budget) {
      throw new Error(`Declarative domain.seeds.budgetScopes requires a "${BUDGET_PORT}" provider.`);
    }
    for (const seed of seeds.budgetScopes) {
      const existing = await budget.getScopeBudget(ctx, seed.scopeId);
      if (existing !== undefined) continue;
      await budget.setScopeBudget(ctx, seed.scopeId, {
        ...(seed.maxSteps !== undefined ? { maxSteps: seed.maxSteps } : {}),
        ...(seed.maxActions !== undefined ? { maxActions: seed.maxActions } : {}),
        ...(seed.maxCostUsd !== undefined ? { maxCostUsd: seed.maxCostUsd } : {}),
        ...(seed.maxTokens !== undefined ? { maxTokens: seed.maxTokens } : {}),
        ...(seed.maxDurationMs !== undefined ? { maxDurationMs: seed.maxDurationMs } : {}),
      });
      budgetScopesCreated++;
    }
  }

  if (seeds.standingSeals.length > 0 || seeds.grants.length > 0) {
    const grants = kernel.getPort<GrantsPort>(GRANTS_PORT);
    if (!grants) {
      throw new Error(`Declarative domain.seeds.standingSeals/grants requires a "${GRANTS_PORT}" provider.`);
    }

    if (seeds.standingSeals.length > 0) {
      const listedIds =
        !grants.getStandingSeal && grants.listStandingSeals
          ? new Set((await grants.listStandingSeals(ctx)).map((s) => s.id))
          : undefined;
      for (const seed of seeds.standingSeals) {
        if ((seed.effects as readonly string[] | undefined)?.includes('commit')) {
          throw Object.assign(
            new Error(`Standing seal "${seed.id}" cannot cover "commit".`),
            { code: CODE_STANDING_SEAL_COMMIT_FORBIDDEN }
          );
        }
        const existingSeal = grants.getStandingSeal
          ? await grants.getStandingSeal(ctx, seed.id)
          : listedIds?.has(seed.id)
            ? { id: seed.id }
            : undefined;
        if (existingSeal !== undefined) continue;
        await grants.issueStandingSeal(ctx, {
          id: seed.id,
          workKind: seed.workKind,
          ...(seed.policyVersion !== undefined ? { policyVersion: seed.policyVersion } : {}),
          tools: seed.tools,
          ...(seed.effects !== undefined ? { effects: seed.effects } : {}),
        });
        listedIds?.add(seed.id);
        standingSealsIssued++;
      }
    }

    for (const seed of seeds.grants) {
      // Defense in depth for seeds not read through the loader: commit grants come only from approvals.
      if ((seed.effects as readonly string[] | undefined)?.includes('commit')) {
        throw new Error(`Grant seed "${seed.id}" cannot cover "commit"; commit grants are issued only by approvals.`);
      }
      const existing = await grants.getGrant(ctx, seed.id);
      if (existing !== undefined) continue;
      await grants.issueGrant(ctx, {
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
      });
      grantsIssued++;
    }
  }

  if (seeds.actorScopes.length > 0) {
    const scopes = kernel.getPort<ScopesPort>(SCOPES_PORT);
    if (!scopes) {
      throw new Error(`Declarative domain.seeds.actorScopes requires a "${SCOPES_PORT}" provider.`);
    }
    for (const seed of seeds.actorScopes) {
      const actorScopes = await scopes.listActorScopes(ctx, seed.actorId);
      if (actorScopes.some((s) => s.id === seed.id)) continue;
      await scopes.grantScope(ctx, {
        id: seed.id,
        tenantId: ctx.tenantId,
        actorId: seed.actorId,
        ...(seed.allowedProducers !== undefined ? { allowedProducers: seed.allowedProducers } : {}),
      });
      actorScopesGranted++;
    }
  }

  if (seeds.credentialRefs.length > 0) {
    const secrets = kernel.getPort<SecretsPort>(SECRETS_PORT);
    if (!secrets) {
      throw new Error(`Declarative domain.seeds.credentialRefs requires a "${SECRETS_PORT}" provider.`);
    }
    for (const seed of seeds.credentialRefs) {
      await secrets.registerRef(ctx, {
        id: seed.id,
        target: seed.target,
        vaultKey: seed.vaultKey,
        ...(seed.ttlSeconds !== undefined ? { ttlSeconds: seed.ttlSeconds } : {}),
        ...(seed.dynamic !== undefined ? { dynamic: seed.dynamic } : {}),
      });
      credentialRefsRegistered++;
    }
  }

  if (seeds.trialSuites.length > 0) {
    const evals = kernel.getPort<EvalsPort>(EVALS_PORT);
    if (!evals?.configureSuite || !evals.createTrialCase || !evals.listTrialCases) {
      throw new Error(
        `Declarative domain.seeds.trialSuites requires an "${EVALS_PORT}" provider supporting trial suites.`
      );
    }
    const stored = new Map((await evals.listSuites(ctx)).map((s) => [s.suite, s]));
    for (const seed of seeds.trialSuites) {
      const existing = stored.get(seed.suite);
      if (existing !== undefined && existing.kind !== 'trial') {
        throw Object.assign(
          new Error(`Seeded trialSuite "${seed.suite}" already exists as a replay suite and cannot hold trial cases.`),
          { code: CODE_EVAL_SUITE_NOT_TRIAL }
        );
      }
      if (existing === undefined) {
        // Configured before its first case: a suite can only be marked held-out while it is empty.
        await evals.configureSuite(ctx, seed.suite, {
          kind: 'trial',
          ...(seed.heldOut !== undefined ? { heldOut: seed.heldOut } : {}),
          ...(seed.description !== undefined ? { description: seed.description } : {}),
        });
        trialSuitesConfigured++;
      }
      const storedNames = new Set(
        existing !== undefined ? (await evals.listTrialCases(ctx, seed.suite)).map((c) => c.name) : []
      );
      for (const seedCase of seed.cases) {
        if (storedNames.has(seedCase.name)) continue;
        if (existing?.locked === true) {
          trialCasesSkippedLocked++;
          continue;
        }
        const created = await evals.createTrialCase(ctx, seed.suite, {
          name: seedCase.name,
          input: seedCase.input,
          check: seedCase.check,
        } as unknown as CreateTrialCaseInput);
        // The provider redacts secrets out of what it stores. A name it changed would not be found
        // again on the next start, and the case would be created once more each time.
        if (created.name !== seedCase.name) {
          throw new Error(
            `Seeded trial case "${seedCase.name}" in suite "${seed.suite}" was stored under another name (secret redaction); a case name must not contain a secret value.`
          );
        }
        storedNames.add(seedCase.name);
        trialCasesCreated++;
      }
    }
  }

  return {
    agentDefsRegistered,
    agentDefsActivated,
    defectDefinitionsRegistered,
    policyRulesAdded,
    versionedSkillsRegistered,
    versionedSkillsActivated,
    versionedRuleTablesRegistered,
    versionedRuleTablesActivated,
    versionedModelRoutesRegistered,
    versionedModelRoutesActivated,
    versionedConstraintSetsRegistered,
    versionedConstraintSetsActivated,
    reversibilityPoliciesCreated,
    budgetScopesCreated,
    standingSealsIssued,
    grantsIssued,
    actorScopesGranted,
    credentialRefsRegistered,
    trialSuitesConfigured,
    trialCasesCreated,
    trialCasesSkippedLocked,
  };
}
