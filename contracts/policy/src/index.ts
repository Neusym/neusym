import assert from 'node:assert/strict';
import {
  candidateMemoryReach,
  checkNoMemoryInGuards,
  type CompositionDiagnostic,
  type CompositionRule,
  type EventContract,
  type PortContract,
  type RuntimeContext,
} from '@neusym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const POLICY_PORT = 'policy@1' as const;
export const EVENT_POLICY_CHANGED = 'policy.changed' as const;
export const EVENT_POLICY_SHADOW_EVALUATED = 'policy.shadow_evaluated' as const;
export const CODE_POLICY_DUAL_CONTROL_REQUIRED = 'POLICY_DUAL_CONTROL_REQUIRED' as const;
export const CODE_POLICY_RULE_NOT_FOUND = 'POLICY_RULE_NOT_FOUND' as const;

export const POLICY_EVENTS: readonly EventContract[] = (contractJson.events ?? []) as readonly EventContract[];

export interface PolicyChangedPayload {
  readonly ruleId: string;
  /**
   * `revoke_requested`: under the provider's dual control, a first actor asked to revoke an
   * enforced deny rule, which stays in force until a second distinct actor confirms (`revoked`).
   */
  readonly action: 'added' | 'updated' | 'activated' | 'revoke_requested' | 'revoked';
  readonly resourceType: string;
  readonly relation: string;
  readonly actorId: string;
  readonly effect: 'allow' | 'deny';
}

export interface PolicyShadowEvaluatedPayload {
  readonly ruleId: string;
  readonly effect: 'allow' | 'deny';
  readonly resourceType: string;
  readonly resource?: string;
  readonly relation: string;
  readonly actorId?: string;
}

const MEMORY_PORT = 'memory@1';
const RETRIEVAL_PORT = 'retrieval@1';

/**
 * Z13 — The policy@1 provider must never read candidate memory or retrieval hits when deciding
 * access/action authorization: `allowCandidateClaims` cannot be enabled, and it cannot reach
 * `memory@1` or `retrieval@1`, directly or through the providers of the ports it depends on.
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
      // contract review #16: directly or through any provider in between (or one that also
      // provides a candidate-memory port), the way Z14 walks a guard's dependencies.
      for (const [port, via] of candidateMemoryReach(plan, kit)) {
        if (port !== MEMORY_PORT && port !== RETRIEVAL_PORT) continue;
        diags.push({
          rule: 'Z13',
          severity: 'error',
          subject: kit.id,
          message: `Policy kit "${kit.id}" cannot depend on "${port}" (${via}) (Z13).`,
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
    'Learned/candidate memory (memory@1, or retrieval@1 / search-index@1 where candidate claims are indexed) must never reach or influence any guard stage, directly or through another kit.',
  check: checkNoMemoryInGuards,
};

export const CONTRACT_RULES: readonly CompositionRule[] = [
  Z13_POLICY_FORBIDS_CANDIDATE_CLAIMS,
  Z14_NO_MEMORY_IN_GUARDS,
];

export const POLICY_CONTRACT: PortContract = {
  port: POLICY_PORT,
  kind: 'kit',
  capabilities: contractJson.capabilities,
  /**
   * Changing the rules and relation tuples is the host's (an operator, or the workspace's domain
   * seeds): a kit could otherwise grant itself what the policy denies it. Kits read and evaluate.
   */
  hostMembers: contractJson.hostMembers,
  rules: CONTRACT_RULES,
  description: contractJson.description,
};

export type PolicyEffect = 'allow' | 'deny';
export type PolicyRuleMode = 'enforce' | 'shadow' | 'draft';
export type PolicyConditionOp = 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte' | 'in' | 'prefix';

export interface PolicyCondition {
  /** Dotted own-property path against `{ args, ctx, resource, resourceType, relation }`. */
  readonly field: string;
  readonly op: PolicyConditionOp;
  readonly value: string | number | boolean | readonly (string | number | boolean)[];
}

export interface PolicyTupleRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly subject: string;
  readonly relation: string;
  readonly target: string;
  readonly createdAt: string;
  readonly createdBy?: string;
}

export interface AddPolicyTupleInput {
  readonly id?: string;
  readonly subject: string;
  readonly relation: string;
  readonly target: string;
}

export interface PolicyRuleRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly resourceType: string;
  readonly resource?: string;
  readonly relation: string;
  readonly actorId: string;
  readonly effect: PolicyEffect;
  readonly mode?: PolicyRuleMode;
  readonly conditions?: readonly PolicyCondition[];
  readonly active: boolean;
  readonly createdBy?: string;
  readonly activatedBy?: string;
  readonly activatedAt?: string;
  readonly createdAt: string;
  /**
   * Under dual control, the actor who asked to revoke this enforced deny rule (and when): the rule
   * stays in force until a different actor's `revokeRule` completes the revocation.
   */
  readonly revocationRequestedBy?: string;
  readonly revocationRequestedAt?: string;
  /** Set once revoked; a revoked rule is never re-activated, and its id is never reused. */
  readonly revokedAt?: string;
  readonly revokedBy?: string;
}

export interface AddPolicyRuleInput {
  readonly id?: string;
  readonly resourceType: string;
  readonly resource?: string;
  readonly relation: string;
  readonly actorId: string;
  readonly effect: PolicyEffect;
  readonly mode?: PolicyRuleMode;
  readonly conditions?: readonly PolicyCondition[];
}

export interface PolicyCheckInput {
  readonly actorId?: string;
  readonly resourceType: string;
  readonly resource?: string;
  readonly relation: string;
  readonly args?: Readonly<Record<string, unknown>>;
  readonly candidateClaimContext?: boolean;
}

export interface PolicyShadowMatch {
  readonly ruleId: string;
  readonly effect: PolicyEffect;
}

export interface PolicyDecision {
  readonly allowed: boolean;
  readonly effect: 'allow' | 'deny' | 'abstain';
  readonly code: string;
  readonly reason: string;
  readonly matchedRuleId?: string;
  readonly shadowMatches?: readonly PolicyShadowMatch[];
}

export interface PolicyPort {
  /**
   * Adds a rule, or replaces the one with the same id. A revoked rule is never brought back: adding
   * under its id returns the revoked record unchanged (use a new id). Under the provider's dual
   * control, replacing an active enforced deny rule is refused (`POLICY_DUAL_CONTROL_REQUIRED`),
   * since it would lift that protection at once.
   */
  addRule(ctx: RuntimeContext, input: AddPolicyRuleInput): Promise<PolicyRuleRecord>;
  activateRule?(ctx: RuntimeContext, ruleId: string): Promise<PolicyRuleRecord>;
  /**
   * Revokes a rule (`undefined` when this tenant has none by that id). Under the provider's dual
   * control, revoking an active enforced deny rule takes two distinct actors: the first call records
   * `revocationRequestedBy` and returns the rule still active; the same actor asking again is
   * refused (`POLICY_DUAL_CONTROL_REQUIRED`); a different actor's call revokes it.
   */
  revokeRule(ctx: RuntimeContext, ruleId: string): Promise<PolicyRuleRecord | undefined>;
  listRules(
    ctx: RuntimeContext,
    filter?: { readonly resourceType?: string; readonly activeOnly?: boolean }
  ): Promise<readonly PolicyRuleRecord[]>;
  addTuple?(ctx: RuntimeContext, input: AddPolicyTupleInput): Promise<PolicyTupleRecord>;
  removeTuple?(ctx: RuntimeContext, tupleId: string): Promise<boolean>;
  listTuples?(
    ctx: RuntimeContext,
    filter?: { readonly subject?: string; readonly target?: string }
  ): Promise<readonly PolicyTupleRecord[]>;
  evaluate(ctx: RuntimeContext, input: PolicyCheckInput): Promise<PolicyDecision>;
}

export interface PolicyContractFixture {
  policy: PolicyPort;
  ctx: RuntimeContext;
  /** A context for a tenant other than `ctx.tenantId`, sharing the same provider. */
  otherTenantCtx: RuntimeContext;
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
    {
      name: 'review #15: a rule decides only for its own actor, never for another actor in the same tenant',
      run: () =>
        withFixture(async ({ policy, ctx }) => {
          const check = (actorId: string, resource: string) =>
            policy.evaluate(ctx, { actorId, resourceType: 'source', resource, relation: 'read' });
          // What bob gets before anyone has a rule, whatever the provider's default effect is.
          const bobBefore = [await check('bob', 'doc-1'), await check('bob', 'doc-2')];

          const aliceDeny = await policy.addRule(ctx, {
            resourceType: 'source',
            resource: 'doc-1',
            relation: 'read',
            actorId: 'alice',
            effect: 'deny',
          });
          const aliceAllow = await policy.addRule(ctx, {
            resourceType: 'source',
            resource: 'doc-2',
            relation: 'read',
            actorId: 'alice',
            effect: 'allow',
          });
          const aliceDenied = await check('alice', 'doc-1');
          assert.equal(aliceDenied.allowed, false);
          assert.equal(aliceDenied.matchedRuleId, aliceDeny.id);
          const aliceAllowed = await check('alice', 'doc-2');
          assert.equal(aliceAllowed.effect, 'allow');
          assert.equal(aliceAllowed.matchedRuleId, aliceAllow.id);

          // Neither alice's deny nor her allow is bob's: his decisions are exactly what they were.
          assert.deepEqual([await check('bob', 'doc-1'), await check('bob', 'doc-2')], bobBefore);

          // Deny precedence holds within one actor's rules only: bob's deny refuses bob and leaves
          // alice's allow on the same resource standing.
          const bobDeny = await policy.addRule(ctx, {
            resourceType: 'source',
            resource: 'doc-2',
            relation: 'read',
            actorId: 'bob',
            effect: 'deny',
          });
          const bobDenied = await check('bob', 'doc-2');
          assert.equal(bobDenied.allowed, false);
          assert.equal(bobDenied.matchedRuleId, bobDeny.id);
          const aliceStill = await check('alice', 'doc-2');
          assert.equal(aliceStill.allowed, true);
          assert.equal(aliceStill.matchedRuleId, aliceAllow.id);
        }),
    },
    {
      name: 'review #15: rules are per tenant: a rule never decides, lists, or is revoked in another tenant',
      run: () =>
        withFixture(async ({ policy, ctx, otherTenantCtx }) => {
          assert.notEqual(otherTenantCtx.tenantId, ctx.tenantId, 'the fixture must give two different tenants');
          const input: PolicyCheckInput = {
            actorId: 'alice',
            resourceType: 'source',
            resource: 'doc-1',
            relation: 'read',
          };
          // What the other tenant gets before any rule exists, whatever the provider's default is.
          const otherBefore = await policy.evaluate(otherTenantCtx, input);

          const rule = await policy.addRule(ctx, {
            id: 'shared-rule-id',
            resourceType: 'source',
            resource: 'doc-1',
            relation: 'read',
            actorId: 'alice',
            effect: 'deny',
          });
          assert.equal(rule.tenantId, ctx.tenantId);
          assert.equal((await policy.evaluate(ctx, input)).matchedRuleId, rule.id);

          // The same actor, resource and relation in the other tenant: the rule is not there.
          assert.deepEqual(await policy.evaluate(otherTenantCtx, input), otherBefore);
          assert.deepEqual(await policy.listRules(otherTenantCtx), []);
          assert.deepEqual(await policy.listRules(otherTenantCtx, { resourceType: 'source' }), []);
          assert.deepEqual(await policy.listRules(otherTenantCtx, { resourceType: 'source', activeOnly: true }), []);
          // Knowing a rule's id does not let another tenant revoke it.
          assert.equal(await policy.revokeRule(otherTenantCtx, rule.id), undefined);
          assert.equal((await policy.evaluate(ctx, input)).matchedRuleId, rule.id);

          // A rule the other tenant adds under the same id is its own: it neither replaces nor
          // outvotes the first, and each tenant lists only its own.
          const otherRule = await policy.addRule(otherTenantCtx, {
            id: 'shared-rule-id',
            resourceType: 'source',
            resource: 'doc-1',
            relation: 'read',
            actorId: 'alice',
            effect: 'allow',
          });
          assert.equal(otherRule.tenantId, otherTenantCtx.tenantId);
          const otherAllowed = await policy.evaluate(otherTenantCtx, input);
          assert.equal(otherAllowed.allowed, true);
          assert.equal(otherAllowed.effect, 'allow');
          const stillDenied = await policy.evaluate(ctx, input);
          assert.equal(stillDenied.allowed, false);
          assert.equal(stillDenied.effect, 'deny');
          assert.deepEqual(await policy.listRules(ctx), [rule]);
          assert.deepEqual(await policy.listRules(otherTenantCtx, { resourceType: 'source' }), [otherRule]);
        }),
    },
  ];
}
