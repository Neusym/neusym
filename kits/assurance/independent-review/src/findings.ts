import { ARTIFACTS_PORT, type ArtifactsPort } from '@neusym/contract-artifacts';
import { REDACTOR_PORT, type RedactorPort } from '@neusym/contract-redactor';
import type { ReviewFinding, ReviewFindingSeverity, ReviewRequestRecord } from '@neusym/contract-review';
import type { RuntimeContext } from '@neusym/sdk';
import { MAX_FINDINGS_ARTIFACT_BYTES } from './constants.js';
import type { IndependentReviewRuntime } from './types.js';

/** The artifact key of a review's findings: one per review. */
export const findingsArtifactKey = (reviewId: string): string => `review-findings/${reviewId}`;

const SEVERITY_ORDER: Readonly<Record<ReviewFindingSeverity, number>> = { critical: 0, high: 1, medium: 2, low: 3 };

interface FindingsDocument {
  readonly reviewId: string;
  readonly status: ReviewRequestRecord['status'];
  readonly reviewerCount: number;
  readonly reviewers: readonly {
    readonly reviewerIndex: number;
    readonly verdict: string;
    /** How the reviewer's last task ended when it gave no valid verdict. */
    readonly noVerdict?: { readonly status: string; readonly haltCode?: string };
    readonly findings: readonly ReviewFinding[];
  }[];
  /** Every reviewer task that ended without a valid verdict and was replaced, with how it ended. */
  readonly failedAttempts?: readonly {
    readonly reviewerIndex: number;
    readonly taskId: string;
    readonly status: string;
    readonly haltCode?: string;
  }[];
  /** Set when findings were left out to stay within the size bound (lowest severity first). */
  readonly truncated?: true;
}

/**
 * What the reviewers of a review that was not approved found, saved once as an untrusted `data`
 * artifact on the task that asked for the review, for the agent that has to fix the work. The review
 * tool's own result stays a closed summary, so a clean caller is never tainted by reviewer text; a
 * plan retry that reruns earlier steps gives them this artifact as its untrusted failure detail (the
 * planner reads the failed task's newest `data` artifact).
 *
 * With `saveFindings: "always"`, an approved review is saved the same way: reviewers that approve
 * attach smaller notes, and a later plan step takes them with `contextFromSteps` (`select:
 * "artifactContent"`, `kind: "data"`) as untrusted reference. One with no finding is saved too, with
 * empty lists: that step's reference must find an artifact, or a clean approval would pause the plan.
 *
 * Saved by the tool in the requesting task's run, when the run sees the settled review, so it exists
 * before that task can end. Returns its id, or undefined when there is none to save: a pending review,
 * an approved one (unless saved always), one with no parent task, or a call from
 * another task's context. Looked up by key first, so however often the tool is called again for the
 * review, there is one.
 */
export async function ensureFindingsArtifact(
  rt: IndependentReviewRuntime,
  ctx: RuntimeContext,
  review: ReviewRequestRecord
): Promise<string | undefined> {
  if (review.status === 'pending') return undefined;
  if (review.status === 'approved' && !rt.saveApprovedFindings) return undefined;
  if (review.parentTaskId === undefined || ctx.taskId !== review.parentTaskId) return undefined;
  const artifacts = rt.handles.requirePort<ArtifactsPort>(ARTIFACTS_PORT);
  const key = findingsArtifactKey(review.id);
  const existing = await artifacts.getLatestByKey(ctx, key);
  if (existing !== undefined) return existing.id;

  const secrets = rt.handles.getPort<RedactorPort>(REDACTOR_PORT);
  const redact = (text: string): string => (secrets ? secrets.redactText(ctx, text) : text);
  const reviewers = review.reviewerVerdicts.map((v) => ({
    reviewerIndex: v.reviewerIndex,
    verdict: v.verdict,
    ...(v.noVerdict !== undefined ? { noVerdict: v.noVerdict } : {}),
    // Most severe first: a reader that shows only the start (a retry's bounded detail) sees those.
    findings: [...v.findings]
      .sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity])
      .map((f) => ({
        severity: f.severity,
        summary: redact(f.summary),
        ...(f.ref !== undefined ? { ref: redact(f.ref) } : {}),
      })),
  }));
  const failedAttempts = (review.failedReviewerTasks ?? []).map((f) => ({
    reviewerIndex: f.reviewerIndex,
    taskId: f.taskId,
    status: f.status,
    ...(f.haltCode !== undefined ? { haltCode: f.haltCode } : {}),
  }));
  const content = boundFindings({
    reviewId: review.id,
    status: review.status,
    reviewerCount: review.reviewerCount,
    reviewers,
    ...(failedAttempts.length > 0 ? { failedAttempts } : {}),
  });
  const saved = await artifacts.saveArtifact(ctx, {
    key,
    kind: 'data',
    content,
    contentType: 'application/json',
    taskId: review.parentTaskId,
    ...(ctx.runId !== undefined ? { runId: ctx.runId } : {}),
    ...(review.goalId !== undefined ? { goalId: review.goalId } : {}),
    // Reviewer text: never trusted, and meant for the retry that fixes the work.
    metadata: { reviewId: review.id, retryVisible: true },
  });
  return saved.artifact.id;
}

/** The document as JSON within `MAX_FINDINGS_ARTIFACT_BYTES`, dropping the least severe findings first. */
function boundFindings(doc: FindingsDocument): string {
  let current = doc;
  let text = JSON.stringify(current);
  while (Buffer.byteLength(text, 'utf8') > MAX_FINDINGS_ARTIFACT_BYTES) {
    // The reviewer whose last (least severe) finding is least severe loses it.
    let pick = -1;
    for (let i = 0; i < current.reviewers.length; i++) {
      const last = current.reviewers[i]!.findings.at(-1);
      if (last === undefined) continue;
      const pickLast = pick < 0 ? undefined : current.reviewers[pick]!.findings.at(-1);
      if (pickLast === undefined || SEVERITY_ORDER[last.severity] >= SEVERITY_ORDER[pickLast.severity]) pick = i;
    }
    if (pick < 0) break;
    current = {
      ...current,
      reviewers: current.reviewers.map((r, i) => (i === pick ? { ...r, findings: r.findings.slice(0, -1) } : r)),
      truncated: true,
    };
    text = JSON.stringify(current);
  }
  return text;
}
