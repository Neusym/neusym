import { DIAGNOSTICS_PORT, type DiagnosticsPort } from '@nsym/contract-diagnostics';
import { EXECUTOR_PORT, type ExecutorPort } from '@nsym/contract-executor';
import { POLICY_PORT, type PolicyPort } from '@nsym/contract-policy';
import type { Kernel } from '@nsym/kernel';
import type { ResolvedDomainSeeds } from '@nsym/loader';
import { stableJson, type RuntimeContext } from '@nsym/sdk';

export interface AppliedDomainSeeds {
  readonly agentDefsRegistered: number;
  readonly agentDefsActivated: number;
  readonly defectDefinitionsRegistered: number;
  readonly policyRulesAdded: number;
}

export function hasDomainSeeds(seeds: ResolvedDomainSeeds): boolean {
  return (
    seeds.agentDefs.length > 0 ||
    seeds.defectDefinitions.length > 0 ||
    seeds.policyRules.length > 0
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
    throw new Error(`Declarative domain.seeds.defectDefinitions requires port "${DIAGNOSTICS_PORT}", which has no provider.`);
  }
  if (seeds.policyRules.length > 0 && !hasPort(POLICY_PORT)) {
    throw new Error(`Declarative domain.seeds.policyRules requires port "${POLICY_PORT}", which has no provider.`);
  }
}

/**
 * Applies declarative domain bootstrap seeds idempotently for `ctx.tenantId`:
 * - Agent definitions are registered only when no existing version matches the same spec, and
 *   activated only when no active pointer exists yet for that name (never overriding a promoted release).
 * - Defect definitions are registered only when absent.
 * - Policy rules are added only when no active rule with the same id or tuple exists.
 */
export async function applyDomainSeeds(
  kernel: Kernel,
  ctx: RuntimeContext,
  seeds: ResolvedDomainSeeds
): Promise<AppliedDomainSeeds> {
  let agentDefsRegistered = 0;
  let agentDefsActivated = 0;
  let defectDefinitionsRegistered = 0;
  let policyRulesAdded = 0;

  if (seeds.agentDefs.length > 0) {
    const executor = kernel.getPort<ExecutorPort>(EXECUTOR_PORT);
    if (!executor?.registerAgentDef || !executor.listAgentDefs || !executor.getActiveAgentDef || !executor.setActiveAgentDef) {
      throw new Error(
        `Declarative domain.seeds.agentDefs requires an "${EXECUTOR_PORT}" provider supporting agent definitions.`
      );
    }
    for (const seed of seeds.agentDefs) {
      const existing = await executor.listAgentDefs(ctx, seed.name);
      const sortedAllowlist = seed.toolAllowlist ? [...new Set(seed.toolAllowlist)].sort() : undefined;
      let match = existing.find(
        (d) =>
          d.instructions === seed.instructions &&
          d.model === seed.model &&
          d.maxSteps === seed.maxSteps &&
          d.temperature === seed.temperature &&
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
        });
        agentDefsRegistered++;
      }
      if (seed.activate !== false) {
        const activeNamed = await executor.getActiveAgentDef(ctx, seed.name);
        if (!activeNamed) {
          const activeDefault = await executor.getActiveAgentDef(ctx);
          await executor.setActiveAgentDef(ctx, {
            agentDefId: match.id,
            setAsDefault: seed.name === 'default' || activeDefault === undefined,
          });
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

  return {
    agentDefsRegistered,
    agentDefsActivated,
    defectDefinitionsRegistered,
    policyRulesAdded,
  };
}
