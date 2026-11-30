import {
  REVIEW_REQUEST_TOOL,
  REVIEW_SIGNAL_KIND,
  type ReviewPort,
  type ReviewSubjectKind,
} from '@neusym/contract-review';
import { TOOLS_PORT, type ToolsPort } from '@neusym/contract-tools';
import type { IndependentReviewRuntime } from './types.js';

export function registerIndependentReviewTools(rt: IndependentReviewRuntime, reviewPort: ReviewPort): void {
  const { handles } = rt;
  const tools = handles.getPort<ToolsPort>(TOOLS_PORT);
  if (!tools || tools.getTool(REVIEW_REQUEST_TOOL)) return;
  tools.registerTool({
    name: REVIEW_REQUEST_TOOL,
    description:
      'Request an independent context-isolated review bound to target artifacts or action arguments; parks on a wakeable review signal until settled. `instructions` reach the reviewers as untrusted notes, not as their instructions; `reviewerCount` can add reviewers but never go below the configured count.',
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
      },
    },
    async execute(args, env) {
      if ((env.ctx.mode ?? 'live') !== 'live') {
        return { untrusted: false, data: { status: 'skipped' } };
      }
      const review = await reviewPort.requestReview(env.ctx, {
        subjectKind: args.subjectKind as ReviewSubjectKind,
        subjectId: args.subjectId as string,
        ...(Array.isArray(args.artifactIds) ? { artifactIds: args.artifactIds as string[] } : {}),
        ...(Array.isArray(args.evidenceArtifactIds)
          ? { evidenceArtifactIds: args.evidenceArtifactIds as string[] }
          : {}),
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
      });
      return {
        untrusted: false,
        data: {
          reviewId: review.id,
          status: review.status,
          bindingHash: review.bindingHash,
          reviewerTaskIds: review.reviewerTaskIds,
        },
        ...(review.status === 'pending'
          ? { wait: { kind: REVIEW_SIGNAL_KIND, ref: review.id } }
          : {}),
      };
    },
  });
}
