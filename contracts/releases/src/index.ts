import assert from 'node:assert/strict';
import type { EvalCostComparison } from '@nsym/contract-evals';
import type { EventContract, PortContract, RuntimeContext } from '@nsym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const RELEASES_PORT = 'releases@1' as const;

export const RELEASES_CONTRACT: PortContract = {
  port: RELEASES_PORT,
  kind: 'kit',
  capabilities: contractJson.capabilities,
  description: contractJson.description,
};

export const EVENT_RELEASE_CHANGED = 'release.changed' as const;

export const RELEASES_EVENTS: readonly EventContract[] = contractJson.events as readonly EventContract[];

/** Halt code returned by `harness.step` when a run's pinned release is revoked or incompatible. */
export const HALT_RELEASE_INCOMPATIBLE = 'RELEASE_INCOMPATIBLE' as const;
/** Error code thrown in shadow/simulation mode when an unrecorded side-effecting tool executes. */
export const CODE_SHADOW_SIDE_EFFECT_BLOCKED = 'SHADOW_SIDE_EFFECT_BLOCKED' as const;
/** Error code thrown when `promote` refuses a candidate whose eval gate failed or is missing. */
export const CODE_RELEASE_GATE_BLOCKED = 'RELEASE_GATE_BLOCKED' as const;
export const CODE_EVAL_GATE_REQUIRED = 'EVAL_GATE_REQUIRED' as const;
export const CODE_EVAL_AGENT_DEF_MISMATCH = 'EVAL_AGENT_DEF_MISMATCH' as const;
/** Error code thrown when `rollback` names a release that was never active (a candidate or a blocked release). */
export const CODE_ROLLBACK_TARGET_INELIGIBLE = 'ROLLBACK_TARGET_INELIGIBLE' as const;

export type ReleaseState = 'candidate' | 'active' | 'blocked' | 'superseded' | 'rolled_back' | 'revoked';

export interface ReleaseGateCriteria {
  readonly suite?: string;
  readonly requireHeldOutSuite?: boolean;
  readonly minDeterministicPassRate?: number;
  readonly minScoredPassRate?: number;
  readonly minPassAllRate?: number;
  readonly maxRegressed?: number;
  readonly maxCostRatio?: number;
  readonly maxTokenRatio?: number;
  readonly blockOnCostRegression?: boolean;
}

export interface ReleaseGateVerdict {
  readonly evalRunId: string;
  readonly suite: string;
  readonly heldOut: boolean;
  readonly passed: boolean;
  readonly reasons: readonly string[];
  readonly costWarnings: readonly string[];
  readonly passRate: number;
  readonly passAllRate: number;
  readonly regressed: number;
  readonly fixed: number;
  readonly deterministicPassRate?: number;
  readonly scoredPassRate?: number;
  /** Attempts of the run with no judge verdict; a verdict with any never passes. */
  readonly unscoredAttempts?: number;
  readonly costRegressed: boolean;
  readonly costSummary?: EvalCostComparison;
  readonly evaluatedAt: string;
}

export interface ReleaseRecord {
  readonly id: string;
  readonly name: string;
  readonly version: number;
  readonly agentDefId: string;
  readonly state: ReleaseState;
  readonly minCompatibleVersion: number;
  readonly description?: string;
  readonly gate?: ReleaseGateVerdict;
  /**
   * The suite and criteria this release is judged by, pinned by `evaluateRelease`. Runs of other
   * suites never overwrite its verdict, re-judging uses these criteria rather than the workspace
   * defaults, and `promote` criteria only adjust them. Until they are pinned, an `eval.completed`
   * run of the release's definition may block it but never unblock it.
   */
  readonly gateCriteria?: ReleaseGateCriteria;
  readonly previousReleaseId?: string;
  readonly revokeReason?: string;
  readonly createdAt: string;
  readonly createdBy?: string;
  readonly promotedAt?: string;
  readonly promotedBy?: string;
  readonly updatedAt: string;
}

export interface ReleaseChangedPayload {
  readonly releaseId: string;
  readonly name: string;
  readonly version: number;
  readonly agentDefId: string;
  readonly state: ReleaseState;
  readonly previousReleaseId?: string;
}

export interface CreateReleaseInput {
  readonly name?: string;
  readonly agentDefId: string;
  readonly minCompatibleVersion?: number;
  readonly description?: string;
}

export interface EvaluateReleaseInput {
  readonly releaseId: string;
  readonly suite: string;
  readonly repeats?: number;
  readonly criteria?: ReleaseGateCriteria;
  readonly maxJudgeCostUsd?: number;
}

export interface PromoteReleaseInput {
  readonly releaseId: string;
  readonly evalRunId?: string;
  readonly criteria?: ReleaseGateCriteria;
  readonly allowCostIncrease?: boolean;
  readonly bootstrap?: boolean;
}

export interface RollbackReleaseInput {
  readonly name?: string;
  readonly toReleaseId?: string;
  readonly reason?: string;
}

export interface RevokeReleaseInput {
  readonly releaseId: string;
  readonly reason: string;
}

export interface ListReleasesOptions {
  readonly name?: string;
  readonly state?: ReleaseState;
}

export interface ReleasesPort {
  createCandidate(ctx: RuntimeContext, input: CreateReleaseInput): Promise<ReleaseRecord>;
  evaluateRelease(ctx: RuntimeContext, input: EvaluateReleaseInput): Promise<ReleaseRecord>;
  promote(ctx: RuntimeContext, input: PromoteReleaseInput): Promise<ReleaseRecord>;
  rollback(ctx: RuntimeContext, input?: RollbackReleaseInput): Promise<ReleaseRecord>;
  revokeRelease(ctx: RuntimeContext, input: RevokeReleaseInput): Promise<ReleaseRecord>;
  getRelease(ctx: RuntimeContext, releaseId: string): Promise<ReleaseRecord | undefined>;
  getActiveRelease(ctx: RuntimeContext, name?: string): Promise<ReleaseRecord | undefined>;
  listReleases(ctx: RuntimeContext, options?: ListReleasesOptions): Promise<readonly ReleaseRecord[]>;
}

export interface SeedEvalRunSpec {
  readonly agentDefId: string;
  readonly suite: string;
  readonly heldOut: boolean;
  readonly passRate: number;
  readonly passAllRate: number;
  readonly regressed: number;
  readonly fixed: number;
  readonly deterministicPassRate?: number;
  readonly scoredPassRate?: number;
  readonly costRegressed?: boolean;
}

export interface ReleasesContractFixture {
  releases: ReleasesPort;
  ctx: RuntimeContext;
  otherTenantCtx: RuntimeContext;
  recordEvalRun(ctx: RuntimeContext, spec: SeedEvalRunSpec): Promise<string>;
  cleanup?: () => Promise<void> | void;
}

export type ReleasesContractFixtureBuilder = () => Promise<ReleasesContractFixture> | ReleasesContractFixture;

export interface ReleasesContractCase {
  name: string;
  run(): Promise<void>;
}

export function buildReleasesContractCases(
  createFixture: ReleasesContractFixtureBuilder
): readonly ReleasesContractCase[] {
  const withFixture = async (body: (f: ReleasesContractFixture) => Promise<void>): Promise<void> => {
    const fixture = await createFixture();
    try {
      await body(fixture);
    } finally {
      await fixture.cleanup?.();
    }
  };

  return [
    {
      name: 'creates candidates with monotonic versions, promotes on passing held-out eval, and rolls back',
      run: () =>
        withFixture(async ({ releases, ctx, recordEvalRun }) => {
          const r1 = await releases.createCandidate(ctx, { name: 'assistant', agentDefId: 'assistant@v1' });
          assert.equal(r1.state, 'candidate');
          assert.equal(r1.version, 1);

          await releases.promote(ctx, { releaseId: r1.id, bootstrap: true });
          assert.equal((await releases.getActiveRelease(ctx, 'assistant'))?.id, r1.id);

          const r2 = await releases.createCandidate(ctx, { name: 'assistant', agentDefId: 'assistant@v2' });
          assert.equal(r2.version, 2);
          const passRunId = await recordEvalRun(ctx, {
            agentDefId: 'assistant@v2',
            suite: 'held-gate',
            heldOut: true,
            passRate: 1,
            passAllRate: 1,
            regressed: 0,
            fixed: 0,
            deterministicPassRate: 1,
            scoredPassRate: 0.95,
          });
          const active2 = await releases.promote(ctx, { releaseId: r2.id, evalRunId: passRunId });
          assert.equal(active2.state, 'active');
          assert.equal(active2.previousReleaseId, r1.id);
          assert.equal((await releases.getRelease(ctx, r1.id))?.state, 'superseded');

          const rolled = await releases.rollback(ctx, { name: 'assistant' });
          assert.equal(rolled.id, r1.id);
          assert.equal(rolled.state, 'active');
          assert.equal((await releases.getRelease(ctx, r2.id))?.state, 'rolled_back');
        }),
    },
    {
      name: 'blocks promotion when eval regressed or fails held-out check and keeps active release intact',
      run: () =>
        withFixture(async ({ releases, ctx, recordEvalRun }) => {
          const r1 = await releases.createCandidate(ctx, { name: 'assistant', agentDefId: 'assistant@v1' });
          await releases.promote(ctx, { releaseId: r1.id, bootstrap: true });

          const r2 = await releases.createCandidate(ctx, { name: 'assistant', agentDefId: 'assistant@v2' });
          const regRunId = await recordEvalRun(ctx, {
            agentDefId: 'assistant@v2',
            suite: 'held-gate',
            heldOut: true,
            passRate: 0.5,
            passAllRate: 0.5,
            regressed: 1,
            fixed: 0,
            deterministicPassRate: 0.5,
          });

          await assert.rejects(
            releases.promote(ctx, { releaseId: r2.id, evalRunId: regRunId }),
            (err: unknown) => (err as { code?: unknown }).code === CODE_RELEASE_GATE_BLOCKED
          );
          assert.equal((await releases.getRelease(ctx, r2.id))?.state, 'blocked');
          assert.equal((await releases.getActiveRelease(ctx, 'assistant'))?.id, r1.id);

          // Non-held-out suite also fails default gate.
          const r3 = await releases.createCandidate(ctx, { name: 'assistant', agentDefId: 'assistant@v3' });
          const nonHeldRunId = await recordEvalRun(ctx, {
            agentDefId: 'assistant@v3',
            suite: 'ad-hoc',
            heldOut: false,
            passRate: 1,
            passAllRate: 1,
            regressed: 0,
            fixed: 0,
          });
          await assert.rejects(
            releases.promote(ctx, { releaseId: r3.id, evalRunId: nonHeldRunId }),
            (err: unknown) => (err as { code?: unknown }).code === CODE_RELEASE_GATE_BLOCKED
          );
        }),
    },
    {
      name: 'isolates release records and active pointers per tenant',
      run: () =>
        withFixture(async ({ releases, ctx, otherTenantCtx }) => {
          const r1 = await releases.createCandidate(ctx, { name: 'assistant', agentDefId: 'assistant@v1' });
          await releases.promote(ctx, { releaseId: r1.id, bootstrap: true });
          assert.equal(await releases.getRelease(otherTenantCtx, r1.id), undefined);
          assert.equal(await releases.getActiveRelease(otherTenantCtx, 'assistant'), undefined);
          assert.equal((await releases.listReleases(otherTenantCtx)).length, 0);
        }),
    },
  ];
}
