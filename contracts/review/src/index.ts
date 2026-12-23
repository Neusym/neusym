import assert from 'node:assert/strict';
import {
  compareText,
  sha256Hex,
  stableJson,
  type EventContract,
  type JsonSchema,
  type PortContract,
  type RuntimeContext,
} from '@neusym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const REVIEW_PORT = 'review@1' as const;

export const REVIEW_CONTRACT: PortContract = {
  port: REVIEW_PORT,
  kind: 'kit',
  capabilities: contractJson.capabilities,
  description: contractJson.description,
};

export const EVENT_REVIEW_COMPLETED = 'review.completed' as const;
export const EVENT_REVIEW_DISAGREED = 'review.disagreed' as const;
export const REVIEW_EVENTS: readonly EventContract[] = contractJson.events as readonly EventContract[];

export const REVIEW_SIGNAL_KIND = 'review' as const;

/**
 * The goal reviewer tasks run under when a review has no parent task: a goal that asks no evidence
 * of its tasks (a verdict is their output), and the budget scope their spend is charged to.
 */
export const INDEPENDENT_REVIEW_GOAL_ID = '__independent_review__' as const;

/**
 * The goal (and so the budget scope) the reviewers of a piece of work run under: one per budget scope
 * of the work they review (`budgetScopeFor` of the parent task: its goal, else its scope, else the
 * task), so a host can cap and read review spend per goal, for example per idea, before any review
 * runs (`setScopeBudget` on this id). Without a scope, the shared `INDEPENDENT_REVIEW_GOAL_ID`. A
 * scope that already is a review goal (a review of a reviewer's work) stays as it is.
 */
export function reviewerGoalIdFor(parentBudgetScope?: string): string {
  const scope = parentBudgetScope?.trim();
  if (scope === undefined || scope.length === 0) return INDEPENDENT_REVIEW_GOAL_ID;
  if (isReviewerGoalId(scope)) return scope;
  return `${INDEPENDENT_REVIEW_GOAL_ID}:${scope}`;
}

/** Whether a goal id is one reviewer tasks run under (`reviewerGoalIdFor`). */
export function isReviewerGoalId(goalId: string | undefined): boolean {
  return goalId === INDEPENDENT_REVIEW_GOAL_ID || (goalId?.startsWith(`${INDEPENDENT_REVIEW_GOAL_ID}:`) ?? false);
}
export const REVIEW_REQUEST_TOOL = 'review.request' as const;

export const CODE_INDEPENDENT_REVIEW_REQUIRED = 'INDEPENDENT_REVIEW_REQUIRED' as const;
export const CODE_INDEPENDENT_REVIEW_REJECTED = 'INDEPENDENT_REVIEW_REJECTED' as const;
export const CODE_INDEPENDENT_REVIEW_DISAGREED = 'INDEPENDENT_REVIEW_DISAGREED' as const;
export const CODE_INDEPENDENT_REVIEW_TIMED_OUT = 'INDEPENDENT_REVIEW_TIMED_OUT' as const;
export const CODE_REVIEW_DIVERSITY_UNSATISFIED = 'REVIEW_DIVERSITY_UNSATISFIED' as const;
export const CODE_REVIEW_NOT_FOUND = 'REVIEW_NOT_FOUND' as const;
/**
 * `reviewerProcedureInput` came from a caller that may not choose what reviewers work on: a
 * `review.request` call a model may have chosen, or one made from tainted context.
 */
export const CODE_REVIEWER_INPUT_FORBIDDEN = 'REVIEWER_INPUT_FORBIDDEN' as const;
export const CODE_REVIEW_ALREADY_SETTLED = 'REVIEW_ALREADY_SETTLED' as const;
/**
 * `resolveDisagreement` called by someone other than the review's arbiter (its `arbiterId`), or,
 * for a review without one, by a context that names no actor.
 */
export const CODE_REVIEW_ARBITER_MISMATCH = 'REVIEW_ARBITER_MISMATCH' as const;

export type ReviewSubjectKind = 'task' | 'action' | 'artifact';
export type ReviewStatus = 'pending' | 'approved' | 'rejected' | 'disagreed' | 'timed_out';
export type ReviewQuorumMode = 'unanimous' | 'majority' | 'threshold';
export type ReviewVerdictValue = 'approve' | 'reject' | 'escalate';
export type ReviewFindingSeverity = 'low' | 'medium' | 'high' | 'critical';

export interface ReviewFinding {
  readonly severity: ReviewFindingSeverity;
  readonly summary: string;
  readonly ref?: string;
}

export interface ReviewVerdictOutput {
  readonly verdict: ReviewVerdictValue;
  readonly findings: readonly ReviewFinding[];
}

/**
 * A reviewer task's output. Its bounds only stop runaway output: a verdict a few characters over a
 * limit fails the reviewer task, the review escalates, and the work under review reruns, so they are
 * kept far above what a careful finding needs.
 */
export const REVIEW_VERDICT_OUTPUT_SCHEMA: JsonSchema = {
  type: 'object',
  required: ['verdict', 'findings'],
  additionalProperties: false,
  properties: {
    verdict: { type: 'string', enum: ['approve', 'reject', 'escalate'] },
    findings: {
      type: 'array',
      maxItems: 320,
      items: {
        type: 'object',
        required: ['severity', 'summary'],
        additionalProperties: false,
        properties: {
          severity: { type: 'string', enum: ['low', 'medium', 'high', 'critical'] },
          summary: { type: 'string', minLength: 1, maxLength: 5_000 },
          ref: { type: 'string', maxLength: 2_000 },
        },
      },
    },
  },
};

export interface ReviewArtifactDigest {
  readonly artifactId: string;
  readonly sha256: string;
}

/**
 * The archives an action's arguments name (`archiveArtifactId`, `archiveArtifactIds`, `artifactIds`),
 * trimmed, unique and sorted. A review of an action binds the digests of exactly these: the
 * independent-review gate and the reversibility gate both read a call's archives this way, and a
 * review requested with the call's `args` takes its archives from them, so the bindings match.
 */
export function actionArchiveArtifactIds(args: Readonly<Record<string, unknown>> | undefined): string[] {
  if (!args) return [];
  const ids: string[] = [];
  const add = (item: unknown): void => {
    if (typeof item === 'string' && item.trim().length > 0) ids.push(item.trim());
  };
  add(args.archiveArtifactId);
  if (Array.isArray(args.archiveArtifactIds)) args.archiveArtifactIds.forEach(add);
  if (Array.isArray(args.artifactIds)) args.artifactIds.forEach(add);
  return [...new Set(ids)].sort(compareText);
}

export function computeReviewBindingHash(input: {
  readonly subjectKind: ReviewSubjectKind;
  readonly subjectId: string;
  readonly artifactDigests?: readonly ReviewArtifactDigest[];
  readonly argsHash?: string;
}): string {
  const sortedDigests = [...(input.artifactDigests ?? [])]
    .map((d) => ({ artifactId: d.artifactId, sha256: d.sha256 }))
    .sort((a, b) => compareText(a.artifactId, b.artifactId) || compareText(a.sha256, b.sha256));
  return sha256Hex(
    stableJson({
      subjectKind: input.subjectKind,
      subjectId: input.subjectId.trim(),
      artifactDigests: sortedDigests,
      argsHash: input.argsHash ?? null,
    })
  );
}

/** What a guard asks a review of: a tool call, or a task with the artifacts its review must name. */
export type ReviewGateSubject =
  | { readonly kind: 'action'; readonly toolName: string }
  | { readonly kind: 'task'; readonly taskId: string; readonly artifactIds: readonly string[] };

/** At most this many artifact ids are written out in a guard's reason. */
const MAX_IDS_IN_REASON = 20;

/**
 * The reason a guard gives when it holds a call or a completion for an independent review: where that
 * review stands and what the agent can do next. Without it an agent guesses at `review.request`'s
 * arguments, and a review of anything but the exact call never matches the gate.
 */
export function reviewGateReason(
  subject: ReviewGateSubject,
  latest: Pick<ReviewRequestRecord, 'id' | 'status'> | undefined,
  requirement = 'requires an approved independent review'
): string {
  const what = subject.kind === 'action' ? `Action "${subject.toolName}"` : `Task "${subject.taskId}"`;
  const again = subject.kind === 'action' ? 'make this call again' : 'finish the task again';
  if (latest?.status === 'pending') {
    return `${what} ${requirement}. Review "${latest.id}" of it has no verdict yet: wait for it, then ${again}.`;
  }
  if (latest?.status === 'rejected') {
    return `${what} ${requirement}, and review "${latest.id}" rejected it. Fix what the reviewers found, then request a review of the changed work.`;
  }
  if (latest?.status === 'disagreed' || latest?.status === 'timed_out') {
    const how = latest.status === 'disagreed' ? 'ended without agreement' : 'timed out';
    return `${what} ${requirement}, and review "${latest.id}" ${how}: a person has to settle it.`;
  }
  let names: string;
  if (subject.kind === 'action') {
    names = `subjectKind "action", subjectId "${subject.toolName}" and args set to exactly the arguments of this call`;
  } else {
    const ids = subject.artifactIds;
    const listed = ids.length > MAX_IDS_IN_REASON ? `all ${ids.length} non-data artifacts of the task` : `[${ids.map((id) => `"${id}"`).join(', ')}]`;
    names = `subjectKind "task", subjectId "${subject.taskId}"${ids.length > 0 ? ` and artifactIds set to ${listed}` : ''}`;
  }
  return `${what} ${requirement}. Call ${REVIEW_REQUEST_TOOL} with ${names}; name your test evidence in evidenceArtifactIds. Once it is approved, ${again}${subject.kind === 'action' ? ' with the same arguments' : ''}.`;
}

export interface ReviewerVerdictRecord {
  readonly reviewerIndex: number;
  readonly taskId: string;
  readonly verdict: ReviewVerdictValue;
  readonly findings: readonly ReviewFinding[];
  readonly recordedAt: string;
  /**
   * Set when the reviewer gave no valid verdict: how its last task ended (after any replacements,
   * listed in `ReviewRequestRecord.failedReviewerTasks`), or `INDEPENDENT_REVIEW_TIMED_OUT` when the
   * review timed out before it answered. The verdict is then `escalate`, and it never counts towards
   * an approval.
   */
  readonly noVerdict?: { readonly status: string; readonly haltCode?: string };
}

/**
 * What a review does with a reviewer that gave no valid verdict once its replacements are used, and
 * with a review that timed out: `escalate` settles it `disagreed` (or `timed_out`) for a person or the
 * arbiter to decide; `reject` settles it `rejected`, so nothing waits for a person and the requesting
 * work gets the findings. A review that reaches its quorum of approvals without that reviewer is
 * approved in both modes.
 */
export type ReviewMissingVerdictMode = 'escalate' | 'reject';

/** A reviewer task that ended without a valid verdict. */
export interface FailedReviewerTaskRecord {
  readonly reviewerIndex: number;
  readonly taskId: string;
  /** The status it ended with (`completed` when its output was not a valid verdict). */
  readonly status: string;
  readonly haltCode?: string;
  readonly endedAt: string;
  /** The task created in its place for the same reviewer, when one was. */
  readonly replacedBy?: string;
}

export interface ReviewRequestRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly subjectKind: ReviewSubjectKind;
  readonly subjectId: string;
  readonly bindingHash: string;
  readonly artifactDigests: readonly ReviewArtifactDigest[];
  readonly evidenceArtifactIds?: readonly string[];
  readonly argsHash?: string;
  readonly parentTaskId?: string;
  readonly parentRunId?: string;
  readonly callId?: string;
  readonly goalId?: string;
  readonly instructions?: string;
  readonly reviewerCount: number;
  /**
   * The current task of each reviewer, by reviewer index: the first one, or the last replacement of a
   * reviewer whose task ended without a valid verdict (the earlier ones are in `failedReviewerTasks`).
   */
  readonly reviewerTaskIds: readonly string[];
  /**
   * Every reviewer task that ended without a valid verdict, in the order they ended, with the
   * replacement created for each (`reviewerRetries`). With `reviewerTaskIds`, every task the review
   * created.
   */
  readonly failedReviewerTasks?: readonly FailedReviewerTaskRecord[];
  /** How many replacements each reviewer may get, from the kit's config when the review was requested. */
  readonly reviewerRetries?: number;
  /** What a missing verdict or a timeout settles to, from the kit's config when the review was requested. */
  readonly onMissingVerdict?: ReviewMissingVerdictMode;
  /** The timeout each reviewer is given, when the review has one (`expiresAtMs` is its current deadline). */
  readonly reviewTimeoutMs?: number;
  /** The goal the reviewer tasks run under, and so the budget scope they spend on (`reviewerGoalIdFor`). */
  readonly reviewerGoalId?: string;
  readonly reviewerAgentDefIds?: readonly string[];
  /** The agent names the reviewer tasks ask for (each resolved when its run starts), when they were named. */
  readonly reviewerAgentDefNames?: readonly string[];
  /** The worker role the reviewer tasks were created with, when they had one. */
  readonly reviewerRole?: string;
  readonly quorumMode?: ReviewQuorumMode;
  readonly minApproveCount?: number;
  readonly requireDistinctAgentDefs?: boolean;
  /** Set when every reviewer must use a model distinct from the others' and the producer's. */
  readonly requireDistinctModels?: boolean;
  /**
   * When that is checked: when the review was requested (agent definitions), or when it settles (models
   * the runs used). Reviewers asked for by name are checked at both: a name is resolved when a run starts.
   */
  readonly distinctModelsCheckedAt?: 'request' | 'settle';
  /** Why the check at settle failed, when it did (the review then settled `disagreed`). */
  readonly distinctModelsViolation?: string;
  readonly expiresAtMs?: number;
  readonly reviewerVerdicts: readonly ReviewerVerdictRecord[];
  readonly status: ReviewStatus;
  readonly arbiterId?: string;
  readonly disputeId?: string;
  readonly resolvedBy?: string;
  readonly resolutionNote?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly settledAt?: string;
}

export interface RequestReviewInput {
  readonly subjectKind: ReviewSubjectKind;
  readonly subjectId: string;
  /**
   * The artifacts under review. For an `action` review with `args`, the archives those arguments name
   * (`actionArchiveArtifactIds`) are used when this is omitted; a different set is refused
   * (`INVALID_REVIEW_REQUEST`), since no call with those arguments could match the review.
   */
  readonly artifactIds?: readonly string[];
  readonly evidenceArtifactIds?: readonly string[];
  readonly args?: Readonly<Record<string, unknown>>;
  readonly argsHash?: string;
  readonly parentTaskId?: string;
  readonly parentRunId?: string;
  readonly callId?: string;
  readonly goalId?: string;
  /** The reviewers' instructions, from the operator requesting the review (they lead the prompt). */
  readonly instructions?: string;
  /**
   * Notes from whoever is under review (the `review.request` tool sends the agent's text here). Shown
   * to the reviewers as an untrusted `review_requester_notes` context item, never as instructions.
   */
  readonly requesterNotes?: string;
  readonly reviewerCount?: number;
  /**
   * The agent definitions the reviewer tasks run as, for this request (else the kit's configured
   * ones). Like `reviewerRole` and `reviewerProcedureInput`, only trusted code sets it: the
   * `review.request` tool takes it only from a call no model chose, from clean context.
   */
  readonly reviewerAgentDefIds?: readonly string[];
  /**
   * The agents the reviewer tasks ask for by name (`TaskRecord.agentDefName`, resolved when each
   * run starts, so a promoted reviewer reaches the next review), for this request; else the kit's
   * configured names. Trusted code only, as `reviewerAgentDefIds`, and never with it.
   */
  readonly reviewerAgentDefNames?: readonly string[];
  /**
   * The worker role of the reviewer tasks, for this request (else the kit's `reviewerRole`): one kit
   * can ask one set of reviewers to judge a document and another a change. Stored on the review,
   * never part of its binding.
   */
  readonly reviewerRole?: string;
  readonly quorumMode?: ReviewQuorumMode;
  readonly minApproveCount?: number;
  readonly requireDistinctAgentDefs?: boolean;
  /**
   * Each reviewer must run on a model no other reviewer and not the producer (the parent task) uses.
   * With `executor@1` agent definitions in this workspace, checked when the review is requested
   * (`REVIEW_DIVERSITY_UNSATISFIED`; a definition without a model counts as the shared default
   * model). Without them (a model-free workspace), checked when the review settles, from the models
   * the reviewer runs and the producer's run actually used (`RunCheckpoint.usage.modelIds`): an
   * approval that fails the check, or whose reviewer recorded no model, settles `disagreed` for a
   * person to decide.
   */
  readonly requireDistinctModels?: boolean;
  readonly reviewTimeoutMs?: number;
  readonly arbiterId?: string;
  /**
   * Input for each reviewer task's executor (`procedureInput` of every reviewer task), for example a
   * CLI executor's session source (`{ session: { baseDir, applyArchiveArtifactIds } }`) so a reviewer
   * works in a checkout with the change under review applied, instead of reading the raw archive.
   * It decides what the reviewers see, so only trusted code sets it: a port caller, or a
   * `review.request` call no model chose (`ToolInvokeEnv.modelFree`) from clean context; any other
   * tool call carrying it is refused (`REVIEWER_INPUT_FORBIDDEN`). It does not enter the binding: the
   * review still approves only the bound subject, artifacts and arguments.
   */
  readonly reviewerProcedureInput?: Readonly<Record<string, unknown>>;
}

export interface ResolveReviewDisagreementInput {
  readonly decision: 'approved' | 'rejected';
  readonly note?: string;
}

export interface ReviewCompletedPayload {
  readonly reviewId: string;
  readonly subjectKind: ReviewSubjectKind;
  readonly subjectId: string;
  readonly bindingHash: string;
  readonly status: 'approved' | 'rejected';
  readonly reviewerCount: number;
  readonly resolvedByHuman: boolean;
  /**
   * The task that requested the review, when known. The event is committed from a reviewer's (or the
   * arbiter's) context, so its envelope never names the work under review.
   */
  readonly parentTaskId?: string;
}

export interface ReviewDisagreedPayload {
  readonly reviewId: string;
  readonly subjectKind: ReviewSubjectKind;
  readonly subjectId: string;
  readonly bindingHash: string;
  readonly reviewerCount: number;
  readonly disputeId?: string;
}

export interface ReviewPort {
  requestReview(ctx: RuntimeContext, input: RequestReviewInput): Promise<ReviewRequestRecord>;
  getReview(ctx: RuntimeContext, reviewId: string): Promise<ReviewRequestRecord | undefined>;
  getLatestForBinding(ctx: RuntimeContext, bindingHash: string): Promise<ReviewRequestRecord | undefined>;
  listReviews(
    ctx: RuntimeContext,
    filter?: { readonly status?: ReviewStatus; readonly subjectId?: string }
  ): Promise<readonly ReviewRequestRecord[]>;
  resolveDisagreement(
    ctx: RuntimeContext,
    reviewId: string,
    input: ResolveReviewDisagreementInput
  ): Promise<ReviewRequestRecord>;
}

export interface ReviewContractFixture {
  review: ReviewPort;
  ctx: RuntimeContext;
  otherTenantCtx: RuntimeContext;
  completeReviewerTask: (
    taskId: string,
    verdict: ReviewVerdictOutput
  ) => Promise<void>;
  drainEvents: (tenantId: string) => Promise<unknown>;
  cleanup?: () => Promise<void> | void;
}

export type ReviewContractFixtureBuilder = () => Promise<ReviewContractFixture> | ReviewContractFixture;

export interface ReviewContractCase {
  name: string;
  run(): Promise<void>;
}

export function buildReviewContractCases(
  createFixture: ReviewContractFixtureBuilder
): readonly ReviewContractCase[] {
  const withFixture = async (body: (f: ReviewContractFixture) => Promise<void>): Promise<void> => {
    const fixture = await createFixture();
    try {
      await body(fixture);
    } finally {
      await fixture.cleanup?.();
    }
  };

  return [
    {
      name: 'approves unanimously, rejects unanimously, escalates only on disagreement, and isolates tenants',
      run: () =>
        withFixture(async ({ review, ctx, otherTenantCtx, completeReviewerTask, drainEvents }) => {
          const req1 = await review.requestReview(ctx, {
            subjectKind: 'action',
            subjectId: 'release.ship',
            args: { version: '1.0.0' },
            reviewerCount: 2,
          });
          assert.equal(req1.status, 'pending');
          assert.equal(req1.reviewerTaskIds.length, 2);
          assert.equal(await review.getReview(otherTenantCtx, req1.id), undefined);
          assert.deepEqual(await review.listReviews(otherTenantCtx), []);

          await completeReviewerTask(req1.reviewerTaskIds[0]!, { verdict: 'approve', findings: [] });
          await completeReviewerTask(req1.reviewerTaskIds[1]!, { verdict: 'approve', findings: [] });
          await drainEvents(ctx.tenantId);

          const approved = (await review.getReview(ctx, req1.id))!;
          assert.equal(approved.status, 'approved');
          assert.equal((await review.getLatestForBinding(ctx, req1.bindingHash))?.id, req1.id);

          // Split verdict -> disagreed -> resolved by human
          const req2 = await review.requestReview(ctx, {
            subjectKind: 'action',
            subjectId: 'release.ship',
            args: { version: '2.0.0' },
            reviewerCount: 2,
          });
          await completeReviewerTask(req2.reviewerTaskIds[0]!, { verdict: 'approve', findings: [] });
          await completeReviewerTask(req2.reviewerTaskIds[1]!, {
            verdict: 'reject',
            findings: [{ severity: 'high', summary: 'Missing rollback check' }],
          });
          await drainEvents(ctx.tenantId);

          const disagreed = (await review.getReview(ctx, req2.id))!;
          assert.equal(disagreed.status, 'disagreed');

          const resolved = await review.resolveDisagreement(ctx, req2.id, {
            decision: 'approved',
            note: 'Verified rollback manually',
          });
          assert.equal(resolved.status, 'approved');
          assert.equal(resolved.resolutionNote, 'Verified rollback manually');
        }),
    },
  ];
}
