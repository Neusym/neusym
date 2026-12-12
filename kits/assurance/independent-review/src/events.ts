import { CONVERGENCE_PORT, type ConvergencePort } from '@neusym/contract-convergence';
import { DELEGATION_PORT, type DelegationPort } from '@neusym/contract-delegation';
import { NOTIFIER_PORT, type NotifierKitPort } from '@neusym/contract-notifier';
import {
  EVENT_REVIEW_COMPLETED,
  EVENT_REVIEW_DISAGREED,
  REVIEW_SIGNAL_KIND,
  REVIEW_VERDICT_OUTPUT_SCHEMA,
  type ReviewCompletedPayload,
  type ReviewDisagreedPayload,
  type ReviewerVerdictRecord,
  type ReviewQuorumMode,
  type ReviewRequestRecord,
  type ReviewStatus,
  type ReviewVerdictOutput,
} from '@neusym/contract-review';
import { TIMER_SIGNAL_KIND } from '@neusym/contract-scheduler';
import {
  EVENT_SIGNAL_RESOLVED,
  EVENT_TASK_CHANGED,
  isTerminalTaskStatus,
  TASKS_PORT,
  type SignalResolvedPayload,
  type TaskChangedPayload,
  type TasksPort,
} from '@neusym/contract-tasks';
import { validateJsonValue, type KitInstance, type RuntimeContext } from '@neusym/sdk';
import {
  COLLECTION,
  INDEPENDENT_REVIEW_KIT,
  MAX_CAS_ATTEMPTS,
  REVIEW_TIMEOUT_TIMER_PREFIX,
} from './constants.js';
import { isCasConflict } from './helpers.js';
import type { IndependentReviewRuntime } from './types.js';
import { distinctModelsViolationAtSettle } from './reviews.js';

function settleVerdictQuorum(
  verdicts: readonly ReviewerVerdictRecord[],
  reviewerCount: number,
  quorumMode: ReviewQuorumMode,
  minApproveCount: number | undefined
): 'approved' | 'rejected' | 'disagreed' {
  const approveCount = verdicts.filter((v) => v.verdict === 'approve').length;
  const rejectCount = verdicts.filter((v) => v.verdict === 'reject').length;
  if (quorumMode === 'majority') {
    const majority = Math.floor(reviewerCount / 2) + 1;
    if (approveCount >= majority) return 'approved';
    if (rejectCount >= majority) return 'rejected';
    return 'disagreed';
  }
  if (quorumMode === 'threshold') {
    const needed = Math.min(reviewerCount, Math.max(1, minApproveCount ?? reviewerCount));
    if (approveCount >= needed) return 'approved';
    // Rejected once so many reviewers rejected that `needed` approvals can no longer be reached.
    if (rejectCount > reviewerCount - needed) return 'rejected';
    return 'disagreed';
  }
  if (approveCount === reviewerCount) return 'approved';
  if (rejectCount === reviewerCount) return 'rejected';
  return 'disagreed';
}

export function createIndependentReviewEvents(rt: IndependentReviewRuntime): NonNullable<KitInstance['events']> {
  const { handles, defaultArbiterId } = rt;

  const escalateReviewRecord = async (ctx: RuntimeContext, record: ReviewRequestRecord, summary: string) => {
    const store = handles.storeFor(ctx);
    const delegation = handles.getPort<DelegationPort>(DELEGATION_PORT);
    const arbiterId = record.arbiterId ?? defaultArbiterId;
    if (delegation && record.parentTaskId !== undefined && arbiterId !== undefined) {
      const dispute = await delegation
        .raiseDispute(ctx, {
          taskId: record.parentTaskId,
          topic: `Independent review ${record.status} on ${record.subjectKind}:${record.subjectId}`,
          arbiterId,
          positions:
            record.reviewerVerdicts.length >= 2
              ? record.reviewerVerdicts.map((v) => ({
                  agentId: `reviewer-${v.reviewerIndex + 1}`,
                  proposal: v.verdict,
                  rationale: v.findings.map((f) => f.summary).join('; ') || v.verdict,
                }))
              : Array.from({ length: Math.max(2, record.reviewerCount) }, (_, idx) => {
                  const v = record.reviewerVerdicts.find((rv) => rv.reviewerIndex === idx);
                  return v
                    ? {
                        agentId: `reviewer-${idx + 1}`,
                        proposal: v.verdict,
                        rationale: v.findings.map((f) => f.summary).join('; ') || v.verdict,
                      }
                    : {
                        agentId: `reviewer-${idx + 1}`,
                        proposal: 'timed_out',
                        rationale: summary,
                      };
                }),
        })
        .catch(() => undefined);
      if (dispute?.id !== undefined) {
        for (let attempt = 1; attempt <= MAX_CAS_ATTEMPTS; attempt++) {
          const latestDoc = await store.get<ReviewRequestRecord>(COLLECTION, record.id);
          if (!latestDoc || latestDoc.data.disputeId !== undefined) break;
          const withDispute: ReviewRequestRecord = {
            ...latestDoc.data,
            disputeId: dispute.id,
            updatedAt: ctx.nowIso(),
          };
          try {
            await store.commit({
              writes: [
                {
                  kind: 'put',
                  collection: COLLECTION,
                  id: record.id,
                  data: withDispute as unknown as Record<string, unknown>,
                  expectedVersion: latestDoc.version,
                },
              ],
            });
            break;
          } catch (err) {
            if (!isCasConflict(err)) break;
          }
        }
      }
    }
    const notifier = handles.getPort<NotifierKitPort>(NOTIFIER_PORT);
    if (notifier) {
      await notifier
        .notify(ctx, {
          tenantId: ctx.tenantId,
          kind: 'escalation',
          ref: record.id,
          title: `Independent review ${record.status}: ${record.subjectId}`,
          summary,
          ...(record.parentTaskId !== undefined ? { taskId: record.parentTaskId } : {}),
          ...(record.goalId !== undefined ? { goalId: record.goalId } : {}),
        })
        .catch(() => undefined);
    }
  };

  return {
    [EVENT_SIGNAL_RESOLVED]: async (ev, ctx) => {
      const signal = (ev.payload ?? {}) as Partial<SignalResolvedPayload>;
      if (signal.kind !== TIMER_SIGNAL_KIND || typeof signal.ref !== 'string') return;
      if (!signal.ref.startsWith(REVIEW_TIMEOUT_TIMER_PREFIX)) return;
      const reviewId = signal.ref.slice(REVIEW_TIMEOUT_TIMER_PREFIX.length);
      const store = handles.storeFor(ctx);

      let timedOutRecord: ReviewRequestRecord | undefined;
      for (let attempt = 1; attempt <= MAX_CAS_ATTEMPTS; attempt++) {
        const doc = await store.get<ReviewRequestRecord>(COLLECTION, reviewId);
        if (!doc || doc.data.status !== 'pending') return;
        const curr = doc.data;
        if (curr.expiresAtMs === undefined || ctx.nowMs() < curr.expiresAtMs) return;

        const now = ctx.nowIso();
        const updated: ReviewRequestRecord = {
          ...curr,
          status: 'timed_out',
          updatedAt: now,
        };
        try {
          await store.commit({
            writes: [
              {
                kind: 'put',
                collection: COLLECTION,
                id: curr.id,
                data: updated as unknown as Record<string, unknown>,
                expectedVersion: doc.version,
              },
            ],
            events: [
              {
                type: EVENT_REVIEW_DISAGREED,
                source: INDEPENDENT_REVIEW_KIT.id,
                traceId: ctx.traceId,
                payload: {
                  reviewId: curr.id,
                  subjectKind: curr.subjectKind,
                  subjectId: curr.subjectId,
                  bindingHash: curr.bindingHash,
                  reviewerCount: curr.reviewerCount,
                } satisfies ReviewDisagreedPayload,
              },
              {
                type: EVENT_SIGNAL_RESOLVED,
                source: INDEPENDENT_REVIEW_KIT.id,
                traceId: ctx.traceId,
                payload: {
                  kind: REVIEW_SIGNAL_KIND,
                  ref: curr.id,
                  ...(curr.parentTaskId !== undefined ? { taskId: curr.parentTaskId } : {}),
                  outcome: 'timed_out',
                  byClock: true,
                } satisfies SignalResolvedPayload,
              },
            ],
          });
          timedOutRecord = updated;
          break;
        } catch (err) {
          if (!isCasConflict(err)) throw err;
        }
      }
      if (timedOutRecord) {
        await escalateReviewRecord(
          ctx,
          timedOutRecord,
          `Review "${timedOutRecord.id}" timed out (${timedOutRecord.reviewerVerdicts.length}/${timedOutRecord.reviewerCount} verdicts received).`
        );
      }
    },
    [EVENT_TASK_CHANGED]: async (ev, ctx) => {
      const payload = (ev.payload ?? {}) as Partial<TaskChangedPayload>;
      if (typeof payload.taskId !== 'string' || payload.status === undefined) return;
      if (!isTerminalTaskStatus(payload.status)) return;

      const store = handles.storeFor(ctx);
      const pendingDocs = await store.query<ReviewRequestRecord>(COLLECTION, {
        index: 'by_status',
        values: ['pending'],
      });
      const matchedDoc = pendingDocs.find((d) => d.data.reviewerTaskIds.includes(payload.taskId!));
      if (!matchedDoc) return;

      const tasks = handles.requirePort<TasksPort>(TASKS_PORT);
      const reviewerTask = await tasks.getTask(ctx, payload.taskId);
      let parsedVerdict: ReviewVerdictOutput;
      if (
        payload.status === 'completed' &&
        reviewerTask?.structuredOutput !== undefined &&
        validateJsonValue(REVIEW_VERDICT_OUTPUT_SCHEMA, reviewerTask.structuredOutput).length === 0
      ) {
        parsedVerdict = reviewerTask.structuredOutput as ReviewVerdictOutput;
      } else {
        parsedVerdict = {
          verdict: 'escalate',
          findings: [
            {
              severity: 'high',
              summary: `Reviewer task did not complete cleanly: ${reviewerTask?.haltCode ?? payload.status}`,
            },
          ],
        };
      }

      let settledRecord: ReviewRequestRecord | undefined;
      for (let attempt = 1; ; attempt++) {
        const doc = await store.get<ReviewRequestRecord>(COLLECTION, matchedDoc.id);
        if (!doc || doc.data.status !== 'pending') return;
        const curr = doc.data;
        if (curr.reviewerVerdicts.some((v) => v.taskId === payload.taskId)) return;

        const reviewerIndex = curr.reviewerTaskIds.indexOf(payload.taskId);
        if (reviewerIndex < 0) return;

        const now = ctx.nowIso();
        const nextVerdict: ReviewerVerdictRecord = {
          reviewerIndex,
          taskId: payload.taskId,
          verdict: parsedVerdict.verdict,
          findings: parsedVerdict.findings,
          recordedAt: now,
        };
        const verdicts = [...curr.reviewerVerdicts, nextVerdict].sort((a, b) => a.reviewerIndex - b.reviewerIndex);
        let nextStatus: ReviewStatus = 'pending';
        const events: Array<{ type: string; source: string; traceId: string; payload: unknown }> = [];

        let distinctModelsViolation: string | undefined;
        if (verdicts.length === curr.reviewerCount) {
          let outcome = settleVerdictQuorum(
            verdicts,
            curr.reviewerCount,
            curr.quorumMode ?? rt.quorumMode,
            curr.minApproveCount ?? rt.minApproveCount
          );
          // Models not checkable at request: an approval stands only if the runs each used their own.
          if (outcome === 'approved' && curr.requireDistinctModels === true && curr.distinctModelsCheckedAt === 'settle') {
            distinctModelsViolation = await distinctModelsViolationAtSettle(rt, ctx, curr.reviewerTaskIds, curr.parentTaskId);
            if (distinctModelsViolation !== undefined) outcome = 'disagreed';
          }
          if (outcome === 'approved') {
            nextStatus = 'approved';
            events.push(
              {
                type: EVENT_REVIEW_COMPLETED,
                source: INDEPENDENT_REVIEW_KIT.id,
                traceId: ctx.traceId,
                payload: {
                  reviewId: curr.id,
                  subjectKind: curr.subjectKind,
                  subjectId: curr.subjectId,
                  bindingHash: curr.bindingHash,
                  status: 'approved',
                  reviewerCount: curr.reviewerCount,
                  resolvedByHuman: false,
                  ...(curr.parentTaskId !== undefined ? { parentTaskId: curr.parentTaskId } : {}),
                } satisfies ReviewCompletedPayload,
              },
              {
                type: EVENT_SIGNAL_RESOLVED,
                source: INDEPENDENT_REVIEW_KIT.id,
                traceId: ctx.traceId,
                payload: {
                  kind: REVIEW_SIGNAL_KIND,
                  ref: curr.id,
                  ...(curr.parentTaskId !== undefined ? { taskId: curr.parentTaskId } : {}),
                  outcome: 'approved',
                } satisfies SignalResolvedPayload,
              }
            );
          } else if (outcome === 'rejected') {
            nextStatus = 'rejected';
            events.push(
              {
                type: EVENT_REVIEW_COMPLETED,
                source: INDEPENDENT_REVIEW_KIT.id,
                traceId: ctx.traceId,
                payload: {
                  reviewId: curr.id,
                  subjectKind: curr.subjectKind,
                  subjectId: curr.subjectId,
                  bindingHash: curr.bindingHash,
                  status: 'rejected',
                  reviewerCount: curr.reviewerCount,
                  resolvedByHuman: false,
                  ...(curr.parentTaskId !== undefined ? { parentTaskId: curr.parentTaskId } : {}),
                } satisfies ReviewCompletedPayload,
              },
              {
                type: EVENT_SIGNAL_RESOLVED,
                source: INDEPENDENT_REVIEW_KIT.id,
                traceId: ctx.traceId,
                payload: {
                  kind: REVIEW_SIGNAL_KIND,
                  ref: curr.id,
                  ...(curr.parentTaskId !== undefined ? { taskId: curr.parentTaskId } : {}),
                  outcome: 'rejected',
                } satisfies SignalResolvedPayload,
              }
            );
          } else {
            nextStatus = 'disagreed';
            events.push({
              type: EVENT_REVIEW_DISAGREED,
              source: INDEPENDENT_REVIEW_KIT.id,
              traceId: ctx.traceId,
              payload: {
                reviewId: curr.id,
                subjectKind: curr.subjectKind,
                subjectId: curr.subjectId,
                bindingHash: curr.bindingHash,
                reviewerCount: curr.reviewerCount,
              } satisfies ReviewDisagreedPayload,
            });
          }
        }

        const updated: ReviewRequestRecord = {
          ...curr,
          reviewerVerdicts: verdicts,
          status: nextStatus,
          ...(distinctModelsViolation !== undefined ? { distinctModelsViolation } : {}),
          ...(nextStatus === 'approved' || nextStatus === 'rejected' ? { settledAt: now } : {}),
          updatedAt: now,
        };

        try {
          await store.commit({
            writes: [
              {
                kind: 'put',
                collection: COLLECTION,
                id: curr.id,
                data: updated as unknown as Record<string, unknown>,
                expectedVersion: doc.version,
              },
            ],
            events,
          });
          settledRecord = updated;
          break;
        } catch (err) {
          if (!isCasConflict(err) || attempt >= MAX_CAS_ATTEMPTS) throw err;
        }
      }

      if (!settledRecord) return;
      if (settledRecord.status === 'rejected') {
        const convergence = handles.getPort<ConvergencePort>(CONVERGENCE_PORT);
        const scopeId = settledRecord.goalId ?? settledRecord.parentTaskId;
        if (convergence && scopeId) {
          const findings = settledRecord.reviewerVerdicts.flatMap((v) => v.findings);
          const sigs = findings.map((f) => `${f.severity}:${f.summary.slice(0, 80)}`);
          await convergence
            .recordAttempt(ctx, {
              scopeId,
              attemptKey: `review:${settledRecord.id}`,
              ...(settledRecord.parentTaskId !== undefined ? { taskId: settledRecord.parentTaskId } : {}),
              stageReached: 'independent_review',
              failureSignatures: sigs.length > 0 ? sigs : ['REVIEW_REJECTED'],
              saw: findings.map((f) => `[${f.severity}] ${f.summary}`).join('; ') || 'Rejected by independent reviewers.',
            })
            .catch(() => undefined);
        }
      } else if (settledRecord.status === 'disagreed') {
        const delegation = handles.getPort<DelegationPort>(DELEGATION_PORT);
        const arbiterId = settledRecord.arbiterId ?? defaultArbiterId;
        if (delegation && settledRecord.parentTaskId !== undefined && arbiterId !== undefined) {
          const dispute = await delegation
            .raiseDispute(ctx, {
              taskId: settledRecord.parentTaskId,
              topic: `Independent review disagreement on ${settledRecord.subjectKind}:${settledRecord.subjectId}`,
              arbiterId,
              positions: settledRecord.reviewerVerdicts.map((v) => ({
                agentId: `reviewer-${v.reviewerIndex + 1}`,
                proposal: v.verdict,
                rationale: v.findings.map((f) => f.summary).join('; ') || v.verdict,
              })),
            })
            .catch(() => undefined);
          if (dispute?.id !== undefined) {
            for (let attempt = 1; attempt <= MAX_CAS_ATTEMPTS; attempt++) {
              const latestDoc = await store.get<ReviewRequestRecord>(COLLECTION, settledRecord.id);
              if (!latestDoc || latestDoc.data.disputeId !== undefined) break;
              const withDispute: ReviewRequestRecord = {
                ...latestDoc.data,
                disputeId: dispute.id,
                updatedAt: ctx.nowIso(),
              };
              try {
                await store.commit({
                  writes: [
                    {
                      kind: 'put',
                      collection: COLLECTION,
                      id: settledRecord.id,
                      data: withDispute as unknown as Record<string, unknown>,
                      expectedVersion: latestDoc.version,
                    },
                  ],
                });
                settledRecord = withDispute;
                break;
              } catch (err) {
                if (!isCasConflict(err)) break;
              }
            }
          }
        }
        const notifier = handles.getPort<NotifierKitPort>(NOTIFIER_PORT);
        if (notifier) {
          await notifier
            .notify(ctx, {
              id: `review-disagreed:${settledRecord.id}`,
              tenantId: ctx.tenantId,
              kind: 'escalation',
              ref: settledRecord.id,
              title: `Independent review disagreed on ${settledRecord.subjectId}`,
              summary: `Review ${settledRecord.id} split across ${settledRecord.reviewerCount} reviewers and requires human arbitration.`,
              metadata: {
                reviewId: settledRecord.id,
                subjectKind: settledRecord.subjectKind,
                subjectId: settledRecord.subjectId,
                bindingHash: settledRecord.bindingHash,
              },
            })
            .catch(() => undefined);
        }
      }
    },
  };
}
