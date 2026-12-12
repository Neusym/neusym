import assert from 'node:assert/strict';
import type { ActionEffectKind, EventContract, PortContract, RuntimeContext } from '@neusym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const REVERSIBILITY_PORT = 'reversibility@1' as const;

export const REVERSIBILITY_CONTRACT: PortContract = {
  port: REVERSIBILITY_PORT,
  kind: 'kit',
  capabilities: contractJson.capabilities,
  description: contractJson.description,
};

export const EVENT_REVERSIBILITY_EVALUATED = 'reversibility.evaluated' as const;
export const REVERSIBILITY_EVENTS: readonly EventContract[] = contractJson.events as readonly EventContract[];

export const UNDO_TIERS = ['one_click', 'cleanup', 'no_undo'] as const;
export type UndoTier = (typeof UNDO_TIERS)[number];

const TIER_RANK: Readonly<Record<UndoTier, number>> = {
  one_click: 0,
  cleanup: 1,
  no_undo: 2,
};

export function isUndoTier(value: unknown): value is UndoTier {
  return typeof value === 'string' && Object.hasOwn(TIER_RANK, value);
}

export function compareUndoTier(a: UndoTier, b: UndoTier): number {
  return TIER_RANK[a] - TIER_RANK[b];
}

export function maxUndoTier(a: UndoTier, b: UndoTier): UndoTier {
  return TIER_RANK[a] >= TIER_RANK[b] ? a : b;
}

export const CODE_UNDO_TIER_NO_UNDO = 'UNDO_TIER_NO_UNDO' as const;
export const CODE_UNDO_TIER_REVIEW_REQUIRED = 'UNDO_TIER_REVIEW_REQUIRED' as const;
export const CODE_UNDO_TIER_EVIDENCE_REQUIRED = 'UNDO_TIER_EVIDENCE_REQUIRED' as const;
export const CODE_UNDO_TIER_TRACE_REQUIRED = 'UNDO_TIER_TRACE_REQUIRED' as const;
export const CODE_UNDO_TIER_TWIN_VIOLATION = 'UNDO_TIER_TWIN_VIOLATION' as const;

/**
 * Read tool (registered by the gate when `tools@1` is bound) that reports the undo tier a call
 * would get, by the code path the gate itself uses: `{ toolName, args? }` in, `{ effectiveTier,
 * baseTier, governed, matchedRuleIds, policyNames }` out, all of it from the operator's policies, so
 * the result is trusted. `governed` is false when no active policy applies to the call (or it is a
 * read), so the gate does not hold it. A plan reads it in a `when` condition to choose a branch, such
 * as one that skips a review a low tier does not need.
 */
export const REVERSIBILITY_EVALUATE_TOOL = 'reversibility.evaluate' as const;
/** `reversibility.evaluate` named a tool that is not registered, whose effect it cannot know. */
export const CODE_REVERSIBILITY_UNKNOWN_TOOL = 'REVERSIBILITY_UNKNOWN_TOOL' as const;

export interface ReversibilityRule {
  readonly id: string;
  readonly tier: UndoTier;
  readonly toolNames?: readonly string[];
  readonly effects?: readonly ActionEffectKind[];
  readonly argEquals?: Readonly<Record<string, string | number | boolean>>;
  readonly argNumericMin?: Readonly<Record<string, number>>;
  /** Matches when a path the call's archives change starts with one of these. */
  readonly mutatedPathPrefixes?: readonly string[];
  /**
   * Matches when a changed path has a segment (a file or folder name) equal to one of these,
   * anywhere in the tree: `["package.json"]` matches `package.json` and `libs/a/package.json`.
   */
  readonly mutatedPathSegments?: readonly string[];
  /**
   * Matches when a changed path starts with none of these prefixes: any change outside the listed
   * folders (`["src/", "test/"]` matches a change to `ci/build.yml`).
   */
  readonly mutatedPathsOutsidePrefixes?: readonly string[];
  readonly reason?: string;
}

/** Whether `rule` looks at the paths a call's archives change (so an unreadable archive fails closed). */
export function ruleLooksAtMutatedPaths(rule: ReversibilityRule): boolean {
  return (
    (rule.mutatedPathPrefixes?.length ?? 0) > 0 ||
    (rule.mutatedPathSegments?.length ?? 0) > 0 ||
    (rule.mutatedPathsOutsidePrefixes?.length ?? 0) > 0
  );
}

/**
 * Where the gate looks for the trusted evidence (`requireTrustedEvidenceTiers`) and the traces
 * (`requiredTraceToolsForCleanup`) a policy requires before an action.
 *
 * - `task` (the default): the evidence artifacts and the latest run's observations of the task that
 *   makes the call.
 * - `archive`: the evidence artifacts the call names in its arguments (`evidenceArtifactId`,
 *   `evidenceArtifactIds`), whichever task of the tenant saved them. Work split across workspaces
 *   verifies an archive in one task and applies it in another, so the applying task holds no
 *   evidence of its own. A named artifact counts only when it is a trusted JSON `evidence` artifact
 *   stamped with the tool that produced it (`producedByTool`, see `@neusym/contract-artifacts`) and
 *   names each archive the call applies; the call must apply at least one archive. For evidence it
 *   must also say `passed: true` and come from one of the policy's `evidenceTools`; as a trace of a
 *   required tool it must come from that tool.
 *
 * Completing a task (`task.complete`, with `enforceOnTaskComplete`) is checked against `task`-scoped
 * policies only, on the task's own evidence: a completion applies no archive.
 */
export type ReversibilityEvidenceScope = 'task' | 'archive';
export const REVERSIBILITY_EVIDENCE_SCOPES: readonly ReversibilityEvidenceScope[] = Object.freeze(['task', 'archive'] as const);

export interface ReversibilityPolicyRecord {
  readonly id: string;
  readonly name: string;
  readonly tenantId: string;
  readonly active: boolean;
  /**
   * The tools this policy governs: exact names, or `prefix.*` for a namespace. Absent: every tool.
   * A policy that names tools takes no part in classifying or gating any other call (its rules,
   * defaults, labels, evidence and traces), and none in task completion, so a requirement meant for
   * one kind of action (applying a change) does not fall on the calls around it.
   */
  readonly appliesToTools?: readonly string[];
  readonly defaultTierByEffect?: Readonly<Partial<Record<ActionEffectKind, UndoTier>>>;
  readonly rules: readonly ReversibilityRule[];
  readonly labelTierMap?: Readonly<Record<string, UndoTier>>;
  /** Tier assigned when a model supplies a changeLabel not present in `labelTierMap` (default `'cleanup'` when `labelTierMap` is set). */
  readonly unknownLabelTier?: UndoTier;
  /** Tiers requiring at least one trusted JSON evidence artifact with `passed === true`. */
  readonly requireTrustedEvidenceTiers?: readonly UndoTier[];
  /** Tool names required in `run.checkpoint.observations` (`status === 'ok'`) for `cleanup` tier. */
  readonly requiredTraceToolsForCleanup?: readonly string[];
  /** Where the required evidence and traces are looked for (default `task`). */
  readonly evidenceScope?: ReversibilityEvidenceScope;
  /**
   * With `evidenceScope: 'archive'`: the tools whose trusted evidence counts for
   * `requireTrustedEvidenceTiers` (matched against the artifact's `producedByTool`). Required then.
   */
  readonly evidenceTools?: readonly string[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface UpsertReversibilityPolicyInput {
  readonly name: string;
  readonly active?: boolean;
  readonly appliesToTools?: readonly string[];
  readonly defaultTierByEffect?: Readonly<Partial<Record<ActionEffectKind, UndoTier>>>;
  readonly rules: readonly ReversibilityRule[];
  readonly labelTierMap?: Readonly<Record<string, UndoTier>>;
  readonly unknownLabelTier?: UndoTier;
  readonly requireTrustedEvidenceTiers?: readonly UndoTier[];
  readonly requiredTraceToolsForCleanup?: readonly string[];
  readonly evidenceScope?: ReversibilityEvidenceScope;
  readonly evidenceTools?: readonly string[];
}

export interface EvaluateReversibilityInput {
  readonly toolName: string;
  readonly effect: ActionEffectKind;
  readonly args?: Readonly<Record<string, unknown>>;
  readonly mutatedPaths?: readonly string[];
  readonly changeLabels?: readonly string[];
}

export interface ReversibilityEvaluation {
  readonly baseTier: UndoTier;
  readonly labelTier?: UndoTier;
  readonly effectiveTier: UndoTier;
  readonly matchedRuleIds: readonly string[];
  readonly labels: readonly string[];
  readonly policyNames: readonly string[];
  /**
   * Archives the action names whose changed paths could not be read (missing, not readable through
   * artifacts@1, or an unparseable tree delta). When a policy rule looks at mutated paths, such an
   * action is classified `no_undo`: what it changes is unknown.
   */
  readonly unreadableArchiveIds?: readonly string[];
}

export interface ReversibilityEvaluatedPayload {
  readonly toolName: string;
  readonly effect: ActionEffectKind;
  readonly baseTier: UndoTier;
  readonly effectiveTier: UndoTier;
  readonly matchedRuleIds: readonly string[];
  readonly policyNames: readonly string[];
}

export interface ReversibilityPort {
  upsertPolicy(ctx: RuntimeContext, input: UpsertReversibilityPolicyInput): Promise<ReversibilityPolicyRecord>;
  getPolicy(ctx: RuntimeContext, name: string): Promise<ReversibilityPolicyRecord | undefined>;
  listPolicies(ctx: RuntimeContext, filter?: { readonly activeOnly?: boolean }): Promise<readonly ReversibilityPolicyRecord[]>;
  setPolicyActive(ctx: RuntimeContext, name: string, active: boolean): Promise<ReversibilityPolicyRecord>;
  evaluateAction(ctx: RuntimeContext, input: EvaluateReversibilityInput): Promise<ReversibilityEvaluation>;
}

export interface ReversibilityContractFixture {
  reversibility: ReversibilityPort;
  ctx: RuntimeContext;
  otherTenantCtx: RuntimeContext;
  cleanup?: () => Promise<void> | void;
}

export type ReversibilityContractFixtureBuilder = () =>
  | Promise<ReversibilityContractFixture>
  | ReversibilityContractFixture;

export interface ReversibilityContractCase {
  name: string;
  run(): Promise<void>;
}

export function buildReversibilityContractCases(
  createFixture: ReversibilityContractFixtureBuilder
): readonly ReversibilityContractCase[] {
  const withFixture = async (body: (f: ReversibilityContractFixture) => Promise<void>): Promise<void> => {
    const fixture = await createFixture();
    try {
      await body(fixture);
    } finally {
      await fixture.cleanup?.();
    }
  };

  return [
    {
      name: 'matches a changed file or folder name at any depth, and a change outside listed prefixes',
      run: () =>
        withFixture(async ({ reversibility, ctx }) => {
          await reversibility.upsertPolicy(ctx, {
            name: 'path-shapes',
            active: true,
            rules: [
              { id: 'manifest', tier: 'no_undo', mutatedPathSegments: ['manifest.json'] },
              { id: 'outside', tier: 'cleanup', mutatedPathsOutsidePrefixes: ['content/', 'assets/'] },
            ],
          });
          const tier = async (mutatedPaths: readonly string[]) =>
            (await reversibility.evaluateAction(ctx, { toolName: 'site.apply', effect: 'execute', mutatedPaths })).effectiveTier;
          assert.equal(await tier(['content/a/b/manifest.json']), 'no_undo');
          assert.equal(await tier(['content/manifest.json.bak']), 'one_click');
          assert.equal(await tier(['content/a.md', 'settings/site.yml']), 'cleanup');
          assert.equal(await tier(['content/a.md', 'assets/logo.svg']), 'one_click');
          assert.equal(await tier([]), 'one_click');
        }),
    },
    {
      name: 'classifies deterministically, escalates monotonically on labels (never downgrades), and isolates tenants',
      run: () =>
        withFixture(async ({ reversibility, ctx, otherTenantCtx }) => {
          await reversibility.upsertPolicy(ctx, {
            name: 'default-ladder',
            active: true,
            rules: [
              { id: 'migration-no-undo', tier: 'no_undo', mutatedPathPrefixes: ['db/migrations/'] },
              { id: 'high-value', tier: 'no_undo', toolNames: ['billing.transfer'], argNumericMin: { amount: 1000 } },
              { id: 'api-cleanup', tier: 'cleanup', mutatedPathPrefixes: ['src/api/'] },
            ],
            labelTierMap: {
              cosmetic: 'one_click',
              schema_change: 'no_undo',
            },
            unknownLabelTier: 'cleanup',
          });

          // Tenant isolation
          assert.equal(await reversibility.getPolicy(otherTenantCtx, 'default-ladder'), undefined);
          assert.deepEqual(await reversibility.listPolicies(otherTenantCtx), []);

          // Base tier = no_undo from mutatedPathPrefixes; model label "cosmetic" (one_click) MUST NOT downgrade!
          const noDowngrade = await reversibility.evaluateAction(ctx, {
            toolName: 'deploy.apply',
            effect: 'execute',
            mutatedPaths: ['db/migrations/001.sql'],
            changeLabels: ['cosmetic'],
          });
          assert.equal(noDowngrade.baseTier, 'no_undo');
          assert.equal(noDowngrade.labelTier, 'one_click');
          assert.equal(noDowngrade.effectiveTier, 'no_undo');
          assert.deepEqual(noDowngrade.matchedRuleIds, ['migration-no-undo']);

          // Model label CAN escalate from one_click to no_undo
          const escalated = await reversibility.evaluateAction(ctx, {
            toolName: 'deploy.apply',
            effect: 'execute',
            mutatedPaths: ['docs/readme.md'],
            changeLabels: ['schema_change'],
          });
          assert.equal(escalated.baseTier, 'one_click');
          assert.equal(escalated.effectiveTier, 'no_undo');

          // Unknown label escalates to unknownLabelTier ('cleanup')
          const unknownLabel = await reversibility.evaluateAction(ctx, {
            toolName: 'deploy.apply',
            effect: 'execute',
            mutatedPaths: ['docs/readme.md'],
            changeLabels: ['novel_risk'],
          });
          assert.equal(unknownLabel.effectiveTier, 'cleanup');

          // Numeric min rule
          const bigTransfer = await reversibility.evaluateAction(ctx, {
            toolName: 'billing.transfer',
            effect: 'execute',
            args: { amount: 2500 },
          });
          assert.equal(bigTransfer.effectiveTier, 'no_undo');
        }),
    },
  ];
}
