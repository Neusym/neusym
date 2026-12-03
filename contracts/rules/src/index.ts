import assert from 'node:assert/strict';
import type { EventContract, PortContract, RuntimeContext } from '@neusym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const RULES_PORT = 'rules@1' as const;
export const EVENT_RULES_CHANGED = 'rules.changed' as const;

export const RULES_EVENTS: readonly EventContract[] = (contractJson.events ?? []) as readonly EventContract[];

export interface RulesChangedPayload {
  readonly tableId: string;
  readonly name: string;
  readonly domain: string;
  readonly version: number;
  readonly action: 'registered' | 'activated' | 'deactivated';
}

export const RULES_CONTRACT: PortContract = {
  port: RULES_PORT,
  kind: 'kit',
  capabilities: contractJson.capabilities,
  description: contractJson.description,
};

export interface DeclarativeRuleCondition {
  readonly source?: string;
  readonly actorId?: string;
  readonly actorIn?: readonly string[];
  readonly promptIncludes?: string;
  readonly promptExcludes?: string;
  readonly toolName?: string;
  readonly effect?: string;
  readonly goalId?: string;
  /** Supports top-level keys and dotted paths (e.g. `"contract.jurisdiction"`). */
  readonly argEquals?: Readonly<Record<string, unknown>>;
  readonly argGt?: Readonly<Record<string, number>>;
  readonly argGte?: Readonly<Record<string, number>>;
  readonly argLt?: Readonly<Record<string, number>>;
  readonly argLte?: Readonly<Record<string, number>>;
  readonly argIn?: Readonly<Record<string, readonly unknown[]>>;
  readonly argNotIn?: Readonly<Record<string, readonly unknown[]>>;
  readonly argMissing?: readonly string[];
  readonly outputIncludes?: string;
  readonly outputMissing?: string;
  readonly minEvidenceIds?: number;
  readonly all?: readonly DeclarativeRuleCondition[];
  readonly any?: readonly DeclarativeRuleCondition[];
  readonly not?: DeclarativeRuleCondition;
}

export interface DeclarativeRule {
  readonly id: string;
  readonly point: string;
  readonly decision: 'deny' | 'require_approval';
  readonly code: string;
  readonly reason: string;
  readonly when?: DeclarativeRuleCondition;
}

export interface DeclarativeRuleTable {
  readonly id: string;
  readonly domain: string;
  readonly rules: readonly DeclarativeRule[];
}

export interface RuleTableVersionRecord {
  readonly id: string;
  readonly name: string;
  readonly domain: string;
  readonly version: number;
  readonly rules: readonly DeclarativeRule[];
  readonly specHash: string;
  readonly createdAt: string;
  readonly createdBy?: string;
}

export interface RegisterRuleTableInput {
  readonly name: string;
  readonly domain: string;
  readonly rules: readonly DeclarativeRule[];
}

export interface ActivateRuleTableInput {
  readonly ruleTableVersionId: string;
  readonly releaseId?: string;
}

export interface ActiveRuleTablePointer {
  readonly name: string;
  readonly ruleTableVersionId: string;
  readonly version: number;
  readonly releaseId?: string;
  readonly activatedAt: string;
  readonly activatedBy?: string;
}

export interface RulesPort {
  registerRuleTable(ctx: RuntimeContext, input: RegisterRuleTableInput): Promise<RuleTableVersionRecord>;
  getRuleTable(ctx: RuntimeContext, ruleTableVersionId: string): Promise<RuleTableVersionRecord | undefined>;
  listRuleTables(ctx: RuntimeContext, name?: string): Promise<readonly RuleTableVersionRecord[]>;
  setActiveRuleTable(ctx: RuntimeContext, input: ActivateRuleTableInput): Promise<ActiveRuleTablePointer>;
  getActiveRuleTable(ctx: RuntimeContext, name: string): Promise<ActiveRuleTablePointer | undefined>;
  listActiveRuleTables(ctx: RuntimeContext): Promise<readonly RuleTableVersionRecord[]>;
  /**
   * Switches the tenant's active version of `name` off, so none of its rules are enforced any more.
   * Returns the pointer that was removed, or `undefined` when nothing was active (no event then).
   * A static table of the same name from kit config is not tenant state and applies again.
   */
  deactivateRuleTable?(ctx: RuntimeContext, name: string): Promise<ActiveRuleTablePointer | undefined>;
  /**
   * Binds an inactive candidate rule table version for shadow-mode evaluation under `ctx.traceId`
   * without mutating the live active pointer. Pass `undefined` to clear. Ignored in live mode.
   * Candidates of several tables may be bound for one trace; a provider may refuse a second version
   * of a table already bound there, and should keep bindings where every process sharing the store
   * sees them.
   */
  setShadowRuleTableOverride?(ctx: RuntimeContext, ruleTableVersionId: string | undefined): Promise<void>;
}

export interface RulesContractFixture {
  rules: RulesPort;
  ctx: RuntimeContext;
  otherTenantCtx: RuntimeContext;
  cleanup?: () => Promise<void> | void;
}

export type RulesContractFixtureBuilder = () => Promise<RulesContractFixture> | RulesContractFixture;

export interface RulesContractCase {
  name: string;
  run(): Promise<void>;
}

export function buildRulesContractCases(
  createFixture: RulesContractFixtureBuilder
): readonly RulesContractCase[] {
  const withFixture = async (body: (f: RulesContractFixture) => Promise<void>): Promise<void> => {
    const fixture = await createFixture();
    try {
      await body(fixture);
    } finally {
      await fixture.cleanup?.();
    }
  };

  return [
    {
      name: 'versions rule tables monotonically, validates conditions, activates pointers, and isolates tenants',
      run: () =>
        withFixture(async ({ rules, ctx, otherTenantCtx }) => {
          const v1 = await rules.registerRuleTable(ctx, {
            name: 'payout-limits',
            domain: 'finance',
            rules: [
              {
                id: 'high-payout',
                point: 'action.authorize',
                decision: 'require_approval',
                code: 'HIGH_PAYOUT',
                reason: 'Payouts over 1000 require approval.',
                when: { toolName: 'payout', argGt: { amount: 1000 } },
              },
            ],
          });
          const v2 = await rules.registerRuleTable(ctx, {
            name: 'payout-limits',
            domain: 'finance',
            rules: [
              {
                id: 'high-payout',
                point: 'action.authorize',
                decision: 'deny',
                code: 'MAX_PAYOUT',
                reason: 'Payouts over 5000 are denied.',
                when: { toolName: 'payout', argGt: { amount: 5000 } },
              },
            ],
          });
          assert.equal(v1.version, 1);
          assert.equal(v2.version, 2);
          assert.notEqual(v1.specHash, v2.specHash);

          const active = await rules.setActiveRuleTable(ctx, { ruleTableVersionId: v2.id, releaseId: 'rel:payout:v2' });
          assert.equal(active.ruleTableVersionId, v2.id);
          assert.equal((await rules.getActiveRuleTable(ctx, 'payout-limits'))?.ruleTableVersionId, v2.id);
          assert.deepEqual((await rules.listActiveRuleTables(ctx)).map((t) => t.id), [v2.id]);

          // Invalid condition rejected
          await assert.rejects(() =>
            rules.registerRuleTable(ctx, {
              name: 'bad-table',
              domain: 'finance',
              rules: [
                {
                  id: 'bad',
                  point: 'action.authorize',
                  decision: 'deny',
                  code: 'BAD',
                  reason: 'bad',
                  when: { unknownKey: true } as unknown as DeclarativeRuleCondition,
                },
              ],
            })
          );

          // Tenant isolation
          assert.equal(await rules.getRuleTable(otherTenantCtx, v2.id), undefined);
          assert.equal(await rules.getActiveRuleTable(otherTenantCtx, 'payout-limits'), undefined);
          await assert.rejects(() => rules.setActiveRuleTable(otherTenantCtx, { ruleTableVersionId: v1.id }));
        }),
    },
  ];
}
