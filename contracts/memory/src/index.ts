import assert from 'node:assert/strict';
import type {
  CompositionDiagnostic,
  CompositionRule,
  EventContract,
  ExtensionPointContract,
  PortContract,
  RuntimeContext,
} from '@nsym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const MEMORY_PORT = 'memory@1' as const;
export const POINT_MEMORY_ADMIT = 'memory.admit' as const;
export const EVENT_MEMORY_CHANGED = 'memory.changed' as const;
/** Error `code` of `verifyClaim` / `invalidateClaim` when no claim has the given id. */
export const MEMORY_CLAIM_NOT_FOUND = 'MEMORY_CLAIM_NOT_FOUND' as const;

/**
 * The `index@1` document id a memory@1 provider uses for a claim. Consumers that cache search hits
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

export interface MemoryAdmitInput {
  readonly claimId: string;
  readonly content: unknown;
  readonly source: string;
  readonly kind?: MemoryClaimKind;
  readonly sourceId?: string;
  readonly allowedScopes?: readonly string[];
  readonly requiredScopeSets?: readonly (readonly string[])[];
  readonly actorId?: string;
  readonly recalledClaimIds?: readonly string[];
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
  admitClaim(ctx: RuntimeContext, input: AdmitClaimInput): Promise<AdmitClaimResult>;
  verifyClaim(ctx: RuntimeContext, claimId: string): Promise<MemoryClaimRecord>;
  invalidateClaim(ctx: RuntimeContext, claimId: string, reason?: string): Promise<MemoryClaimRecord>;
  getClaim(ctx: RuntimeContext, claimId: string): Promise<MemoryClaimRecord | undefined>;
  queryClaims(ctx: RuntimeContext, input?: QueryClaimsInput): Promise<readonly MemoryClaimRecord[]>;
  exportAuditMarkdown(ctx: RuntimeContext): Promise<string>;
}

export interface MemoryContractFixture {
  memory: MemoryPort;
  ctx: RuntimeContext;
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

          // Anti-echo loop guard rejects claim citing itself or echoing an unverified recalled claim
          const echo = await memory.admitClaim(ctx, {
            id: 'claim-ep-1',
            kind: 'episode',
            content: { note: 'echo' },
            source: 'run:r-2',
            recalledClaimIds: ['claim-ep-1'],
          });
          assert.equal(echo.admitted, false);
          assert.equal(echo.code, 'ANTI_ECHO_LOOP');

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
  ];
}
