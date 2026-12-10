import assert from 'node:assert/strict';
import type { EvalCostComparison, EvalStatisticalSignificance } from '@neusym/contract-evals';
import type { EventContract, PortContract, RuntimeContext } from '@neusym/sdk';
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
/** Error code thrown when `promote` refuses a candidate whose eval gate failed or is missing. */
export const CODE_RELEASE_GATE_BLOCKED = 'RELEASE_GATE_BLOCKED' as const;
export const CODE_EVAL_GATE_REQUIRED = 'EVAL_GATE_REQUIRED' as const;
export const CODE_EVAL_AGENT_DEF_MISMATCH = 'EVAL_AGENT_DEF_MISMATCH' as const;
/** Error code thrown when `rollback` names a release that was never active (a candidate or a blocked release). */
export const CODE_ROLLBACK_TARGET_INELIGIBLE = 'ROLLBACK_TARGET_INELIGIBLE' as const;
/** Error code thrown when promoting a high-risk canary target before human approval settles. */
export const CODE_CANARY_APPROVAL_REQUIRED = 'CANARY_APPROVAL_REQUIRED' as const;
/** A release request refused for its own input (an `abortCanary` with a blank reason). */
export const CODE_INVALID_RELEASE = 'INVALID_RELEASE' as const;
/** `abortCanary` for a name that has no release in canary. */
export const CODE_CANARY_NOT_ACTIVE = 'CANARY_NOT_ACTIVE' as const;
/**
 * A host refused to switch a version live directly (activate an agent definition, skill, rule
 * table, model route or constraint set) because a releases provider is loaded: changes go live
 * only by promoting a release candidate.
 */
export const CODE_RELEASE_GATE_REQUIRED = 'RELEASE_GATE_REQUIRED' as const;

export type ReleaseState =
  | 'candidate'
  | 'evaluating'
  | 'canary'
  | 'active'
  | 'blocked'
  | 'superseded'
  | 'rolled_back'
  | 'revoked';

export const RELEASE_STATES: readonly ReleaseState[] = [
  'candidate',
  'evaluating',
  'canary',
  'active',
  'blocked',
  'superseded',
  'rolled_back',
  'revoked',
];

export type ReleaseTargetKind = 'agent_def' | 'skill' | 'rule_table' | 'model_route' | 'constraint_set';

export const RELEASE_TARGET_KINDS: readonly ReleaseTargetKind[] = [
  'agent_def',
  'skill',
  'rule_table',
  'model_route',
  'constraint_set',
];

/** High-risk target kinds that never auto-promote to 100% active without human approval. */
export const HIGH_RISK_RELEASE_TARGETS: readonly ReleaseTargetKind[] = ['agent_def', 'rule_table'];

export interface ReleaseTargetRef {
  readonly kind: ReleaseTargetKind;
  readonly id: string;
  readonly name?: string;
}

/** Resolves the typed target reference of a release record, defaulting legacy records to `agent_def`. */
export function releaseTargetOf(record: Pick<ReleaseRecord, 'agentDefId' | 'target'>): ReleaseTargetRef {
  return record.target ?? { kind: 'agent_def', id: record.agentDefId };
}

/** A release gate's refusal of a run whose held-out suite was not locked when it ran. */
export const CODE_EVAL_SUITE_NOT_LOCKED = 'EVAL_SUITE_NOT_LOCKED' as const;

export interface ReleaseGateCriteria {
  readonly suite?: string;
  readonly requireHeldOutSuite?: boolean;
  /**
   * Accept only a run of a held-out suite that was locked when it ran (`EvalRunReport.locked`):
   * a suite whose cases could still change can be tuned to the candidate. Refused otherwise with
   * `EVAL_SUITE_NOT_LOCKED`.
   */
  readonly requireLockedHeldOutSuite?: boolean;
  readonly minDeterministicPassRate?: number;
  readonly minScoredPassRate?: number;
  readonly minPassAllRate?: number;
  readonly minLowerConfidenceBound?: number;
  readonly maxRegressed?: number;
  readonly minFixed?: number;
  readonly maxCostRatio?: number;
  readonly maxTokenRatio?: number;
  readonly maxDurationRatio?: number;
  readonly requirePairedBaseline?: boolean;
  readonly blockOnCostRegression?: boolean;
}

/** A finite number, or `undefined`. */
function finite(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

/**
 * `floor` adjusted by `adjust`, never looser than `floor` (contract review #3): a minimum rate is the
 * higher of the two, a maximum (regressions, cost and token ratios) the lower, a requirement
 * (held-out or locked suite, blocking on cost regression) holds if either sets it, and `floor`'s suite wins
 * over `adjust`'s. A value that is not a finite number is ignored. Providers judge every release
 * with their workspace defaults as the floor, so neither `evaluateRelease` nor `promote` criteria
 * can lower the bar a workspace set; they can only raise it.
 */
export function tightenGateCriteria(
  floor: ReleaseGateCriteria | undefined,
  adjust: ReleaseGateCriteria | undefined
): ReleaseGateCriteria {
  const higher = (a: unknown, b: unknown): number | undefined => {
    const x = finite(a);
    const y = finite(b);
    return x === undefined ? y : y === undefined ? x : Math.max(x, y);
  };
  const lower = (a: unknown, b: unknown): number | undefined => {
    const x = finite(a);
    const y = finite(b);
    return x === undefined ? y : y === undefined ? x : Math.min(x, y);
  };
  const either = (a: unknown, b: unknown): boolean | undefined =>
    a === true || b === true ? true : a === false || b === false ? false : undefined;
  const suite =
    typeof floor?.suite === 'string' && floor.suite.length > 0
      ? floor.suite
      : typeof adjust?.suite === 'string' && adjust.suite.length > 0
        ? adjust.suite
        : undefined;
  const out: Record<string, unknown> = {
    suite,
    requireHeldOutSuite: either(floor?.requireHeldOutSuite, adjust?.requireHeldOutSuite),
    requireLockedHeldOutSuite: either(floor?.requireLockedHeldOutSuite, adjust?.requireLockedHeldOutSuite),
    minDeterministicPassRate: higher(floor?.minDeterministicPassRate, adjust?.minDeterministicPassRate),
    minScoredPassRate: higher(floor?.minScoredPassRate, adjust?.minScoredPassRate),
    minPassAllRate: higher(floor?.minPassAllRate, adjust?.minPassAllRate),
    minLowerConfidenceBound: higher(floor?.minLowerConfidenceBound, adjust?.minLowerConfidenceBound),
    maxRegressed: lower(floor?.maxRegressed, adjust?.maxRegressed),
    minFixed: higher(floor?.minFixed, adjust?.minFixed),
    maxCostRatio: lower(floor?.maxCostRatio, adjust?.maxCostRatio),
    maxTokenRatio: lower(floor?.maxTokenRatio, adjust?.maxTokenRatio),
    maxDurationRatio: lower(floor?.maxDurationRatio, adjust?.maxDurationRatio),
    requirePairedBaseline: either(floor?.requirePairedBaseline, adjust?.requirePairedBaseline),
    blockOnCostRegression: either(floor?.blockOnCostRegression, adjust?.blockOnCostRegression),
  };
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v !== undefined)) as ReleaseGateCriteria;
}

export interface ReleaseGateVerdict {
  readonly evalRunId: string;
  readonly suite: string;
  readonly heldOut: boolean;
  /** Present (true) when the run's held-out suite was locked when the run started. */
  readonly locked?: boolean;
  readonly trial?: boolean;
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
  /** Candidate minus baseline mean duration in ms for paired trial evaluations. */
  readonly durationDeltaMs?: number;
  /** Candidate / baseline mean duration ratio for paired trial evaluations (when baseline > 0). */
  readonly durationRatio?: number;
  /** Baseline agent definition id used in paired trial evaluation. */
  readonly pairedBaselineAgentDefId?: string;
  /** Baseline non-agent target version used in paired trial evaluation (`pairWithTarget`). */
  readonly pairedBaselineTarget?: ReleaseTargetRef;
  readonly statisticalSignificance?: EvalStatisticalSignificance;
  readonly evaluatedAt: string;
}

export interface CanaryPolicy {
  readonly stagesPercent: readonly number[];
  readonly minSamplesPerStage: number;
  readonly maxErrorRateDelta: number;
  readonly maxCostRatioDelta: number;
  readonly autoPromoteTargets: readonly ReleaseTargetKind[];
}

export interface CanaryProgress {
  readonly stageIndex: number;
  readonly currentStagePercent: number;
  readonly stageSamples: number;
  readonly stageFailures: number;
  readonly stageCostUsd: number;
  readonly totalSamples: number;
  readonly totalFailures: number;
  readonly baselineErrorRate: number;
  readonly baselineMeanCostUsd: number;
  readonly awaitingApproval?: boolean;
  readonly startedAt: string;
  readonly updatedAt: string;
}

export interface StartCanaryInput {
  readonly releaseId: string;
  readonly evalRunId?: string;
  readonly criteria?: ReleaseGateCriteria;
  readonly allowCostIncrease?: boolean;
  readonly policy?: Partial<CanaryPolicy>;
}

export interface AbortCanaryInput {
  /** The release name whose canary is stopped. */
  readonly name: string;
  readonly reason: string;
}

export interface ResolvedTaskTarget {
  readonly releaseId: string;
  readonly target: ReleaseTargetRef;
  readonly bundleTargets?: readonly ReleaseTargetRef[];
  readonly canary: boolean;
}

/** A canary target a task runs: the release it belongs to and the target version to serve. */
export interface CanaryTargetAssignment {
  readonly releaseId: string;
  readonly target: ReleaseTargetRef;
}

export type SecondaryGateMode = 'safety_floor';

/**
 * Configuration for a required secondary evaluation suite (e.g. a locked anti-cheat or safety-floor
 * suite) that runs sequentially after the primary `selection-gate` passes. A `safety_floor` suite
 * never inherits functional `minFixed` from the workspace floor.
 */
export interface SecondaryGateSuiteConfig {
  readonly suite: string;
  readonly mode: SecondaryGateMode;
  readonly requireHeldOutSuite?: boolean;
  readonly requireLockedHeldOutSuite?: boolean;
  readonly minDeterministicPassRate?: number;
  readonly minScoredPassRate?: number;
  readonly minPassAllRate?: number;
  readonly maxRegressed?: number;
  readonly repeats?: number;
  readonly deadlineMs?: number;
  readonly trialLimits?: {
    readonly maxCostUsd: number;
    readonly maxTokens?: number;
    readonly maxSteps?: number;
  };
}

export interface ReleaseRecord {
  readonly id: string;
  readonly name: string;
  readonly version: number;
  /** Target version id (agentDefId for `agent_def` releases; mirrors `target.id` for other target kinds). */
  readonly agentDefId: string;
  /** Explicit multi-target reference (`skill`, `rule_table`, `model_route`, or `agent_def`). */
  readonly target?: ReleaseTargetRef;
  /** Optional coordinated bundle of targets promoted and rolled back together. */
  readonly bundleTargets?: readonly ReleaseTargetRef[];
  readonly state: ReleaseState;
  readonly minCompatibleVersion: number;
  readonly description?: string;
  readonly gate?: ReleaseGateVerdict;
  /**
   * Monotonically incremented each time `evaluateRelease` starts a new primary evaluation round
   * (starting at `1`). Secondary-gate verdicts and deterministic secondary trial IDs bind to this epoch.
   */
  readonly evalEpoch?: number;
  /** Verdicts recorded for `requiredSecondarySuites` in the current `evalEpoch`, keyed by suite name. */
  readonly secondaryGates?: Readonly<Record<string, ReleaseGateVerdict>>;
  /** The `evalEpoch` that `secondaryGates` verdicts were recorded for. */
  readonly secondaryGatesEpoch?: number;
  /**
   * The suite and criteria this release is judged by, pinned by `evaluateRelease`. Runs of other
   * suites never overwrite its verdict, and re-judging uses these criteria with the workspace
   * defaults as their floor (`tightenGateCriteria`). `promote` criteria can only tighten them. Until
   * they are pinned, an `eval.completed` run of the release's definition may block it but never
   * unblock it.
   */
  readonly gateCriteria?: ReleaseGateCriteria;
  /** Present while `state === 'evaluating'` for an in-flight asynchronous trial eval run. */
  readonly pendingEvalRunId?: string;
  /** Set while `state === 'evaluating'` for an in-flight secondary-gate trial eval run. */
  readonly pendingSecondarySuite?: string;
  /** True when `evaluateRelease` deferred `requiredSecondarySuites` until `evaluateSecondaryGates` is called. */
  readonly deferredSecondarySuites?: boolean;
  readonly canaryPolicy?: CanaryPolicy;
  readonly canary?: CanaryProgress;
  readonly canaryApprovalId?: string;
  readonly autoRolledBack?: boolean;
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
  readonly target?: ReleaseTargetRef;
  readonly bundleTargets?: readonly ReleaseTargetRef[];
  readonly state: ReleaseState;
  readonly previousReleaseId?: string;
  readonly autoRolledBack?: boolean;
  readonly canaryStagePercent?: number;
}

export interface CreateReleaseInput {
  readonly name?: string;
  /** Versioned agent definition id (required when `target` and `bundleTargets` are omitted). */
  readonly agentDefId?: string;
  /** Optional multi-target version reference (`agent_def`, `skill`, `rule_table`, or `model_route`). */
  readonly target?: ReleaseTargetRef;
  /** Optional coordinated multi-target bundle promoted and rolled back atomically. */
  readonly bundleTargets?: readonly ReleaseTargetRef[];
  readonly minCompatibleVersion?: number;
  readonly description?: string;
}

export interface EvaluateReleaseInput {
  readonly releaseId: string;
  readonly suite: string;
  readonly repeats?: number;
  readonly criteria?: ReleaseGateCriteria;
  readonly maxJudgeCostUsd?: number;
  /** Mandatory budget scope limits when evaluating against a `trial`-kind suite. */
  readonly trialLimits?: {
    readonly maxCostUsd: number;
    readonly maxTokens?: number;
    readonly maxSteps?: number;
  };
  /** Optional baseline agent definition id for paired trial evaluation (defaults to active release when cost/duration/minFixed checks are active). */
  readonly pairWith?: string;
  /** Optional baseline non-agent target version for paired trial evaluation (auto-resolved from active release or owning port when omitted). */
  readonly pairWithTarget?: { readonly kind: Exclude<ReleaseTargetKind, 'agent_def'>; readonly id: string };
  /**
   * When true, skips chaining `requiredSecondarySuites` automatically after the primary gate passes
   * (used during multi-candidate evolutionary ranking so secondary gates run only on ranked winners
   * via `evaluateSecondaryGates`).
   */
  readonly deferSecondarySuites?: boolean;
  /** Optional deadline in ms for asynchronous trial evaluations. */
  readonly deadlineMs?: number;
}

export interface EvaluateSecondaryGatesInput {
  readonly releaseId: string;
}

export interface PromoteReleaseInput {
  readonly releaseId: string;
  readonly evalRunId?: string;
  /** Tightens the release's pinned criteria (`tightenGateCriteria`); it can never loosen them. */
  readonly criteria?: ReleaseGateCriteria;
  readonly allowCostIncrease?: boolean;
  /**
   * Activates without an eval, only for the first activation of both the release name and its
   * agent definition's name (contract review #3): no release of either was ever active. A
   * bootstrapped release becomes the executor's default definition only when no release of the
   * tenant was ever active, so an unevaluated definition never replaces a gated default.
   */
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
  readonly targetKind?: ReleaseTargetKind;
}

export interface ReleasesPort {
  createCandidate(ctx: RuntimeContext, input: CreateReleaseInput): Promise<ReleaseRecord>;
  evaluateRelease(ctx: RuntimeContext, input: EvaluateReleaseInput): Promise<ReleaseRecord>;
  /**
   * Runs or resumes any remaining `requiredSecondarySuites` (e.g., locked anti-cheat safety-floor
   * suites) on a release whose primary gate has already passed, advancing it to `'candidate'` (or
   * `'canary'` when `autoStartCanary` is eligible) or `'blocked'` on failure.
   */
  evaluateSecondaryGates?(ctx: RuntimeContext, input: EvaluateSecondaryGatesInput): Promise<ReleaseRecord>;
  promote(ctx: RuntimeContext, input: PromoteReleaseInput): Promise<ReleaseRecord>;
  rollback(ctx: RuntimeContext, input?: RollbackReleaseInput): Promise<ReleaseRecord>;
  revokeRelease(ctx: RuntimeContext, input: RevokeReleaseInput): Promise<ReleaseRecord>;
  getRelease(ctx: RuntimeContext, releaseId: string): Promise<ReleaseRecord | undefined>;
  getActiveRelease(ctx: RuntimeContext, name?: string): Promise<ReleaseRecord | undefined>;
  listReleases(ctx: RuntimeContext, options?: ListReleasesOptions): Promise<readonly ReleaseRecord[]>;
  startCanary?(ctx: RuntimeContext, input: StartCanaryInput): Promise<ReleaseRecord>;
  /**
   * Stops the canary of release `name` by hand: the canary release is rolled back (its record keeps
   * the reason in `revokeReason`), no more traffic goes to it, and the active release's target is
   * live again. Refused with `CANARY_NOT_ACTIVE` when the name has no release in canary.
   */
  abortCanary?(ctx: RuntimeContext, input: AbortCanaryInput): Promise<ReleaseRecord>;
  resolveActiveTargetForTask?(
    ctx: RuntimeContext,
    name: string,
    taskId: string
  ): Promise<ResolvedTaskTarget | undefined>;
  /**
   * The canary targets of `kind` that live task `taskId` runs: for every release in canary whose
   * main or bundle target is of that kind, when the task falls in its current stage's share
   * (deterministically by tenant, task and release). A provider of a non-agent target (a skill,
   * rule table, constraint set or model route) asks before it serves the active version and serves
   * these instead. The release manager records each task it answered for, and counts only such
   * tasks as canary samples, so a canary is judged on runs that actually used the candidate. It
   * cannot record while a guard is evaluated (Phase 1 is read-only), so a provider whose target
   * applies only in guards (a rule table) also asks as the task's run builds its context.
   */
  resolveCanaryTargetsForTask?(
    ctx: RuntimeContext,
    taskId: string,
    kind: ReleaseTargetKind
  ): Promise<readonly CanaryTargetAssignment[]>;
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

          // Another tenant can neither promote, revoke nor roll back this tenant's releases.
          const r2 = await releases.createCandidate(ctx, { name: 'assistant', agentDefId: 'assistant@v2' });
          await assert.rejects(releases.promote(otherTenantCtx, { releaseId: r2.id, bootstrap: true }));
          await assert.rejects(releases.revokeRelease(otherTenantCtx, { releaseId: r1.id, reason: 'not yours' }));
          await assert.rejects(releases.rollback(otherTenantCtx, { name: 'assistant', toReleaseId: r1.id }));
          assert.equal((await releases.getRelease(ctx, r2.id))?.state, 'candidate');
          assert.equal((await releases.getActiveRelease(ctx, 'assistant'))?.id, r1.id);
        }),
    },
    {
      name: 'contract review #3: promote criteria can only tighten the gate, never loosen it',
      run: () =>
        withFixture(async ({ releases, ctx, recordEvalRun }) => {
          const r1 = await releases.createCandidate(ctx, { name: 'assistant', agentDefId: 'assistant@v1' });
          await releases.promote(ctx, { releaseId: r1.id, bootstrap: true });
          const r2 = await releases.createCandidate(ctx, { name: 'assistant', agentDefId: 'assistant@v2' });
          const poor = await recordEvalRun(ctx, {
            agentDefId: 'assistant@v2',
            suite: 'ad-hoc',
            heldOut: false,
            passRate: 0.1,
            passAllRate: 0.1,
            regressed: 7,
            fixed: 0,
            deterministicPassRate: 0.1,
            scoredPassRate: 0.1,
            costRegressed: true,
          });
          const loose: ReleaseGateCriteria = {
            suite: 'ad-hoc',
            requireHeldOutSuite: false,
            minDeterministicPassRate: 0,
            minScoredPassRate: 0,
            minPassAllRate: 0,
            maxRegressed: 1e9,
            blockOnCostRegression: false,
          };
          await assert.rejects(
            releases.promote(ctx, { releaseId: r2.id, evalRunId: poor, criteria: loose }),
            (err: unknown) => (err as { code?: unknown }).code === CODE_RELEASE_GATE_BLOCKED
          );
          assert.equal((await releases.getActiveRelease(ctx, 'assistant'))?.id, r1.id);
          assert.notEqual((await releases.getRelease(ctx, r2.id))?.state, 'active');
        }),
    },
    {
      name: 'contract review #3: bootstrap is only for the first activation of a release name and of its definition',
      run: () =>
        withFixture(async ({ releases, ctx }) => {
          const r1 = await releases.createCandidate(ctx, { name: 'assistant', agentDefId: 'assistant@v1' });
          await releases.promote(ctx, { releaseId: r1.id, bootstrap: true });

          // The same release name again.
          const r2 = await releases.createCandidate(ctx, { name: 'assistant', agentDefId: 'assistant@v2' });
          await assert.rejects(
            releases.promote(ctx, { releaseId: r2.id, bootstrap: true }),
            (err: unknown) => (err as { code?: unknown }).code === CODE_EVAL_GATE_REQUIRED
          );
          // A fresh release name for a new version of the same, already active definition.
          const side = await releases.createCandidate(ctx, { name: 'assistant-b', agentDefId: 'assistant@v2' });
          await assert.rejects(
            releases.promote(ctx, { releaseId: side.id, bootstrap: true }),
            (err: unknown) => (err as { code?: unknown }).code === CODE_EVAL_GATE_REQUIRED
          );
          assert.equal(await releases.getActiveRelease(ctx, 'assistant-b'), undefined);
          assert.equal((await releases.getActiveRelease(ctx, 'assistant'))?.id, r1.id);
        }),
    },
    {
      name: 'refuses an eval run of another definition, an ineligible rollback target, and a revoked release',
      run: () =>
        withFixture(async ({ releases, ctx, recordEvalRun }) => {
          const r1 = await releases.createCandidate(ctx, { name: 'assistant', agentDefId: 'assistant@v1' });
          await releases.promote(ctx, { releaseId: r1.id, bootstrap: true });
          const r2 = await releases.createCandidate(ctx, { name: 'assistant', agentDefId: 'assistant@v2' });
          const otherDefRun = await recordEvalRun(ctx, {
            agentDefId: 'assistant@v3',
            suite: 'held-gate',
            heldOut: true,
            passRate: 1,
            passAllRate: 1,
            regressed: 0,
            fixed: 0,
            deterministicPassRate: 1,
            scoredPassRate: 1,
          });
          await assert.rejects(
            releases.promote(ctx, { releaseId: r2.id, evalRunId: otherDefRun }),
            (err: unknown) => (err as { code?: unknown }).code === CODE_EVAL_AGENT_DEF_MISMATCH
          );
          // A candidate was never active, so it is no rollback target.
          await assert.rejects(
            releases.rollback(ctx, { name: 'assistant', toReleaseId: r2.id }),
            (err: unknown) => (err as { code?: unknown }).code === CODE_ROLLBACK_TARGET_INELIGIBLE
          );
          const revoked = await releases.revokeRelease(ctx, { releaseId: r2.id, reason: 'withdrawn' });
          assert.equal(revoked.state, 'revoked');
          const passRun = await recordEvalRun(ctx, {
            agentDefId: 'assistant@v2',
            suite: 'held-gate',
            heldOut: true,
            passRate: 1,
            passAllRate: 1,
            regressed: 0,
            fixed: 0,
            deterministicPassRate: 1,
            scoredPassRate: 1,
          });
          await assert.rejects(releases.promote(ctx, { releaseId: r2.id, evalRunId: passRun }));
          assert.equal((await releases.getRelease(ctx, r2.id))?.state, 'revoked');
          assert.equal((await releases.getActiveRelease(ctx, 'assistant'))?.id, r1.id);
        }),
    },
    {
      name: 'contract review #3: tightenGateCriteria never loosens its floor',
      run: async () => {
        const floor: ReleaseGateCriteria = {
          suite: 'held-gate',
          requireHeldOutSuite: true,
          minDeterministicPassRate: 0.9,
          minPassAllRate: 0.8,
          maxRegressed: 0,
          maxCostRatio: 1.5,
          maxDurationRatio: 1.5,
          requirePairedBaseline: true,
          blockOnCostRegression: true,
        };
        assert.deepEqual(
          tightenGateCriteria(floor, {
            suite: 'ad-hoc',
            requireHeldOutSuite: false,
            minDeterministicPassRate: 0,
            minPassAllRate: 0.95,
            maxRegressed: 3,
            maxCostRatio: 1.2,
            maxTokenRatio: Number.NaN,
            maxDurationRatio: 1.25,
            requirePairedBaseline: false,
            blockOnCostRegression: false,
          }),
          { ...floor, minPassAllRate: 0.95, maxCostRatio: 1.2, maxDurationRatio: 1.25 }
        );
        assert.deepEqual(tightenGateCriteria(undefined, { suite: 's', minScoredPassRate: 0.7 }), {
          suite: 's',
          minScoredPassRate: 0.7,
        });
        assert.deepEqual(tightenGateCriteria(floor, undefined), floor);
      },
    },
  ];
}
