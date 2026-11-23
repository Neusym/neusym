import assert from 'node:assert/strict';
import type { ActionEffectKind, EventContract, PortContract, RuntimeContext } from '@nsym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const GRANTS_PORT = 'grants@1' as const;

export const GRANTS_CONTRACT: PortContract = {
  port: GRANTS_PORT,
  kind: 'kit',
  capabilities: contractJson.capabilities,
  description: contractJson.description,
};

export const EVENT_GRANT_ISSUED = 'grant.issued' as const;
export const EVENT_GRANT_REVOKED = 'grant.revoked' as const;

export const GRANTS_EVENTS: readonly EventContract[] = contractJson.events as readonly EventContract[];

export type GrantStatus = 'active' | 'revoked';

export interface GrantRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly version: number;
  readonly policyVersion: string;
  readonly status: GrantStatus;
  readonly actorId?: string;
  readonly goalId?: string;
  readonly goalRevision?: number;
  /** Optional parameter-binding digest (SHA-256 of `{ toolName, args }`) for bound commit grants. */
  readonly paramsHash?: string;
  /** Optional operation-key binding for bound commit grants. */
  readonly opKey?: string;
  /** Optional task binding: a grant issued for one task's call is never spent by another task. */
  readonly taskId?: string;
  /** Tool names authorized by this grant, or `['*']` for any tool. */
  readonly tools: readonly string[];
  readonly effects: readonly ActionEffectKind[];
  readonly maxUses?: number;
  readonly usedCount: number;
  readonly expiresAtMs?: number;
  readonly revokedReason?: string;
  readonly revokedAt?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface IssueGrantInput {
  id?: string;
  policyVersion?: string;
  actorId?: string;
  goalId?: string;
  goalRevision?: number;
  paramsHash?: string;
  opKey?: string;
  taskId?: string;
  tools: readonly string[];
  effects?: readonly ActionEffectKind[];
  maxUses?: number;
  expiresAtMs?: number;
}

export interface StandingSealRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly workKind: string;
  readonly policyVersion: string;
  readonly tools: readonly string[];
  readonly effects: readonly ActionEffectKind[];
  readonly active: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface IssueStandingSealInput {
  id?: string;
  workKind: string;
  policyVersion?: string;
  tools: readonly string[];
  effects?: readonly ActionEffectKind[];
}

export interface GrantIssuedPayload {
  readonly grantId: string;
  readonly policyVersion: string;
  readonly version: number;
  readonly goalId?: string;
  readonly goalRevision?: number;
  readonly tools: readonly string[];
  readonly effects: readonly ActionEffectKind[];
}

export interface GrantRevokedPayload {
  readonly grantId: string;
  readonly policyVersion: string;
  readonly version: number;
  readonly reason?: string;
  readonly goalId?: string;
}

export interface GrantsPort {
  issueGrant(ctx: RuntimeContext, input: IssueGrantInput): Promise<GrantRecord>;
  revokeGrant(ctx: RuntimeContext, grantId: string, reason?: string): Promise<GrantRecord>;
  getGrant(ctx: RuntimeContext, grantId: string): Promise<GrantRecord | undefined>;
  listGrants(ctx: RuntimeContext, filter?: { goalId?: string; status?: GrantStatus }): Promise<readonly GrantRecord[]>;
  issueStandingSeal(ctx: RuntimeContext, input: IssueStandingSealInput): Promise<StandingSealRecord>;
  revokeStandingSeal(ctx: RuntimeContext, sealId: string): Promise<StandingSealRecord>;
}

export interface GrantsContractFixture {
  grants: GrantsPort;
  ctx: RuntimeContext;
  otherTenantCtx: RuntimeContext;
  cleanup?: () => Promise<void> | void;
}

export interface GrantsContractCase {
  name: string;
  run(): Promise<void>;
}

export function buildGrantsContractCases(
  createFixture: () => Promise<GrantsContractFixture> | GrantsContractFixture
): readonly GrantsContractCase[] {
  return [
    {
      name: 'issues active versioned grants with policyVersion and tenant isolation',
      run: async () => {
        const fixture = await createFixture();
        try {
          const g = await fixture.grants.issueGrant(fixture.ctx, {
            policyVersion: 'pol-2026.1',
            tools: ['crm.update'],
            effects: ['execute'],
            goalId: 'goal-1',
            goalRevision: 1,
          });
          assert.equal(g.status, 'active');
          assert.equal(g.version, 1);
          assert.equal(g.policyVersion, 'pol-2026.1');
          assert.equal(g.usedCount, 0);

          const loaded = await fixture.grants.getGrant(fixture.ctx, g.id);
          assert.deepEqual(loaded, g);
          assert.equal(await fixture.grants.getGrant(fixture.otherTenantCtx, g.id), undefined);
        } finally {
          await fixture.cleanup?.();
        }
      },
    },
    {
      name: 'revokes grants monotonically and preserves policyVersion and reason',
      run: async () => {
        const fixture = await createFixture();
        try {
          const issued = await fixture.grants.issueGrant(fixture.ctx, {
            policyVersion: 'pol-v2',
            tools: ['crm.update'],
            effects: ['execute'],
          });
          const revoked = await fixture.grants.revokeGrant(fixture.ctx, issued.id, 'operator revoked');
          assert.equal(revoked.status, 'revoked');
          assert.equal(revoked.version, 2);
          assert.equal(revoked.policyVersion, 'pol-v2');
          assert.equal(revoked.revokedReason, 'operator revoked');

          const activeOnly = await fixture.grants.listGrants(fixture.ctx, { status: 'active' });
          assert.equal(activeOnly.length, 0);
          const revokedOnly = await fixture.grants.listGrants(fixture.ctx, { status: 'revoked' });
          assert.deepEqual(
            revokedOnly.map((r) => r.id),
            [issued.id]
          );
        } finally {
          await fixture.cleanup?.();
        }
      },
    },
  ];
}
