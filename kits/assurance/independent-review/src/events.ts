import { CONVERGENCE_PORT, type ConvergencePort } from '@neusym/contract-convergence';
import { DELEGATION_PORT, type DelegationPort } from '@neusym/contract-delegation';
import { NOTIFIER_PORT, type NotifierKitPort } from '@neusym/contract-notifier';
import {
  CODE_INDEPENDENT_REVIEW_TIMED_OUT,
  EVENT_REVIEW_COMPLETED,
  EVENT_REVIEW_DISAGREED,
  REVIEW_SIGNAL_KIND,
  REVIEW_VERDICT_OUTPUT_SCHEMA,
  type FailedReviewerTaskRecord,
  type ReviewCompletedPayload,
  type ReviewDisagreedPayload,
  type ReviewerVerdictRecord,
  type ReviewQuorumMode,
  type ReviewRequestRecord,
  type ReviewStatus,
  type ReviewVerdictOutput,
} from '@neusym/contract-review';
import { SCHEDULER_PORT, TIMER_SIGNAL_KIND, type SchedulerPort } from '@neusym/contract-scheduler';
import {
  EVENT_SIGNAL_RESOLVED,
  EVENT_TASK_CHANGED,
  isTerminalTaskStatus,
  TASKS_PORT,
  type SignalResolvedPayload,
  type TaskChangedPayload,
  type TaskRecord,
  type TasksPort,
} from '@neusym/contract-tasks';
import { narrowestCapture, validateJsonValue, type KitInstance, type RuntimeContext } from '@neusym/sdk';
import { COLLECTION, INDEPENDENT_REVIEW_KIT, MAX_CAS_ATTEMPTS } from './constants.js';
import { isCasConflict, reviewIdOfTimer, timeoutTimerId } from './helpers.js';
import type { IndependentReviewRuntime } from './types.js';
import { distinctModelsViolationAtSettle, namedReviewersViolationAtSettle } from './reviews.js';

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

  const commitRecord = async (
    ctx: RuntimeContext,
    next: ReviewRequestRecord,
    expectedVersion: number,
    events: readonly { type: string; source: string; traceId: string; payload: unknown }[] = []
  ) =>
    handles.storeFor(ctx).commit({
      writes: [
        {
          kind: 'put',
          collection: COLLECTION,
          id: next.id,
          data: next as unknown as Record<string, unknown>,
          expectedVersion,
        },
      ],
      events: [...events],
    });

  /**
   * Sets the timer of a deadline that moved, as deep in its event chain as the review's first one, so
   * moving it never brings the review nearer the event depth limit. Idempotent: a timer per deadline.
   */
  const scheduleDeadline = async (ctx: RuntimeContext, reviewId: string, dueAtMs: number) => {
    const scheduler = handles.getPort<SchedulerPort>(SCHEDULER_PORT);
    await scheduler?.scheduleTimer(ctx, {
      id: timeoutTimerId(reviewId, dueAtMs),
      dueAtMs,
      purpose: 'independent-review-timeout',
      continues: timeoutTimerId(reviewId),
    });
  };

  const settledEvents = (
    ctx: RuntimeContext,
    curr: ReviewRequestRecord,
    outcome: 'approved' | 'rejected',
    byClock = false
  ): { type: string; source: string; traceId: string; payload: unknown }[] => [
    {
      type: EVENT_REVIEW_COMPLETED,
      source: INDEPENDENT_REVIEW_KIT.id,
      traceId: ctx.traceId,
      payload: {
        reviewId: curr.id,
        subjectKind: curr.subjectKind,
        subjectId: curr.subjectId,
        bindingHash: curr.bindingHash,
        status: outcome,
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
        outcome,
        ...(byClock ? { byClock: true } : {}),
      } satisfies SignalResolvedPayload,
    },
  ];

  /** What follows a rejection: the findings go to the convergence record of the work's scope. */
  const afterRejected = async (ctx: RuntimeContext, settledRecord: ReviewRequestRecord) => {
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
  };

  /** A reviewer's verdict when its task ended with a valid one, else undefined. */
  const validVerdictOf = (status: string, task: TaskRecord | undefined): ReviewVerdictOutput | undefined =>
    status === 'completed' &&
    task?.structuredOutput !== undefined &&
    validateJsonValue(REVIEW_VERDICT_OUTPUT_SCHEMA, task.structuredOutput).length === 0
      ? (task.structuredOutput as ReviewVerdictOutput)
      : undefined;

  /**
   * Creates the task that takes a failed reviewer's place: the same prompt, context, procedure input,
   * role, agent and goal (so its spend goes to the same review goal), under the id the review already
   * lists. A task already there (this ran before, or another process got here first) is kept. The task
   * belongs to the failed one's session and captures no more than it did.
   */
  const createReplacement = async (ctx: RuntimeContext, failed: TaskRecord, replacementId: string): Promise<void> => {
    const tasks = handles.requirePort<TasksPort>(TASKS_PORT);
    const { sessionId: _endedIn, ...rest } = ctx;
    const createCtx: RuntimeContext = {
      ...rest,
      capture: narrowestCapture(ctx.capture, failed.capture),
      ...(failed.sessionId !== undefined ? { sessionId: failed.sessionId } : {}),
    };
    try {
      await tasks.createTask(createCtx, {
        id: replacementId,
        prompt: failed.prompt,
        contextItems: failed.contextItems,
        ...(failed.outputSchema !== undefined ? { outputSchema: failed.outputSchema } : {}),
        ...(failed.procedureInput !== undefined ? { procedureInput: { ...failed.procedureInput } } : {}),
        ...(failed.goalId !== undefined ? { goalId: failed.goalId } : {}),
        ...(failed.scopeId !== undefined ? { scopeId: failed.scopeId } : {}),
        ...(failed.workerRole !== undefined ? { workerRole: failed.workerRole } : {}),
        ...(failed.agentDefId !== undefined ? { agentDefId: failed.agentDefId } : {}),
        ...(failed.agentDefName !== undefined ? { agentDefName: failed.agentDefName } : {}),
        ...(failed.priority !== undefined ? { priority: failed.priority } : {}),
        ...(failed.urgency !== undefined ? { urgency: failed.urgency } : {}),
      });
    } catch (err) {
      if ((await tasks.getTask(ctx, replacementId)) === undefined) throw err;
    }
  };

  type ReplaceOutcome = 'replaced' | 'not_replaced' | 'stale';

  /**
   * Gives a reviewer whose task ended without a valid verdict a replacement task, when the review
   * allows one more (`reviewerRetries`) and the halt code is not one another try cannot help
   * (`noRetryHaltCodes`, `STOPPED_HALT_CODES`). A task acts for the actor whose context creates it, so
   * one ended by another actor (an operator, a sweep) is not replaced: its replacement would run with
   * that actor's rights. The review is updated first, so a replacement that ends quickly always
   * finds itself listed; a task that cannot be created is recorded as that reviewer's missing verdict.
   */
  const replaceReviewer = async (
    ctx: RuntimeContext,
    reviewId: string,
    failed: TaskRecord | undefined,
    ended: { readonly taskId: string; readonly status: string; readonly haltCode?: string }
  ): Promise<ReplaceOutcome> => {
    if (failed === undefined || rt.isNoRetryHaltCode(ended.haltCode)) return 'not_replaced';
    if (failed.actorId !== ctx.actorId) return 'not_replaced';
    const store = handles.storeFor(ctx);
    for (let attempt = 1; ; attempt++) {
      const doc = await store.get<ReviewRequestRecord>(COLLECTION, reviewId);
      if (!doc || doc.data.status !== 'pending') return 'stale';
      const curr = doc.data;
      const reviewerIndex = curr.reviewerTaskIds.indexOf(ended.taskId);
      if (reviewerIndex < 0) return 'stale';
      const earlier = (curr.failedReviewerTasks ?? []).filter((f) => f.reviewerIndex === reviewerIndex).length;
      if (earlier >= (curr.reviewerRetries ?? 0)) return 'not_replaced';

      // A predictable id per reviewer and try: `<reviewId>-r<n>-a<try>`.
      const replacementId = `${curr.id}-r${reviewerIndex + 1}-a${earlier + 2}`;
      const now = ctx.nowIso();
      const failedRecord: FailedReviewerTaskRecord = {
        reviewerIndex,
        taskId: ended.taskId,
        status: ended.status,
        ...(ended.haltCode !== undefined ? { haltCode: ended.haltCode } : {}),
        endedAt: now,
        replacedBy: replacementId,
      };
      // The replacement gets the whole timeout from now: the time the failed try took gave nothing.
      const expiresAtMs =
        curr.expiresAtMs !== undefined && curr.reviewTimeoutMs !== undefined
          ? Math.max(curr.expiresAtMs, ctx.nowMs() + curr.reviewTimeoutMs)
          : curr.expiresAtMs;
      const next: ReviewRequestRecord = {
        ...curr,
        reviewerTaskIds: curr.reviewerTaskIds.map((id, i) => (i === reviewerIndex ? replacementId : id)),
        failedReviewerTasks: [...(curr.failedReviewerTasks ?? []), failedRecord],
        ...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
        updatedAt: now,
      };
      try {
        await commitRecord(ctx, next, doc.version);
      } catch (err) {
        if (!isCasConflict(err) || attempt >= MAX_CAS_ATTEMPTS) throw err;
        continue;
      }
      try {
        await createReplacement(ctx, failed, replacementId);
      } catch (err) {
        const code = typeof (err as { code?: unknown }).code === 'string' ? (err as { code: string }).code : 'REVIEWER_RETRY_FAILED';
        await recordVerdict(ctx, reviewId, replacementId, undefined, { status: 'failed', haltCode: code });
        return 'replaced';
      }
      if (expiresAtMs !== undefined && expiresAtMs !== curr.expiresAtMs) {
        // Not set now, it is set when the timer of the deadline before fires (below).
        await scheduleDeadline(ctx, curr.id, expiresAtMs).catch(() => undefined);
      }
      return 'replaced';
    }
  };

  /**
   * Records one reviewer's verdict, or its missing verdict (`noVerdict`), and settles the review once
   * every reviewer has one.
   */
  const recordVerdict = async (
    ctx: RuntimeContext,
    reviewId: string,
    taskId: string,
    verdict: ReviewVerdictOutput | undefined,
    noVerdict?: { readonly status: string; readonly haltCode?: string }
  ): Promise<void> => {
    const store = handles.storeFor(ctx);
    let settledRecord: ReviewRequestRecord | undefined;
    for (let attempt = 1; ; attempt++) {
      const doc = await store.get<ReviewRequestRecord>(COLLECTION, reviewId);
      if (!doc || doc.data.status !== 'pending') return;
      const curr = doc.data;
      if (curr.reviewerVerdicts.some((v) => v.taskId === taskId)) return;

      const reviewerIndex = curr.reviewerTaskIds.indexOf(taskId);
      if (reviewerIndex < 0) return;
      if (curr.reviewerVerdicts.some((v) => v.reviewerIndex === reviewerIndex)) return;

      const now = ctx.nowIso();
      const tries = (curr.failedReviewerTasks ?? []).filter((f) => f.reviewerIndex === reviewerIndex).length + 1;
      const missing = noVerdict ?? { status: 'failed' };
      const nextVerdict: ReviewerVerdictRecord =
        verdict !== undefined
          ? { reviewerIndex, taskId, verdict: verdict.verdict, findings: verdict.findings, recordedAt: now }
          : {
              reviewerIndex,
              taskId,
              verdict: 'escalate',
              findings: [
                {
                  severity: 'high',
                  summary: `Reviewer task did not complete cleanly: ${missing.haltCode ?? missing.status} (reviewer ${reviewerIndex + 1}, task ${taskId}, ${tries} ${tries === 1 ? 'try' : 'tries'}).`,
                },
              ],
              recordedAt: now,
              noVerdict: { status: missing.status, ...(missing.haltCode !== undefined ? { haltCode: missing.haltCode } : {}) },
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
        // A missing verdict never counts towards an approval (it is `escalate`); under `reject` a
        // review it keeps from approval is rejected instead of waiting for a person.
        if (outcome !== 'approved' && curr.onMissingVerdict === 'reject' && verdicts.some((v) => v.noVerdict !== undefined)) {
          outcome = 'rejected';
        }
        // Models not checkable at request, or of reviewers asked for by name (resolved when each run
        // started): an approval stands only if the runs each used their own. Only the runs that gave a
        // verdict are read.
        const named = curr.reviewerAgentDefNames !== undefined;
        if (outcome === 'approved' && curr.requireDistinctModels === true && (curr.distinctModelsCheckedAt === 'settle' || named)) {
          const violation = curr.distinctModelsCheckedAt === 'settle' ? distinctModelsViolationAtSettle : namedReviewersViolationAtSettle;
          distinctModelsViolation = await violation(rt, ctx, verdicts.filter((v) => v.noVerdict === undefined), curr.parentTaskId);
          if (distinctModelsViolation !== undefined) outcome = 'disagreed';
        }
        if (outcome === 'approved' || outcome === 'rejected') {
          nextStatus = outcome;
          events.push(...settledEvents(ctx, curr, outcome));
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
        await commitRecord(ctx, updated, doc.version, events);
        settledRecord = updated;
        break;
      } catch (err) {
        if (!isCasConflict(err) || attempt >= MAX_CAS_ATTEMPTS) throw err;
      }
    }

    if (!settledRecord) return;
    if (settledRecord.status === 'rejected') {
      await afterRejected(ctx, settledRecord);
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
              await commitRecord(ctx, withDispute, latestDoc.version);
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
  };

  /**
   * When the reviewers without a verdict wait in the queue for a model provider's limit to reset
   * (their task's `notBefore`), the latest such reset, else undefined: the review gives them the full
   * timeout from then, so it never times out only because a reviewer waited for a limit.
   */
  const latestLimitReset = async (ctx: RuntimeContext, curr: ReviewRequestRecord): Promise<number | undefined> => {
    const tasks = handles.requirePort<TasksPort>(TASKS_PORT);
    let latest: number | undefined;
    for (const [i, taskId] of curr.reviewerTaskIds.entries()) {
      if (curr.reviewerVerdicts.some((v) => v.reviewerIndex === i)) continue;
      const task = await tasks.getTask(ctx, taskId);
      if (task?.status !== 'queued' || task.notBefore === undefined) continue;
      const at = Date.parse(task.notBefore);
      if (Number.isFinite(at) && (latest === undefined || at > latest)) latest = at;
    }
    return latest;
  };

  return {
    [EVENT_SIGNAL_RESOLVED]: async (ev, ctx) => {
      const signal = (ev.payload ?? {}) as Partial<SignalResolvedPayload>;
      if (signal.kind !== TIMER_SIGNAL_KIND || typeof signal.ref !== 'string') return;
      const reviewId = reviewIdOfTimer(signal.ref);
      if (reviewId === undefined) return;
      const store = handles.storeFor(ctx);
      const tasks = handles.requirePort<TasksPort>(TASKS_PORT);

      let timedOutRecord: ReviewRequestRecord | undefined;
      for (let attempt = 1; attempt <= MAX_CAS_ATTEMPTS; attempt++) {
        const doc = await store.get<ReviewRequestRecord>(COLLECTION, reviewId);
        if (!doc || doc.data.status !== 'pending') return;
        const curr = doc.data;
        if (curr.expiresAtMs === undefined) return;
        if (ctx.nowMs() < curr.expiresAtMs) {
          // The deadline moved after this timer was set. Its own timer is there, unless setting it
          // failed: this one is then the last that knows of the deadline.
          await scheduleDeadline(ctx, curr.id, curr.expiresAtMs);
          return;
        }

        const now = ctx.nowIso();
        const resetAt = curr.reviewTimeoutMs !== undefined ? await latestLimitReset(ctx, curr) : undefined;
        if (resetAt !== undefined && resetAt + curr.reviewTimeoutMs! > ctx.nowMs()) {
          const expiresAtMs = resetAt + curr.reviewTimeoutMs!;
          try {
            await commitRecord(ctx, { ...curr, expiresAtMs, updatedAt: now }, doc.version);
          } catch (err) {
            if (!isCasConflict(err)) throw err;
            continue;
          }
          // Refused, this delivery is tried again, and then sets the timer of the moved deadline (above).
          await scheduleDeadline(ctx, curr.id, expiresAtMs);
          return;
        }

        let updated: ReviewRequestRecord;
        let events: { type: string; source: string; traceId: string; payload: unknown }[];
        if (curr.onMissingVerdict === 'reject') {
          // Nothing waits for a person: every reviewer that has not answered gets a missing verdict.
          const missing: ReviewerVerdictRecord[] = [];
          for (const [i, taskId] of curr.reviewerTaskIds.entries()) {
            if (curr.reviewerVerdicts.some((v) => v.reviewerIndex === i)) continue;
            const status = (await tasks.getTask(ctx, taskId))?.status ?? 'unknown';
            missing.push({
              reviewerIndex: i,
              taskId,
              verdict: 'escalate',
              findings: [
                {
                  severity: 'high',
                  summary: `Reviewer ${i + 1} gave no verdict before the review timed out: ${CODE_INDEPENDENT_REVIEW_TIMED_OUT} (task ${taskId} was ${status}).`,
                },
              ],
              recordedAt: now,
              noVerdict: { status, haltCode: CODE_INDEPENDENT_REVIEW_TIMED_OUT },
            });
          }
          updated = {
            ...curr,
            reviewerVerdicts: [...curr.reviewerVerdicts, ...missing].sort((a, b) => a.reviewerIndex - b.reviewerIndex),
            status: 'rejected',
            settledAt: now,
            updatedAt: now,
          };
          events = settledEvents(ctx, curr, 'rejected', true);
        } else {
          updated = {
            ...curr,
            status: 'timed_out',
            updatedAt: now,
          };
          events = [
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
          ];
        }
        try {
          await commitRecord(ctx, updated, doc.version, events);
          timedOutRecord = updated;
          break;
        } catch (err) {
          if (!isCasConflict(err)) throw err;
        }
      }
      if (timedOutRecord?.status === 'rejected') {
        await afterRejected(ctx, timedOutRecord);
      } else if (timedOutRecord) {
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
      const taskId = payload.taskId;

      const store = handles.storeFor(ctx);
      const pendingDocs = await store.query<ReviewRequestRecord>(COLLECTION, {
        index: 'by_status',
        values: ['pending'],
      });
      const tasks = handles.requirePort<TasksPort>(TASKS_PORT);
      const matchedDoc = pendingDocs.find((d) => d.data.reviewerTaskIds.includes(taskId));
      if (!matchedDoc) {
        // A replaced reviewer's event seen again (a redelivery after the review was updated but
        // before its replacement was created): make sure the replacement exists.
        for (const d of pendingDocs) {
          const replaced = d.data.failedReviewerTasks?.find((f) => f.taskId === taskId && f.replacedBy !== undefined);
          if (replaced === undefined || !d.data.reviewerTaskIds.includes(replaced.replacedBy!)) continue;
          if ((await tasks.getTask(ctx, replaced.replacedBy!)) !== undefined) return;
          const failed = await tasks.getTask(ctx, taskId);
          if (failed !== undefined) await createReplacement(ctx, failed, replaced.replacedBy!);
          return;
        }
        return;
      }

      const reviewerTask = await tasks.getTask(ctx, taskId);
      const verdict = validVerdictOf(payload.status, reviewerTask);
      if (verdict !== undefined) {
        // A valid verdict, whatever it says, is final: it is never retried.
        await recordVerdict(ctx, matchedDoc.id, taskId, verdict);
        return;
      }
      const ended = {
        taskId,
        status: payload.status,
        ...(reviewerTask?.haltCode !== undefined ? { haltCode: reviewerTask.haltCode } : {}),
      };
      const replaced = await replaceReviewer(ctx, matchedDoc.id, reviewerTask, ended);
      if (replaced !== 'not_replaced') return;
      await recordVerdict(ctx, matchedDoc.id, taskId, undefined, ended);
    },
  };
}
