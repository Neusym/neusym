import { ARTIFACTS_PORT, type ArtifactsPort } from '@neusym/contract-artifacts';
import {
  CODE_REVIEWER_INPUT_FORBIDDEN,
  REVIEW_REQUEST_TOOL,
  REVIEW_SIGNAL_KIND,
  type ReviewPort,
  type ReviewRequestRecord,
  type ReviewSubjectKind,
} from '@neusym/contract-review';
import { CODE_TOOL_WAIT_UNSUPPORTED, TOOLS_PORT, type ToolsPort } from '@neusym/contract-tools';
import type { RuntimeContext } from '@neusym/sdk';
import { MAX_DEFAULT_EVIDENCE } from './constants.js';
import { ensureFindingsArtifact } from './findings.js';
import { codedError } from './helpers.js';
import type { IndependentReviewRuntime } from './types.js';

function formatReviewToolResult(review: ReviewRequestRecord, findingsArtifactId?: string) {
  if (review.status === 'pending') {
    return {
      untrusted: false,
      data: {
        reviewId: review.id,
        status: review.status,
        bindingHash: review.bindingHash,
        reviewerTaskIds: review.reviewerTaskIds,
      },
      wait: { kind: REVIEW_SIGNAL_KIND, ref: review.id },
    };
  }
  // Closed-vocabulary summary only (zero free-form reviewer text) so resuming a clean writer run
  // after review never taints it or launders untrusted reviewer prose.
  return {
    untrusted: false,
    data: {
      reviewId: review.id,
      status: review.status,
      bindingHash: review.bindingHash,
      reviewerTaskIds: review.reviewerTaskIds,
      verdicts: review.reviewerVerdicts.map((v) => ({
        reviewerIndex: v.reviewerIndex,
        verdict: v.verdict,
        findingSeverities: v.findings.map((f) => f.severity),
      })),
      ...(review.settledAt !== undefined ? { settledAt: review.settledAt } : {}),
      // Where the reviewers' own words are, for whoever must fix the work: an id, never the text.
      ...(findingsArtifactId !== undefined ? { findingsArtifactId } : {}),
    },
  };
}

/**
 * The calling task's newest trusted evidence, for a request that names none: reviewers who see no
 * evidence of tests can only escalate, and the review then waits for a person.
 */
async function newestTaskEvidenceIds(rt: IndependentReviewRuntime, ctx: RuntimeContext): Promise<string[]> {
  if (ctx.taskId === undefined) return [];
  const artifacts = rt.handles.requirePort<ArtifactsPort>(ARTIFACTS_PORT);
  const newest = await artifacts.listArtifacts(ctx, { taskId: ctx.taskId, kind: 'evidence', limit: MAX_DEFAULT_EVIDENCE });
  return newest.filter((a) => a.trusted === true).map((a) => a.id);
}

/** The tool's result for `review`, with its findings artifact saved first when it was not approved. */
async function reviewToolResult(rt: IndependentReviewRuntime, ctx: RuntimeContext, review: ReviewRequestRecord) {
  return formatReviewToolResult(review, await ensureFindingsArtifact(rt, ctx, review));
}

export function registerIndependentReviewTools(rt: IndependentReviewRuntime, reviewPort: ReviewPort): void {
  const { handles } = rt;
  const tools = handles.getPort<ToolsPort>(TOOLS_PORT);
  if (!tools || tools.getTool(REVIEW_REQUEST_TOOL)) return;
  tools.registerTool({
    name: REVIEW_REQUEST_TOOL,
    description:
      'Request an independent review and wait for its verdict. For a tool call that needs one: `subjectKind` "action", `subjectId` the tool\'s name, and `args` exactly the arguments you will call it with, since the approval holds for that call only. For a task or an artifact: name what is reviewed in `artifactIds`. Name your test evidence in `evidenceArtifactIds`; without any, the newest trusted evidence of this task is given to the reviewers. `instructions` reach the reviewers as untrusted notes, not as their instructions; `reviewerCount` can add reviewers but never go below the configured count. Leave out `reviewerProcedureInput`, `reviewerRole`, `reviewerAgentDefIds` and `reviewerAgentDefNames`: only a procedure may set them.',
    effect: 'draft',
    inputSchema: {
      type: 'object',
      required: ['subjectKind', 'subjectId'],
      additionalProperties: false,
      properties: {
        subjectKind: { type: 'string', enum: ['task', 'action', 'artifact'] },
        subjectId: { type: 'string', minLength: 1 },
        artifactIds: { type: 'array' },
        evidenceArtifactIds: { type: 'array' },
        args: { type: 'object' },
        instructions: { type: 'string' },
        reviewerCount: { type: 'integer', minimum: 1, maximum: 5 },
        reviewerProcedureInput: { type: 'object' },
        reviewerRole: { type: 'string', minLength: 1 },
        reviewerAgentDefIds: { type: 'array' },
        reviewerAgentDefNames: { type: 'array' },
      },
    },
    async execute(args, env) {
      if ((env.ctx.mode ?? 'live') !== 'live') {
        return { untrusted: false, data: { status: 'skipped' } };
      }
      // A caller that cannot be parked would never see the verdict: start no reviewers for it.
      if (env.noWait === true) {
        throw codedError(CODE_TOOL_WAIT_UNSUPPORTED, 'review.request waits for the reviewers; this caller cannot wait.');
      }
      const subjectId = typeof args.subjectId === 'string' ? args.subjectId.trim() : '';
      // What the reviewers work on is chosen by trusted code only: a call no model chose (a procedure
      // step, `modelFree`), from clean context. An agent under review must not pick the checkout its
      // reviewers judge.
      const reviewerProcedureInput =
        args.reviewerProcedureInput !== null && typeof args.reviewerProcedureInput === 'object' && !Array.isArray(args.reviewerProcedureInput)
          ? (args.reviewerProcedureInput as Record<string, unknown>)
          : undefined;
      // Who reviews (role, agent definitions) is chosen by trusted code too: an agent under review
      // must not pick reviewers that would approve it.
      const trustedOnly = (['reviewerProcedureInput', 'reviewerRole', 'reviewerAgentDefIds', 'reviewerAgentDefNames'] as const).filter(
        (field) => args[field] !== undefined
      );
      if (trustedOnly.length > 0 && (env.modelFree !== true || env.tainted === true)) {
        throw codedError(
          CODE_REVIEWER_INPUT_FORBIDDEN,
          env.modelFree !== true
            ? `${trustedOnly.join(', ')} is taken only from a call no model chose (a procedure step).`
            : `${trustedOnly.join(', ')} is not taken from a call made from tainted context.`
        );
      }
      const reviewerRole = typeof args.reviewerRole === 'string' ? args.reviewerRole : undefined;
      const reviewerAgentDefIds = Array.isArray(args.reviewerAgentDefIds)
        ? (args.reviewerAgentDefIds as unknown[]).filter((d): d is string => typeof d === 'string')
        : undefined;
      const reviewerAgentDefNames = Array.isArray(args.reviewerAgentDefNames) ? (args.reviewerAgentDefNames as string[]) : undefined;
      // Harness resumes a parked tool call by re-invoking it with the same (runId, callId):
      // return the existing review (still waiting, or settled) instead of spawning a duplicate.
      if (env.callId !== undefined && env.ctx.runId !== undefined) {
        const existing = (await reviewPort.listReviews(env.ctx, { subjectId })).find(
          (r) =>
            r.callId === env.callId &&
            r.parentRunId === env.ctx.runId &&
            (env.ctx.taskId === undefined || r.parentTaskId === env.ctx.taskId)
        );
        if (existing) {
          return reviewToolResult(rt, env.ctx, existing);
        }
      }
      const review = await reviewPort.requestReview(env.ctx, {
        subjectKind: args.subjectKind as ReviewSubjectKind,
        subjectId,
        ...(Array.isArray(args.artifactIds) ? { artifactIds: args.artifactIds as string[] } : {}),
        evidenceArtifactIds: Array.isArray(args.evidenceArtifactIds)
          ? (args.evidenceArtifactIds as string[])
          : await newestTaskEvidenceIds(rt, env.ctx),
        ...(args.args !== undefined && typeof args.args === 'object' && args.args !== null
          ? { args: args.args as Record<string, unknown> }
          : {}),
        // The caller is the agent whose work is under review: it may add reviewers but never go below
        // the configured count, and its text reaches the reviewers only as untrusted notes.
        ...(typeof args.instructions === 'string' ? { requesterNotes: args.instructions } : {}),
        reviewerCount: Math.max(
          rt.defaultReviewerCount,
          typeof args.reviewerCount === 'number' ? args.reviewerCount : rt.defaultReviewerCount
        ),
        ...(env.ctx.taskId !== undefined ? { parentTaskId: env.ctx.taskId } : {}),
        ...(env.ctx.runId !== undefined ? { parentRunId: env.ctx.runId } : {}),
        ...(env.callId !== undefined ? { callId: env.callId } : {}),
        ...(reviewerProcedureInput !== undefined ? { reviewerProcedureInput } : {}),
        ...(reviewerRole !== undefined ? { reviewerRole } : {}),
        ...(reviewerAgentDefIds !== undefined ? { reviewerAgentDefIds } : {}),
        ...(reviewerAgentDefNames !== undefined ? { reviewerAgentDefNames } : {}),
      });
      return reviewToolResult(rt, env.ctx, review);
    },
  });
}
