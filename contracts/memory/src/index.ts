import assert from 'node:assert/strict';
import {
  checkNoMemoryInGuards,
  type CompositionDiagnostic,
  type CompositionRule,
  type EventContract,
  type ExtensionPointContract,
  type PortContract,
  type RuntimeContext,
} from '@neusym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const MEMORY_PORT = 'memory@1' as const;
export const POINT_MEMORY_ADMIT = 'memory.admit' as const;
export const EVENT_MEMORY_CHANGED = 'memory.changed' as const;
/** Error `code` of `verifyClaim` / `invalidateClaim` when no claim has the given id. */
export const MEMORY_CLAIM_NOT_FOUND = 'MEMORY_CLAIM_NOT_FOUND' as const;

/**
 * The `search-index@1` document id a memory@1 provider uses for a claim. Consumers that cache search hits
 * map a `memory.changed` or `derived.invalidated` claim id to the hit they cached with it.
 */
export function memoryIndexDocId(claimId: string): string {
  return `mem:${claimId}`;
}

/**
 * Z14 — Guard & policy isolation from learned/candidate memory:
 * Learned or candidate memory claims (`memory@1`, `episode` / `preference` / `fact` claims) may
 * shape prompts and plans via collectors, but MUST NEVER feed any safety guard decision
 * (`action.authorize`, `output.release`, `task.complete`, `trigger.admit`, `harness.step`,
 * `delegation.spawn`, `package.install`, or any other guard stage).
 */
export const Z14_NO_MEMORY_IN_GUARDS: CompositionRule = {
  id: 'Z14',
  description:
    'Learned/candidate memory (memory@1, or retrieval@1 / search-index@1 where candidate claims are indexed) must never reach or influence any guard stage, directly or through another kit.',
  check: checkNoMemoryInGuards,
};

export const CONTRACT_RULES: readonly CompositionRule[] = [Z14_NO_MEMORY_IN_GUARDS];

export const MEMORY_CONTRACT: PortContract = {
  port: MEMORY_PORT,
  kind: 'kit',
  capabilities: contractJson.capabilities,
  rules: CONTRACT_RULES,
  description: contractJson.description,
};

export const MEMORY_POINTS: readonly ExtensionPointContract[] =
  contractJson.points as readonly ExtensionPointContract[];

export const MEMORY_EVENTS: readonly EventContract[] =
  contractJson.events as readonly EventContract[];

export type MemoryClaimKind = 'fact' | 'episode' | 'preference';
export type MemoryClaimStatus = 'candidate' | 'verified' | 'invalidated';
export type MemoryClaimScope = 'tenant' | 'actor' | 'workspace';

/**
 * What a `memory.admit` guard decides on: everything of the claim that is stored and can reach
 * context (contract review #9), so a check on `content` cannot be sidestepped through `title`.
 */
export interface MemoryAdmitInput {
  readonly claimId: string;
  readonly title?: string;
  readonly content: unknown;
  readonly source: string;
  readonly kind?: MemoryClaimKind;
  /** The scope the claim will be stored with, after the provider's defaults. */
  readonly scope?: MemoryClaimScope;
  readonly sourceId?: string;
  readonly allowedScopes?: readonly string[];
  readonly requiredScopeSets?: readonly (readonly string[])[];
  readonly actorId?: string;
  readonly recalledClaimIds?: readonly string[];
  /** The claims this one is derived from, for anti-echo checks on derivations. */
  readonly derivedFromClaimIds?: readonly string[];
  readonly confidence?: number;
  readonly expiresAtMs?: number;
  readonly supersedesClaimId?: string;
  readonly contradictsClaimIds?: readonly string[];
}

export interface MemoryChangedPayload {
  readonly claimId: string;
  readonly action: 'added' | 'updated' | 'verified' | 'invalidated';
  readonly sourceId?: string;
  readonly kind?: MemoryClaimKind;
}

export interface MemoryClaimRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly kind: MemoryClaimKind;
  readonly status: MemoryClaimStatus;
  readonly title?: string;
  readonly content: unknown;
  readonly source: string;
  readonly sourceId?: string;
  readonly runId?: string;
  readonly actorId?: string;
  readonly scope: MemoryClaimScope;
  /** Any-of scopes: the reader needs at least one of them active. */
  readonly allowedScopes?: readonly string[];
  /**
   * All-of scope groups: the reader needs at least one active scope from EVERY group. Derived
   * claims (consolidations) carry one group per contributing claim, so they are never readable by
   * someone who could not read every source.
   */
  readonly requiredScopeSets?: readonly (readonly string[])[];
  readonly recalledClaimIds?: readonly string[];
  readonly derivedFromClaimIds?: readonly string[];
  readonly confidence?: number;
  readonly expiresAtMs?: number;
  readonly lastRecalledAtMs?: number;
  readonly supersedesClaimId?: string;
  readonly contradictsClaimIds?: readonly string[];
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly verifiedAt?: string;
  readonly verifiedBy?: string;
  readonly invalidatedAt?: string;
  readonly invalidationReason?: string;
}

export interface AdmitClaimInput {
  readonly id?: string;
  readonly kind: MemoryClaimKind;
  readonly title?: string;
  readonly content: unknown;
  readonly source: string;
  readonly sourceId?: string;
  readonly scope?: MemoryClaimScope;
  readonly allowedScopes?: readonly string[];
  /** All-of scope groups; see `MemoryClaimRecord.requiredScopeSets`. */
  readonly requiredScopeSets?: readonly (readonly string[])[];
  readonly recalledClaimIds?: readonly string[];
  readonly derivedFromClaimIds?: readonly string[];
  readonly confidence?: number;
  readonly expiresAtMs?: number;
  readonly supersedesClaimId?: string;
  readonly contradictsClaimIds?: readonly string[];
}

export interface DecaySweepResult {
  readonly scanned: number;
  readonly invalidated: number;
  readonly invalidatedClaimIds: readonly string[];
}

export interface AdmitClaimResult {
  readonly admitted: boolean;
  readonly claim?: MemoryClaimRecord;
  readonly code?: string;
  readonly reason?: string;
  readonly decidedBy?: string;
}

export interface QueryClaimsInput {
  readonly query?: string;
  readonly kinds?: readonly MemoryClaimKind[];
  readonly statuses?: readonly MemoryClaimStatus[];
  readonly sourceId?: string;
  readonly limit?: number;
}

export interface MemoryPort {
  /**
   * Admits a claim. An id already in use is replaced only while its claim is a candidate: an
   * invalidated claim is never revived under its id. Anti-echo: a claim citing itself in
   * `recalledClaimIds` or `derivedFromClaimIds` is refused (`ANTI_ECHO_LOOP`), and so is one
   * repeating the content of an unverified claim it recalls or derives from (`ANTI_ECHO_DUPLICATE`).
   */
  admitClaim(ctx: RuntimeContext, input: AdmitClaimInput): Promise<AdmitClaimResult>;
  /**
   * Marks a claim verified, by the caller. A caller that cannot read the claim cannot vouch for it:
   * it is refused with `MEMORY_CLAIM_NOT_FOUND`, as an unknown id is.
   */
  verifyClaim(ctx: RuntimeContext, claimId: string): Promise<MemoryClaimRecord>;
  /**
   * Withdraws a claim. Withdrawing is the safe direction, so cleanup may reach claims its context
   * cannot read; such a caller gets the record back with its content, title and source withheld.
   */
  invalidateClaim(ctx: RuntimeContext, claimId: string, reason?: string): Promise<MemoryClaimRecord>;
  getClaim(ctx: RuntimeContext, claimId: string): Promise<MemoryClaimRecord | undefined>;
  queryClaims(ctx: RuntimeContext, input?: QueryClaimsInput): Promise<readonly MemoryClaimRecord[]>;
  /**
   * A Markdown mirror of every claim of the context's tenant, for audit. A claim the context could
   * not read through `getClaim` (another actor's private claim, a scope-restricted one) is listed by
   * id, status and kind only: its title, content and source are withheld (contract review #4).
   */
  exportAuditMarkdown(ctx: RuntimeContext): Promise<string>;
  /**
   * Deterministically sweeps expired (`expiresAtMs <= ctx.nowMs()`) or confidence-decayed
   * `candidate` claims for this tenant, marking them `invalidated` (`reason: 'ttl_decayed'`)
   * and removing them from `search-index@1`. Verified claims never decay automatically.
   */
  decaySweep?(ctx: RuntimeContext): Promise<DecaySweepResult>;
  /**
   * Marks conflicting claim ids (`contradictsClaimIds`) on a visible candidate claim without
   * promoting its trust status.
   */
  flagContradictions?(
    ctx: RuntimeContext,
    claimId: string,
    contradictsClaimIds: readonly string[]
  ): Promise<MemoryClaimRecord>;
}

export interface MemoryContractFixture {
  memory: MemoryPort;
  /** An actor's context in the fixture's tenant. */
  ctx: RuntimeContext;
  /** Another actor's context in the same tenant, with no scopes. */
  otherActorCtx: RuntimeContext;
  /**
   * The same actor id as `ctx` in another tenant, so only the tenant differs: an actor check can
   * not hide a claim that leaked across tenants.
   */
  otherTenantCtx: RuntimeContext;
  cleanup?: () => Promise<void> | void;
}

export type MemoryContractFixtureBuilder = () => Promise<MemoryContractFixture> | MemoryContractFixture;

export interface MemoryContractCase {
  name: string;
  run(): Promise<void>;
}

export function buildMemoryContractCases(
  createFixture: MemoryContractFixtureBuilder
): readonly MemoryContractCase[] {
  const withFixture = async (body: (f: MemoryContractFixture) => Promise<void>): Promise<void> => {
    const fixture = await createFixture();
    try {
      await body(fixture);
    } finally {
      await fixture.cleanup?.();
    }
  };

  return [
    {
      name: 'admits fact/episode/preference as candidate, prevents self-echo, verifies, invalidates, and exports audit Markdown',
      run: () =>
        withFixture(async ({ memory, ctx }) => {
          const fact = await memory.admitClaim(ctx, {
            id: 'claim-fact-1',
            kind: 'fact',
            title: 'Canary deploys',
            content: { summary: 'Canary deploys require 95% health checks before promotion.' },
            source: 'source:doc-1',
            sourceId: 'doc-1',
          });
          assert.equal(fact.admitted, true);
          assert.equal(fact.claim?.status, 'candidate');

          const episode = await memory.admitClaim(ctx, {
            id: 'claim-ep-1',
            kind: 'episode',
            content: { runId: 'r-1', outcome: 'ok', summary: 'Checked service health before deploy.' },
            source: 'diagnostics:r-1',
          });
          assert.equal(episode.admitted, true);
          assert.equal(episode.claim?.status, 'candidate');

          const pref = await memory.admitClaim(ctx, {
            id: 'claim-pref-1',
            kind: 'preference',
            content: { style: 'concise bullet lists' },
            source: 'feedback:fb-1',
            scope: 'actor',
          });
          assert.equal(pref.admitted, true);
          assert.equal(pref.claim?.status, 'candidate');

          // Anti-echo loop guard rejects a claim citing itself. review #15: the id is fresh, so the
          // refusal cannot come from replacing an existing claim, only from the self-citation.
          const echo = await memory.admitClaim(ctx, {
            id: 'claim-self-1',
            kind: 'episode',
            content: { note: 'echo' },
            source: 'run:r-2',
            recalledClaimIds: ['claim-self-1'],
          });
          assert.equal(echo.admitted, false);
          assert.equal(echo.code, 'ANTI_ECHO_LOOP');
          assert.equal(await memory.getClaim(ctx, 'claim-self-1'), undefined);

          const verified = await memory.verifyClaim(ctx, 'claim-fact-1');
          assert.equal(verified.status, 'verified');

          const listVerified = await memory.queryClaims(ctx, { statuses: ['verified'] });
          assert.deepEqual(
            listVerified.map((c) => c.id),
            ['claim-fact-1']
          );

          const md = await memory.exportAuditMarkdown(ctx);
          assert.ok(md.includes('claim-fact-1'));
          assert.ok(md.includes('[verified]'));

          const inv = await memory.invalidateClaim(ctx, 'claim-fact-1', 'source_deleted');
          assert.equal(inv.status, 'invalidated');
        }),
    },
    {
      name: 'contract review #4: the audit export withholds what the reader could not read',
      run: () =>
        withFixture(async ({ memory, ctx, otherActorCtx }) => {
          const priv = await memory.admitClaim(ctx, {
            id: 'claim-priv-1',
            kind: 'preference',
            title: 'Private title PX-71',
            content: { style: 'private preference PX-72' },
            source: 'feedback:private-PX-73',
            scope: 'actor',
          });
          assert.equal(priv.admitted, true);
          const scoped = await memory.admitClaim(ctx, {
            id: 'claim-scoped-1',
            kind: 'fact',
            title: 'Scoped title SX-81',
            content: { summary: 'scoped fact SX-82' },
            source: 'source:scoped-SX-83',
            allowedScopes: ['scope-not-held-by-anyone'],
          });
          assert.equal(scoped.admitted, true);

          assert.equal(await memory.getClaim(otherActorCtx, 'claim-priv-1'), undefined);
          assert.equal(await memory.getClaim(otherActorCtx, 'claim-scoped-1'), undefined);
          const theirs = await memory.exportAuditMarkdown(otherActorCtx);
          for (const secret of ['PX-71', 'PX-72', 'PX-73', 'SX-81', 'SX-82', 'SX-83']) {
            assert.equal(theirs.includes(secret), false, `another actor's export shows ${secret}`);
          }
          // The audit still lists that the claims exist.
          assert.ok(theirs.includes('claim-priv-1'));
          assert.ok(theirs.includes('claim-scoped-1'));

          const own = await memory.exportAuditMarkdown(ctx);
          assert.ok(own.includes('PX-72'), 'the owner reads their own private claim in the export');
        }),
    },
    {
      name: 'review #15: anti-echo refuses a new claim repeating an unverified recalled claim and admits one recalling a verified claim',
      run: () =>
        withFixture(async ({ memory, ctx }) => {
          const unverified = { step: 'drain the node before patching', region: 'eu-west' };
          const checked = { step: 'snapshot the volume before resizing', region: 'eu-west' };
          assert.equal(
            (await memory.admitClaim(ctx, { id: 'recall-cand', kind: 'episode', content: unverified, source: 'run:r-1' }))
              .claim?.status,
            'candidate'
          );
          assert.equal(
            (await memory.admitClaim(ctx, { id: 'recall-fact', kind: 'fact', content: checked, source: 'doc:d-1' })).admitted,
            true
          );
          assert.equal((await memory.verifyClaim(ctx, 'recall-fact')).status, 'verified');

          // A fresh id repeats the candidate it recalled: memory would be confirming its own
          // unverified output, so the claim is refused and nothing is stored under its id.
          const echo = await memory.admitClaim(ctx, {
            id: 'echo-of-cand',
            kind: 'episode',
            content: unverified,
            source: 'run:r-2',
            recalledClaimIds: ['recall-cand'],
          });
          assert.equal(echo.admitted, false);
          assert.equal(echo.code, 'ANTI_ECHO_DUPLICATE');
          assert.equal(await memory.getClaim(ctx, 'echo-of-cand'), undefined);

          // The same shape recalling a verified claim is admitted: only unverified recall is an
          // echo, so a provider refusing every recall fails here.
          const grounded = await memory.admitClaim(ctx, {
            id: 'recalls-verified',
            kind: 'fact',
            content: checked,
            source: 'run:r-3',
            recalledClaimIds: ['recall-fact'],
          });
          assert.equal(grounded.admitted, true);
          assert.equal(grounded.claim?.status, 'candidate');
          assert.deepEqual(grounded.claim?.recalledClaimIds, ['recall-fact']);
        }),
    },
    {
      name: 'review #15: verifyClaim and invalidateClaim of an unknown id reject with MEMORY_CLAIM_NOT_FOUND',
      run: () =>
        withFixture(async ({ memory, ctx }) => {
          await assert.rejects(memory.verifyClaim(ctx, 'claim-missing'), { code: MEMORY_CLAIM_NOT_FOUND });
          await assert.rejects(memory.invalidateClaim(ctx, 'claim-missing', 'source_deleted'), {
            code: MEMORY_CLAIM_NOT_FOUND,
          });
          // Neither call may create the claim it did not find.
          assert.equal(await memory.getClaim(ctx, 'claim-missing'), undefined);
          assert.deepEqual(await memory.queryClaims(ctx), []);
        }),
    },
    {
      name: "review #15: another tenant cannot read, query, verify, invalidate or overwrite a tenant's claims",
      run: () =>
        withFixture(async ({ memory, ctx, otherTenantCtx }) => {
          const admitted = await memory.admitClaim(ctx, {
            id: 'tenant-claim',
            kind: 'fact',
            content: 'rotate the signing keys every ninety days',
            source: 'doc:policy-1',
          });
          assert.equal(admitted.admitted, true);

          // Reads: the claim does not exist for the other tenant, by id, by listing or by search.
          assert.equal(await memory.getClaim(otherTenantCtx, 'tenant-claim'), undefined);
          assert.deepEqual(await memory.queryClaims(otherTenantCtx), []);
          assert.deepEqual(await memory.queryClaims(otherTenantCtx, { query: 'rotate signing keys' }), []);
          assert.ok(!(await memory.exportAuditMarkdown(otherTenantCtx)).includes('tenant-claim'));

          // Writes: to the other tenant the id is unknown, the same answer as for any missing claim.
          await assert.rejects(memory.verifyClaim(otherTenantCtx, 'tenant-claim'), { code: MEMORY_CLAIM_NOT_FOUND });
          await assert.rejects(memory.invalidateClaim(otherTenantCtx, 'tenant-claim', 'source_deleted'), {
            code: MEMORY_CLAIM_NOT_FOUND,
          });
          // Admitting the same id there, whatever the answer, leaves this tenant's claim as it was.
          await memory.admitClaim(otherTenantCtx, {
            id: 'tenant-claim',
            kind: 'fact',
            content: 'keys never rotate',
            source: 'doc:policy-2',
          });

          const own = await memory.getClaim(ctx, 'tenant-claim');
          assert.equal(own?.status, 'candidate');
          assert.equal(own?.content, 'rotate the signing keys every ninety days');
          assert.equal(own?.tenantId, ctx.tenantId);
        }),
    },
    {
      name: 'an invalidated claim is never revived by admitting its id again',
      run: () =>
        withFixture(async ({ memory, ctx }) => {
          const original = { step: 'page the on-call before failover' };
          assert.equal(
            (await memory.admitClaim(ctx, { id: 'claim-gone', kind: 'fact', content: original, source: 'doc:runbook-1' }))
              .admitted,
            true
          );
          assert.equal((await memory.invalidateClaim(ctx, 'claim-gone', 'source_deleted')).status, 'invalidated');

          // The same owner admits the id again, with new content: refused, and the claim stays withdrawn.
          const again = await memory.admitClaim(ctx, {
            id: 'claim-gone',
            kind: 'fact',
            content: { step: 'fail over without paging anyone' },
            source: 'doc:runbook-2',
          });
          assert.equal(again.admitted, false);
          const stored = await memory.getClaim(ctx, 'claim-gone');
          assert.equal(stored?.status, 'invalidated');
          assert.deepEqual(stored?.content, original);
          assert.deepEqual(
            (await memory.queryClaims(ctx, { statuses: ['candidate', 'verified'] })).map((c) => c.id),
            []
          );
        }),
    },
    {
      name: 'anti-echo covers derivations: no self-derivation, and no derived copy of an unverified claim',
      run: () =>
        withFixture(async ({ memory, ctx }) => {
          const unverified = { step: 'rotate the API keys monthly', team: 'platform' };
          const checked = { step: 'rotate the signing keys yearly', team: 'platform' };
          await memory.admitClaim(ctx, { id: 'base-cand', kind: 'episode', content: unverified, source: 'run:r-1' });
          await memory.admitClaim(ctx, { id: 'base-fact', kind: 'fact', content: checked, source: 'doc:d-1' });
          assert.equal((await memory.verifyClaim(ctx, 'base-fact')).status, 'verified');

          const self = await memory.admitClaim(ctx, {
            id: 'derived-self',
            kind: 'episode',
            content: { note: 'summary of itself' },
            source: 'consolidation:c-1',
            derivedFromClaimIds: ['derived-self'],
          });
          assert.equal(self.admitted, false);
          assert.equal(self.code, 'ANTI_ECHO_LOOP');
          assert.equal(await memory.getClaim(ctx, 'derived-self'), undefined);

          // Deriving the candidate's own content back is an echo, as recalling it is.
          const copy = await memory.admitClaim(ctx, {
            id: 'derived-copy',
            kind: 'episode',
            content: unverified,
            source: 'consolidation:c-2',
            derivedFromClaimIds: ['base-cand'],
          });
          assert.equal(copy.admitted, false);
          assert.equal(copy.code, 'ANTI_ECHO_DUPLICATE');
          assert.equal(await memory.getClaim(ctx, 'derived-copy'), undefined);

          // New content derived from a candidate, or anything derived from a verified claim, is
          // admitted: a provider refusing every derivation fails here.
          const summary = await memory.admitClaim(ctx, {
            id: 'derived-summary',
            kind: 'episode',
            content: { summary: 'platform rotates keys on a schedule' },
            source: 'consolidation:c-3',
            derivedFromClaimIds: ['base-cand', 'base-fact'],
          });
          assert.equal(summary.admitted, true);
          assert.deepEqual([...(summary.claim?.derivedFromClaimIds ?? [])].sort(), ['base-cand', 'base-fact']);
          const fromVerified = await memory.admitClaim(ctx, {
            id: 'derived-from-fact',
            kind: 'fact',
            content: checked,
            source: 'consolidation:c-4',
            derivedFromClaimIds: ['base-fact'],
          });
          assert.equal(fromVerified.admitted, true);
          assert.equal(fromVerified.claim?.status, 'candidate');
        }),
    },
  ];
}
