import assert from 'node:assert/strict';
import type { ActionEffectKind, EventContract, PortContract, RuntimeContext } from '@neusym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const GRANTS_PORT = 'grants@1' as const;

export const GRANTS_CONTRACT: PortContract = {
  port: GRANTS_PORT,
  kind: 'kit',
  capabilities: contractJson.capabilities,
  hostMembers: contractJson.hostMembers,
  description: contractJson.description,
};

export const EVENT_GRANT_ISSUED = 'grant.issued' as const;
export const EVENT_GRANT_REVOKED = 'grant.revoked' as const;
/** contract review #5: issuing or revoking a standing seal is on the event log, as a grant is. */
export const EVENT_STANDING_SEAL_CHANGED = 'standing_seal.changed' as const;

/**
 * A standing seal that would cover `commit`: refused. A commit is authorized by a person through a
 * single-use grant an approval issues, never by a standing policy (contract review #5).
 */
export const CODE_STANDING_SEAL_COMMIT_FORBIDDEN = 'STANDING_SEAL_COMMIT_FORBIDDEN' as const;

export const GRANTS_EVENTS: readonly EventContract[] = contractJson.events as readonly EventContract[];

/**
 * A grant's lifecycle. `active` grants can authorize calls. The other three are terminal for
 * authorization: `revoked` (a decision against the actions it covered: they are denied),
 * `spent` (used `maxUses` times; set on the call that uses it up) and `expired` (past
 * `expiresAtMs`; the provider moves such grants out of `active` when it next issues a grant, and
 * never lets one authorize a call meanwhile). A spent or expired grant can still be revoked.
 */
export type GrantStatus = 'active' | 'revoked' | 'spent' | 'expired';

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

/**
 * A tenant-wide standing policy: while active (and the provider enforces seals), it authorizes the
 * listed tools for the listed effects for any work of the tenant, without a per-call grant. It
 * never covers `commit` (`CODE_STANDING_SEAL_COMMIT_FORBIDDEN`).
 */
export interface StandingSealRecord {
  readonly id: string;
  readonly tenantId: string;
  /**
   * What the seal is for, in the operator's words (for example `nightly-report`). A label for the
   * people reading the record and the `standing_seal.changed` event: it does not narrow what the
   * seal covers, which is `tools` x `effects` for the whole tenant.
   */
  readonly workKind: string;
  readonly policyVersion: string;
  readonly tools: readonly string[];
  /** Never contains `commit`. */
  readonly effects: readonly ActionEffectKind[];
  readonly active: boolean;
  readonly createdBy?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface IssueStandingSealInput {
  id?: string;
  /** A label; see `StandingSealRecord.workKind`. */
  workKind: string;
  policyVersion?: string;
  tools: readonly string[];
  /** Default `['execute']`. `commit` is refused. */
  effects?: readonly ActionEffectKind[];
}

/** What `replaceStandingSeal` writes: a seal's whole coverage, under its id. */
export interface ReplaceStandingSealInput extends IssueStandingSealInput {
  id: string;
}

export interface StandingSealChangedPayload {
  readonly sealId: string;
  readonly action: 'issued' | 'replaced' | 'revoked';
  readonly workKind: string;
  readonly policyVersion: string;
  readonly tools: readonly string[];
  readonly effects: readonly ActionEffectKind[];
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
  /**
   * Issues a standing seal over a kind of work. Host only (`hostMembers`): standing authority is an
   * operator's act, as `scopes@1` `grantScope` is, so kits that read grants never get it.
   */
  issueStandingSeal(ctx: RuntimeContext, input: IssueStandingSealInput): Promise<StandingSealRecord>;
  /** Revokes a standing seal. Host only, like `issueStandingSeal`. */
  revokeStandingSeal(ctx: RuntimeContext, sealId: string): Promise<StandingSealRecord>;
  /**
   * Replaces what an active standing seal covers (its label, policy version, tools and effects) under
   * the same id, as one change on the record (`standing_seal.changed` with `replaced`). Host only, like
   * `issueStandingSeal`. A seal that does not exist is refused, and so is a revoked one: revoking is a
   * decision against it, so a revoked seal stays revoked (issue the new coverage under a new id).
   * `commit` is refused as on issue. Optional for providers built before it; callers check for it.
   */
  replaceStandingSeal?(ctx: RuntimeContext, input: ReplaceStandingSealInput): Promise<StandingSealRecord>;
  getStandingSeal?(ctx: RuntimeContext, sealId: string): Promise<StandingSealRecord | undefined>;
  listStandingSeals?(ctx: RuntimeContext, filter?: { activeOnly?: boolean }): Promise<readonly StandingSealRecord[]>;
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

          // Another tenant cannot revoke this tenant's grant.
          const other = await fixture.grants.issueGrant(fixture.ctx, { tools: ['crm.read'], effects: ['read'] });
          await assert.rejects(fixture.grants.revokeGrant(fixture.otherTenantCtx, other.id, 'not yours'));
          assert.equal((await fixture.grants.getGrant(fixture.ctx, other.id))?.status, 'active');
        } finally {
          await fixture.cleanup?.();
        }
      },
    },
    {
      name: 'contract review #5: a standing seal never covers commit, and only its tenant revokes it',
      run: async () => {
        const fixture = await createFixture();
        try {
          await assert.rejects(
            fixture.grants.issueStandingSeal(fixture.ctx, {
              workKind: 'nightly-report',
              tools: ['crm.update', 'bank.pay'],
              effects: ['execute', 'commit'],
            }),
            (err: unknown) => (err as { code?: unknown }).code === CODE_STANDING_SEAL_COMMIT_FORBIDDEN
          );

          const seal = await fixture.grants.issueStandingSeal(fixture.ctx, {
            workKind: 'nightly-report',
            tools: ['crm.update'],
          });
          assert.equal(seal.active, true);
          assert.deepEqual(seal.effects, ['execute']);
          assert.equal(seal.workKind, 'nightly-report');

          await assert.rejects(fixture.grants.revokeStandingSeal(fixture.otherTenantCtx, seal.id));
          const revoked = await fixture.grants.revokeStandingSeal(fixture.ctx, seal.id);
          assert.equal(revoked.active, false);
        } finally {
          await fixture.cleanup?.();
        }
      },
    },
    {
      name: 'replaces an active standing seal under its id, never a revoked or missing one, never to cover commit',
      run: async () => {
        const fixture = await createFixture();
        try {
          const { grants, ctx, otherTenantCtx } = fixture;
          if (!grants.replaceStandingSeal) return;
          const seal = await grants.issueStandingSeal(ctx, { id: 'seal-docs', workKind: 'docs', tools: ['docs.read'] });
          const replaced = await grants.replaceStandingSeal(ctx, {
            id: seal.id,
            workKind: 'docs',
            tools: ['docs.read', 'docs.write'],
            effects: ['read', 'execute'],
          });
          assert.equal(replaced.id, seal.id);
          assert.equal(replaced.active, true);
          assert.deepEqual([...replaced.tools].sort(), ['docs.read', 'docs.write']);
          assert.deepEqual([...replaced.effects].sort(), ['execute', 'read']);
          assert.equal(replaced.createdAt, seal.createdAt);
          if (grants.getStandingSeal) {
            assert.deepEqual((await grants.getStandingSeal(ctx, seal.id))?.tools, replaced.tools);
          }
          await assert.rejects(
            grants.replaceStandingSeal(ctx, { id: seal.id, workKind: 'docs', tools: ['docs.read'], effects: ['commit'] }),
            (err: unknown) => (err as { code?: unknown }).code === CODE_STANDING_SEAL_COMMIT_FORBIDDEN
          );
          await assert.rejects(grants.replaceStandingSeal(ctx, { id: 'seal-none', workKind: 'docs', tools: ['docs.read'] }));
          await assert.rejects(
            grants.replaceStandingSeal(otherTenantCtx, { id: seal.id, workKind: 'docs', tools: ['docs.read'] })
          );
          await grants.revokeStandingSeal(ctx, seal.id);
          await assert.rejects(grants.replaceStandingSeal(ctx, { id: seal.id, workKind: 'docs', tools: ['docs.read'] }));
          if (grants.getStandingSeal) {
            assert.equal((await grants.getStandingSeal(ctx, seal.id))?.active, false);
          }
        } finally {
          await fixture.cleanup?.();
        }
      },
    },
  ];
}
