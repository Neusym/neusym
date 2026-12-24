import { ARTIFACTS_PORT, type ArtifactsPort } from '@neusym/contract-artifacts';
import type { ApprovalRecord } from '@neusym/contract-approvals';
import { BUDGET_PORT, type BudgetPort } from '@neusym/contract-budget';
import { GOALS_PORT, type GoalsPort } from '@neusym/contract-goals';
import { NOTIFIER_PORT, type NotifierKitPort } from '@neusym/contract-notifier';
import {
  actionArchiveArtifactIds,
  computeReviewBindingHash,
  REVIEW_PORT,
  type ReviewArtifactDigest,
  type ReviewPort,
} from '@neusym/contract-review';
import { sha256Hex, stableJson, type RuntimeContext, type WriteOp } from '@neusym/sdk';
import { APPROVAL_RULE_COUNTS_COLLECTION, APPROVALS_COLLECTION } from './constants.js';
import { decideApprovalAs } from './decide.js';
import { isCasConflict } from './helpers.js';
import type { ApprovalDecisionRule, ApprovalsRuntime } from './types.js';

/** How often one request's decision is tried when other requests of the same rule commit first. */
const MAX_COUNT_ATTEMPTS = 25;

/** A rule's count of decisions on one day (UTC), shared by every process on the store. */
interface RuleDayCount {
  readonly ruleId: string;
  readonly day: string;
  readonly count: number;
}

/** Whether a rule's `toolNames` (exact names, or `prefix.*`) name the tool. */
export const ruleNamesTool = (rule: ApprovalDecisionRule, toolName: string): boolean =>
  rule.toolNames.some((n) => (n.endsWith('.*') ? toolName.startsWith(n.slice(0, -1)) : n === toolName));

/**
 * The binding of an independent review of exactly this call, as the review gate computes it: the
 * tool, the digests of the archives its arguments name (those that exist), and its arguments.
 */
const reviewBindingOf = async (rt: ApprovalsRuntime, ctx: RuntimeContext, toolName: string, args: Readonly<Record<string, unknown>>): Promise<string> => {
  const artifacts = rt.handles.getPort<ArtifactsPort>(ARTIFACTS_PORT);
  const digests: ReviewArtifactDigest[] = [];
  for (const id of actionArchiveArtifactIds(args)) {
    const art = await artifacts?.getArtifact(ctx, id);
    if (art) digests.push({ artifactId: art.id, sha256: art.sha256 });
  }
  return computeReviewBindingHash({ subjectKind: 'action', subjectId: toolName, artifactDigests: digests, argsHash: sha256Hex(stableJson(args)) });
};

/** Why the rule does not decide this request, or undefined when it does. */
const whyNot = async (
  rt: ApprovalsRuntime,
  ctx: RuntimeContext,
  rule: ApprovalDecisionRule,
  record: ApprovalRecord,
  args: Readonly<Record<string, unknown>>
): Promise<string | undefined> => {
  if (!ruleNamesTool(rule, record.toolName)) return 'tool';
  if ((record.escalations ?? []).some((code) => !(rule.escalations ?? []).includes(code))) return 'escalation';
  if (rule.goalLabels !== undefined && Object.keys(rule.goalLabels).length > 0) {
    const goal = record.goalId !== undefined ? await rt.handles.getPort<GoalsPort>(GOALS_PORT)?.getGoal(ctx, record.goalId) : undefined;
    const labels = goal?.labels ?? {};
    if (Object.entries(rule.goalLabels).some(([k, v]) => labels[k] !== v)) return 'goal labels';
  }
  if (rule.requireApprovedReview === true) {
    const review = rt.handles.getPort<ReviewPort>(REVIEW_PORT);
    const latest = review ? await review.getLatestForBinding(ctx, await reviewBindingOf(rt, ctx, record.toolName, args)) : undefined;
    if (latest?.status !== 'approved') return 'review';
  }
  return undefined;
};

/**
 * The write that raises the rule's count for today, or undefined when today's count has reached
 * `maxPerDay` (the request then waits for a person). Written in the decision's own commit, against
 * the version read here, so two processes can never both take the last place.
 */
const countWriteFor = async (rt: ApprovalsRuntime, ctx: RuntimeContext, rule: ApprovalDecisionRule): Promise<WriteOp | 'full' | undefined> => {
  if (rule.maxPerDay === undefined) return undefined;
  const day = ctx.nowIso().slice(0, 10);
  const id = `${rule.id}:${day}`;
  const doc = await rt.handles.storeFor(ctx).get<RuleDayCount>(APPROVAL_RULE_COUNTS_COLLECTION, id);
  const count = doc?.data.count ?? 0;
  if (count >= rule.maxPerDay) return 'full';
  const next: RuleDayCount = { ruleId: rule.id, day, count: count + 1 };
  return {
    kind: 'put',
    collection: APPROVAL_RULE_COUNTS_COLLECTION,
    id,
    data: next as unknown as Record<string, unknown>,
    expectedVersion: doc?.version ?? 0,
  };
};

/**
 * Approves `record` as `rule:<id>` and raises the rule's count for today in the same commit; `full`
 * when today's count has reached `maxPerDay`. Losing that commit to another request of the same rule
 * says nothing about this one, so it counts again and tries again, as often as there may be others.
 */
const decideByRule = async (
  rt: ApprovalsRuntime,
  ctx: RuntimeContext,
  rule: ApprovalDecisionRule,
  record: ApprovalRecord
): Promise<ApprovalRecord | 'full'> => {
  for (let attempt = 1; ; attempt++) {
    const countWrite = await countWriteFor(rt, ctx, rule);
    if (countWrite === 'full') return 'full';
    try {
      return await decideApprovalAs(
        rt,
        ctx,
        record.id,
        {
          decision: 'approved',
          reason: `Approved by the workspace's decision rule "${rule.id}".`,
          ...(record.targetStateHash !== undefined ? { currentTargetStateHash: record.targetStateHash } : {}),
        },
        { ruleId: rule.id, ...(countWrite !== undefined ? { countWrite } : {}) }
      );
    } catch (err) {
      if (countWrite === undefined || !isCasConflict(err) || attempt >= MAX_COUNT_ATTEMPTS) throw err;
    }
  }
};

/**
 * Applies the workspace's decision rules to a request that just opened: the first rule that names
 * the request's tool, finds every label it asks for on the request's goal, and (when it asks for one)
 * an approved independent review of exactly this call, approves it as the actor `rule:<id>`, unless
 * the rule has reached `maxPerDay` today. A request another check sent to a person (its `escalations`,
 * such as an action that cannot be undone) is decided only by a rule that names every such code in its
 * own `escalations`: naming a tool never overrides a check that singled this call out. Nothing is decided while the kill switch is on, nor a request
 * that needs several approvers (a rule is one approver, never several). A rule only approves: a request
 * no rule decides, or one whose decision fails (it went stale meanwhile), waits for a person as before.
 * Returns the request as it stands.
 */
export async function applyDecisionRules(
  rt: ApprovalsRuntime,
  ctx: RuntimeContext,
  record: ApprovalRecord,
  args: Readonly<Record<string, unknown>>
): Promise<ApprovalRecord> {
  if (rt.decisionRules.length === 0 || record.status !== 'pending') return record;
  if ((record.requiredApprovers ?? 1) > 1) return record;
  if (await rt.handles.getPort<BudgetPort>(BUDGET_PORT)?.isKillSwitchEnabled(ctx)) return record;
  for (const rule of rt.decisionRules) {
    if ((await whyNot(rt, ctx, rule, record, args)) !== undefined) continue;
    try {
      const decided = await decideByRule(rt, ctx, rule, record);
      if (decided === 'full') continue;
      await rt.handles
        .getPort<NotifierKitPort>(NOTIFIER_PORT)
        ?.notify(ctx, {
          tenantId: ctx.tenantId,
          kind: 'approval_decided',
          ref: record.id,
          title: `Approved by rule "${rule.id}": ${record.toolName}`,
          summary: `Request "${record.id}" for "${record.toolName}" was approved by the decision rule "${rule.id}", not by a person.`,
          ...(record.taskId !== undefined ? { taskId: record.taskId } : {}),
          ...(record.goalId !== undefined ? { goalId: record.goalId } : {}),
          metadata: { approvalId: record.id, ruleId: rule.id, toolName: record.toolName },
        })
        .catch(() => undefined);
      return decided;
    } catch {
      // Stale, expired, or decided by someone else meanwhile: a person decides.
      return (await rt.handles.storeFor(ctx).get<ApprovalRecord>(APPROVALS_COLLECTION, record.id))?.data ?? record;
    }
  }
  return record;
}
