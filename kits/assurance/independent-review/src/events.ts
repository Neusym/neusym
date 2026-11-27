import { CONVERGENCE_PORT, type ConvergencePort } from '@nsym/contract-convergence';
import { DELEGATION_PORT, type DelegationPort } from '@nsym/contract-delegation';
import { NOTIFIER_PORT, type NotifierKitPort } from '@nsym/contract-notifier';
import {
  EVENT_REVIEW_COMPLETED,
  EVENT_REVIEW_DISAGREED,
  REVIEW_SIGNAL_KIND,
  REVIEW_VERDICT_OUTPUT_SCHEMA,
  type ReviewCompletedPayload,
  type ReviewDisagreedPayload,
  type ReviewerVerdictRecord,
  type ReviewRequestRecord,
  type ReviewStatus,
  type ReviewVerdictOutput,
} from '@nsym/contract-review';
import {
  EVENT_SIGNAL_RESOLVED,
  EVENT_TASK_CHANGED,
  isTerminalTaskStatus,
  TASKS_PORT,
  type SignalResolvedPayload,
  type TaskChangedPayload,
  type TasksPort,
} from '@nsym/contract-tasks';
import { validateJsonValue, type KitInstance } from '@nsym/sdk';
import { COLLECTION, INDEPENDENT_REVIEW_KIT, MAX_CAS_ATTEMPTS } from './constants.js';
import { isCasConflict } from './helpers.js';
import type { IndependentReviewRuntime } from './types.js';

export function createIndependentReviewEvents(rt: IndependentReviewRuntime): NonNullable<KitInstance['events']> {
  const { handles, defaultArbiterId } = rt;
  return {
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

        if (verdicts.length === curr.reviewerCount) {
          const allApprove = verdicts.every((v) => v.verdict === 'approve');
          const allReject = verdicts.every((v) => v.verdict === 'reject');
          if (allApprove) {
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
          } else if (allReject) {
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
