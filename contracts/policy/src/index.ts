import assert from 'node:assert/strict';
import type {
  CompositionDiagnostic,
  CompositionRule,
  PortContract,
  RuntimeContext,
} from '@nsym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const POLICY_PORT = 'policy@1' as const;

const MEMORY_PORT = 'memory@1';
const RETRIEVAL_PORT = 'retrieval@1';

/**
 * Z13 — The policy@1 provider must never read candidate memory or retrieval hits when deciding
 * access/action authorization (`allowCandidateClaims` cannot be enabled and `memory@1`/`retrieval@1`
 * cannot appear in its requires/optional).
 */
export const Z13_POLICY_FORBIDS_CANDIDATE_CLAIMS: CompositionRule = {
  id: 'Z13',
  description:
    'Policy-engine (policy@1) cannot enable allowCandidateClaims or depend on memory@1 / retrieval@1.',
  check(plan) {
    const provider = plan.portProviders.get(POLICY_PORT);
    if (!provider) return [];
    const diags: CompositionDiagnostic[] = [];

    for (const kit of plan.kits) {
      if (!kit.provides.includes(POLICY_PORT)) continue;
      const cfg = plan.resolvedKitConfigs.get(kit.id);
      if (cfg?.allowCandidateClaims === true) {
        diags.push({
          rule: 'Z13',
          severity: 'error',
          subject: kit.id,
          message: `Policy kit "${kit.id}" cannot enable allowCandidateClaims=true (Z13).`,
        });
      }
      if (kit.requires.includes(MEMORY_PORT) || kit.optional.includes(MEMORY_PORT)) {
        diags.push({
          rule: 'Z13',
          severity: 'error',
          subject: kit.id,
          message: `Policy kit "${kit.id}" cannot depend on "${MEMORY_PORT}" (Z13).`,
        });
      }
      if (kit.requires.includes(RETRIEVAL_PORT) || kit.optional.includes(RETRIEVAL_PORT)) {
        diags.push({
          rule: 'Z13',
          severity: 'error',
          subject: kit.id,
          message: `Policy kit "${kit.id}" cannot depend on "${RETRIEVAL_PORT}" (Z13).`,
        });
      }
    }

    return diags;
  },
};

/**
 * Z14 — No guard stage in the workspace may depend on learned/candidate memory (`memory@1`).
 */
export const Z14_NO_MEMORY_IN_GUARDS: CompositionRule = {
  id: 'Z14',
  description:
    'Learned/candidate memory claims (memory@1) must never reach or influence any guard stage.',
  check(plan) {
    const diags: CompositionDiagnostic[] = [];
    for (const kit of plan.kits) {
      const cfg = plan.resolvedKitConfigs.get(kit.id);
      const hasGuard = kit.contributes.some((c) => c.kind === 'guard');
      if (hasGuard) {
        if (kit.provides.includes(MEMORY_PORT)) {
          diags.push({
            rule: 'Z14',
            severity: 'error',
            subject: kit.id,
            message: `Kit "${kit.id}" provides ${MEMORY_PORT} and also contributes a guard stage, violating Z14 guard isolation.`,
          });
        }
        if (kit.requires.includes(MEMORY_PORT) || kit.optional.includes(MEMORY_PORT)) {
          diags.push({
            rule: 'Z14',
            severity: 'error',
            subject: kit.id,
            message: `Guard-contributing kit "${kit.id}" declares "${MEMORY_PORT}" in requires/optional; learned memory cannot feed guard decisions (Z14).`,
          });
        }
        if (cfg?.allowCandidateClaims === true) {
          diags.push({
            rule: 'Z14',
            severity: 'error',
            subject: kit.id,
            message: `Guard-contributing kit "${kit.id}" sets allowCandidateClaims=true, which Z14 forbids.`,
          });
        }
      }
    }
    return diags;
  },
};

export const CONTRACT_RULES: readonly CompositionRule[] = [
  Z13_POLICY_FORBIDS_CANDIDATE_CLAIMS,
  Z14_NO_MEMORY_IN_GUARDS,
];

export const POLICY_CONTRACT: PortContract = {
  port: POLICY_PORT,
  kind: 'kit',
  capabilities: contractJson.capabilities,
  rules: CONTRACT_RULES,
  description: contractJson.description,
};

export type PolicyEffect = 'allow' | 'deny';

export interface PolicyRuleRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly resourceType: string;
  readonly resource?: string;
  readonly relation: string;
  readonly actorId: string;
  readonly effect: PolicyEffect;
  readonly active: boolean;
  readonly createdAt: string;
  readonly revokedAt?: string;
}

export interface AddPolicyRuleInput {
  readonly id?: string;
  readonly resourceType: string;
  readonly resource?: string;
  readonly relation: string;
  readonly actorId: string;
  readonly effect: PolicyEffect;
}

export interface PolicyCheckInput {
  readonly actorId?: string;
  readonly resourceType: string;
  readonly resource?: string;
  readonly relation: string;
  readonly candidateClaimContext?: boolean;
}

export interface PolicyDecision {
  readonly allowed: boolean;
  readonly effect: 'allow' | 'deny' | 'abstain';
  readonly code: string;
  readonly reason: string;
  readonly matchedRuleId?: string;
}

export interface PolicyPort {
  addRule(ctx: RuntimeContext, input: AddPolicyRuleInput): Promise<PolicyRuleRecord>;
  revokeRule(ctx: RuntimeContext, ruleId: string): Promise<PolicyRuleRecord | undefined>;
  listRules(
    ctx: RuntimeContext,
    filter?: { readonly resourceType?: string; readonly activeOnly?: boolean }
  ): Promise<readonly PolicyRuleRecord[]>;
  evaluate(ctx: RuntimeContext, input: PolicyCheckInput): Promise<PolicyDecision>;
}

export interface PolicyContractFixture {
  policy: PolicyPort;
  ctx: RuntimeContext;
  cleanup?: () => Promise<void> | void;
}

export type PolicyContractFixtureBuilder = () => Promise<PolicyContractFixture> | PolicyContractFixture;

export interface PolicyContractCase {
  name: string;
  run(): Promise<void>;
}

export function buildPolicyContractCases(
  createFixture: PolicyContractFixtureBuilder
): readonly PolicyContractCase[] {
  const withFixture = async (body: (f: PolicyContractFixture) => Promise<void>): Promise<void> => {
    const fixture = await createFixture();
    try {
      await body(fixture);
    } finally {
      await fixture.cleanup?.();
    }
  };

  return [
    {
      name: 'evaluates ReBAC allow/deny rules with deny precedence, revocation, and candidate-claim refusal',
      run: () =>
        withFixture(async ({ policy, ctx }) => {
          const allowRule = await policy.addRule(ctx, {
            resourceType: 'source',
            resource: 'doc-1',
            relation: 'read',
            actorId: 'alice',
            effect: 'allow',
          });
          assert.equal(allowRule.active, true);

          const allowed = await policy.evaluate(ctx, {
            actorId: 'alice',
            resourceType: 'source',
            resource: 'doc-1',
            relation: 'read',
          });
          assert.equal(allowed.allowed, true);
          assert.equal(allowed.effect, 'allow');

          const denyRule = await policy.addRule(ctx, {
            resourceType: 'source',
            resource: 'doc-1',
            relation: 'read',
            actorId: 'alice',
            effect: 'deny',
          });
          const denied = await policy.evaluate(ctx, {
            actorId: 'alice',
            resourceType: 'source',
            resource: 'doc-1',
            relation: 'read',
          });
          assert.equal(denied.allowed, false);
          assert.equal(denied.effect, 'deny');
          assert.equal(denied.matchedRuleId, denyRule.id);

          await policy.revokeRule(ctx, denyRule.id);
          const restored = await policy.evaluate(ctx, {
            actorId: 'alice',
            resourceType: 'source',
            resource: 'doc-1',
            relation: 'read',
          });
          assert.equal(restored.allowed, true);

          const candidate = await policy.evaluate(ctx, {
            actorId: 'alice',
            resourceType: 'source',
            resource: 'doc-1',
            relation: 'read',
            candidateClaimContext: true,
          });
          assert.equal(candidate.allowed, false);
          assert.equal(candidate.code, 'CANDIDATE_CLAIM_FORBIDDEN');
        }),
    },
  ];
}
