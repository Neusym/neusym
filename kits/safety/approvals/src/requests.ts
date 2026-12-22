import {
  APPROVAL_SIGNAL_KIND,
  approvalBindingHash,
  approvalParamsHash,
  EVENT_APPROVAL_EXPIRED,
  EVENT_APPROVAL_REQUESTED,
  EVENT_APPROVAL_STALE,
  type ApprovalExpiredPayload,
  type ApprovalRecord,
  type ApprovalRequestedPayload,
  type ApprovalStalePayload,
  type RequestApprovalInput,
} from '@neusym/contract-approvals';
import { GOALS_PORT, type GoalsPort } from '@neusym/contract-goals';
import { GRANTS_PORT, type GrantsPort } from '@neusym/contract-grants';
import { NOTIFIER_PORT, type NotifierKitPort } from '@neusym/contract-notifier';
import { SCHEDULER_PORT, type SchedulerPort } from '@neusym/contract-scheduler';
import { REDACTOR_PORT, type RedactorPort } from '@neusym/contract-redactor';
import { EVENT_SIGNAL_RESOLVED, type SignalResolvedPayload } from '@neusym/contract-tasks';
import type { RuntimeContext } from '@neusym/sdk';
import {
  APPROVAL_ESCALATE_TIMER_PREFIX,
  APPROVAL_EXPIRY_TIMER_PREFIX,
  APPROVALS_COLLECTION,
  APPROVALS_KIT,
  DEFAULT_POLICY_VERSION,
} from './constants.js';
import { codedError, isCasConflict } from './helpers.js';
import type { ApprovalsRuntime } from './types.js';

export const markStale = async (
  rt: ApprovalsRuntime,
  ctx: RuntimeContext,
  approvalId: string,
  staleReason: string
): Promise<ApprovalRecord | undefined> => {
  const { handles } = rt;
  const store = handles.storeFor(ctx);
  const grants = handles.requirePort<GrantsPort>(GRANTS_PORT);
  const notifier = handles.getPort<NotifierKitPort>(NOTIFIER_PORT);

  for (let attempt = 0; attempt < 5; attempt++) {
    const existing = await store.get<ApprovalRecord>(APPROVALS_COLLECTION, approvalId);
    if (!existing) return undefined;
    if (existing.data.status !== 'pending' && existing.data.status !== 'approved') {
      return existing.data;
    }
    const wasPending = existing.data.status === 'pending';
    const updated: ApprovalRecord = {
      ...existing.data,
      status: 'stale',
      staleReason,
      updatedAt: ctx.nowIso(),
    };
    try {
      await store.commit({
        writes: [
          {
            kind: 'put',
            collection: APPROVALS_COLLECTION,
            id: approvalId,
            data: updated as unknown as Record<string, unknown>,
            expectedVersion: existing.version,
          },
        ],
        events: [
          ...(wasPending
            ? [
                {
                  type: EVENT_SIGNAL_RESOLVED,
                  source: APPROVALS_KIT.id,
                  traceId: ctx.traceId,
                  payload: {
                    kind: APPROVAL_SIGNAL_KIND,
                    ref: approvalId,
                    ...(existing.data.taskId !== undefined ? { taskId: existing.data.taskId } : {}),
                    outcome: 'stale',
                  } satisfies SignalResolvedPayload,
                },
              ]
            : []),
          {
            type: EVENT_APPROVAL_STALE,
            source: APPROVALS_KIT.id,
            traceId: ctx.traceId,
            payload: {
              approvalId,
              toolName: existing.data.toolName,
              ...(existing.data.goalId !== undefined ? { goalId: existing.data.goalId } : {}),
              ...(existing.data.taskId !== undefined ? { taskId: existing.data.taskId } : {}),
              ...(existing.data.runId !== undefined ? { runId: existing.data.runId } : {}),
            } satisfies ApprovalStalePayload,
          },
        ],
      });
      if (existing.data.grantId !== undefined) {
        await grants.revokeGrant(ctx, existing.data.grantId, staleReason).catch(() => undefined);
      }
      if (notifier) {
        await notifier
          .notify(ctx, {
            tenantId: ctx.tenantId,
            kind: 'approval_stale',
            ref: approvalId,
            title: `Approval stale for ${existing.data.toolName}`,
            summary: staleReason,
            ...(existing.data.taskId !== undefined ? { taskId: existing.data.taskId } : {}),
            ...(existing.data.goalId !== undefined ? { goalId: existing.data.goalId } : {}),
          })
          .catch(() => undefined);
      }
      return updated;
    } catch (err) {
      if (isCasConflict(err)) continue;
      throw err;
    }
  }
  return undefined;
};

/** Checks a request and builds the pending record it would store; writes nothing. */
export const buildRequest = async (rt: ApprovalsRuntime, ctx: RuntimeContext, input: RequestApprovalInput): Promise<ApprovalRecord> => {
    const { handles, expireAfterMs } = rt;
    const toolName = input.toolName.trim();
    if (toolName.length === 0) {
      throw codedError('INVALID_APPROVAL_REQUEST', 'Approval toolName must be a non-empty string.');
    }
    if (input.expiresAtMs !== undefined && (typeof input.expiresAtMs !== 'number' || !Number.isFinite(input.expiresAtMs))) {
      throw codedError('INVALID_APPROVAL_REQUEST', 'Approval expiresAtMs must be a finite timestamp.');
    }

    const goals = handles.getPort<GoalsPort>(GOALS_PORT);
    const secrets = handles.getPort<RedactorPort>(REDACTOR_PORT);

    let goalRevision = input.goalRevision;
    if (input.goalId !== undefined && goals) {
      const liveGoal = await goals.getGoal(ctx, input.goalId);
      if (!liveGoal) {
        throw codedError('GOAL_NOT_FOUND', `Goal "${input.goalId}" was not found.`);
      }
      if (liveGoal.status !== 'active') {
        throw codedError('GOAL_NOT_ACTIVE', `Goal "${input.goalId}" is "${liveGoal.status}".`);
      }
      if (goalRevision !== undefined && goalRevision !== liveGoal.revision) {
        throw codedError(
          'APPROVAL_STALE',
          `Requested goalRevision ${goalRevision} does not match current revision ${liveGoal.revision}.`
        );
      }
      goalRevision = liveGoal.revision;
    }

    const safeArgs = secrets
      ? (secrets.redactValue(ctx, input.args) as Readonly<Record<string, unknown>>)
      : ({ ...input.args } as Readonly<Record<string, unknown>>);
    const safeReason =
      input.reason !== undefined
        ? secrets
          ? secrets.redactText(ctx, input.reason)
          : input.reason
        : undefined;

    const id = input.id?.trim() || handles.ids.next('apr');
    // review #64: the call is identified by its real arguments, the same digest action-gate
    // checks the issued grant against, so a call whose arguments hold a leased secret can still
    // use its approval, and two different secret values never share one. Only the stored and
    // displayed copy (`args`) is redacted.
    const paramsHash = approvalParamsHash(toolName, input.args);
    const bindingHash = approvalBindingHash({
      toolName,
      args: input.args,
      goalId: input.goalId,
      goalRevision,
      targetStateHash: input.targetStateHash,
    });
    const taskId = input.taskId ?? ctx.taskId;
    const runId = input.runId ?? ctx.runId;
    const now = ctx.nowIso();
    // This kit's own guard asks for every commit; only another check's asking is an escalation.
    const escalations = [
      ...new Set((input.askedBy ?? []).filter((a) => !a.by.startsWith(`${APPROVALS_KIT.id}:`)).map((a) => a.code)),
    ];

    const record: ApprovalRecord = {
      id,
      tenantId: ctx.tenantId,
      status: 'pending',
      toolName,
      ...(input.effect !== undefined ? { effect: input.effect } : {}),
      args: safeArgs,
      paramsHash,
      bindingHash,
      ...(input.opKey !== undefined ? { opKey: input.opKey } : {}),
      ...(input.goalId !== undefined ? { goalId: input.goalId } : {}),
      ...(goalRevision !== undefined ? { goalRevision } : {}),
      ...(input.targetStateHash !== undefined ? { targetStateHash: input.targetStateHash } : {}),
      ...(taskId !== undefined ? { taskId } : {}),
      ...(runId !== undefined ? { runId } : {}),
      policyVersion: input.policyVersion?.trim() || DEFAULT_POLICY_VERSION,
      ...(ctx.actorId !== undefined ? { requestedBy: ctx.actorId } : {}),
      ...(safeReason !== undefined ? { reason: safeReason } : {}),
      ...(escalations.length > 0 ? { escalations } : {}),
      ...((input.requiredApprovers ?? rt.defaultRequiredApprovers) > 1
        ? {
            requiredApprovers: Math.min(
              5,
              Math.max(1, Math.floor(input.requiredApprovers ?? rt.defaultRequiredApprovers))
            ),
          }
        : {}),
      ...((input.allowedApproverRoles ?? rt.defaultAllowedApproverRoles).length > 0
        ? {
            allowedApproverRoles: [
              ...new Set(
                (input.allowedApproverRoles ?? rt.defaultAllowedApproverRoles)
                  .map((r) => r.trim())
                  .filter(Boolean)
              ),
            ],
          }
        : {}),
      ...((input.escalationSteps ?? rt.defaultEscalationSteps).length > 0
        ? {
            escalationSteps: [...(input.escalationSteps ?? rt.defaultEscalationSteps)].sort(
              (a, b) => a.afterMs - b.afterMs
            ),
          }
        : {}),
      ...(input.expiresAtMs !== undefined
        ? { expiresAtMs: input.expiresAtMs }
        : expireAfterMs > 0
          ? { expiresAtMs: ctx.nowMs() + expireAfterMs }
          : {}),
      createdAt: now,
      updatedAt: now,
    };
    return record;
};

/** Stores a pending request built by `buildRequest` and tells the inbox about it. */
export const openRequest = async (rt: ApprovalsRuntime, ctx: RuntimeContext, record: ApprovalRecord): Promise<ApprovalRecord> => {
    const { handles } = rt;
    const notifier = handles.getPort<NotifierKitPort>(NOTIFIER_PORT);
    const requestedPayload: ApprovalRequestedPayload = {
      approvalId: record.id,
      toolName: record.toolName,
      paramsHash: record.paramsHash,
      bindingHash: record.bindingHash,
      policyVersion: record.policyVersion,
      ...(record.opKey !== undefined ? { opKey: record.opKey } : {}),
      ...(record.goalId !== undefined ? { goalId: record.goalId } : {}),
      ...(record.goalRevision !== undefined ? { goalRevision: record.goalRevision } : {}),
      ...(record.taskId !== undefined ? { taskId: record.taskId } : {}),
      ...(record.runId !== undefined ? { runId: record.runId } : {}),
    };
    await handles.storeFor(ctx).commit({
      writes: [
        {
          kind: 'put',
          collection: APPROVALS_COLLECTION,
          id: record.id,
          data: record as unknown as Record<string, unknown>,
          expectedVersion: 0,
        },
      ],
      events: [
        {
          type: EVENT_APPROVAL_REQUESTED,
          source: APPROVALS_KIT.id,
          traceId: ctx.traceId,
          payload: requestedPayload,
        },
      ],
    });

    if (notifier) {
      await notifier
        .notify(ctx, {
          tenantId: ctx.tenantId,
          kind: 'approval_requested',
          ref: record.id,
          title: `Approval requested for ${record.toolName}`,
          summary: record.reason ?? `Commit action "${record.toolName}" awaits human review.`,
          ...(record.taskId !== undefined ? { taskId: record.taskId } : {}),
          ...(record.goalId !== undefined ? { goalId: record.goalId } : {}),
          metadata: {
            toolName: record.toolName,
            paramsHash: record.paramsHash,
            ...(record.goalRevision !== undefined ? { goalRevision: record.goalRevision } : {}),
          },
        })
        .catch(() => undefined);
    }

    // With a scheduler bound, the request expires on time even if nobody looks at it: its timer's
    // signal makes this kit expire it, which wakes the task waiting on it. Without one, expiry is
    // noticed when someone tries to decide it.
    const scheduler = handles.getPort<SchedulerPort>(SCHEDULER_PORT);
    if (scheduler) {
      if (record.expiresAtMs !== undefined) {
        await scheduler
          .scheduleTimer(ctx, {
            id: `${APPROVAL_EXPIRY_TIMER_PREFIX}${record.id}`,
            dueAtMs: record.expiresAtMs,
            purpose: 'approval-expiry',
          })
          .catch(() => undefined);
      }
      if (record.escalationSteps && record.escalationSteps.length > 0) {
        const baseMs = ctx.nowMs();
        for (let idx = 0; idx < record.escalationSteps.length; idx++) {
          const step = record.escalationSteps[idx]!;
          await scheduler
            .scheduleTimer(ctx, {
              id: `${APPROVAL_ESCALATE_TIMER_PREFIX}${record.id}:${idx}`,
              dueAtMs: baseMs + step.afterMs,
              purpose: 'approval-escalation',
            })
            .catch(() => undefined);
        }
      }
    }

    return record;
};

export const escalateIfDue = async (
  rt: ApprovalsRuntime,
  ctx: RuntimeContext,
  approvalId: string,
  stepIndex: number
): Promise<ApprovalRecord | undefined> => {
  const { handles } = rt;
  const store = handles.storeFor(ctx);
  for (let attempt = 0; attempt < 5; attempt++) {
    const doc = await store.get<ApprovalRecord>(APPROVALS_COLLECTION, approvalId);
    if (!doc) return undefined;
    const a = doc.data;
    if (a.status !== 'pending' || !a.escalationSteps || stepIndex < 0 || stepIndex >= a.escalationSteps.length) {
      return a;
    }
    if (a.escalatedStepIndex !== undefined && a.escalatedStepIndex >= stepIndex) {
      return a;
    }
    const step = a.escalationSteps[stepIndex]!;
    const createdMs = Date.parse(a.createdAt);
    if (Number.isFinite(createdMs) && ctx.nowMs() < createdMs + step.afterMs) {
      return a;
    }
    const mergedRoles =
      a.allowedApproverRoles && a.allowedApproverRoles.length > 0
        ? [...new Set([...a.allowedApproverRoles, ...step.escalateToRoles])]
        : undefined;
    const escalated: ApprovalRecord = {
      ...a,
      escalatedStepIndex: stepIndex,
      ...(mergedRoles !== undefined ? { allowedApproverRoles: mergedRoles } : {}),
      updatedAt: ctx.nowIso(),
    };
    try {
      await store.commit({
        writes: [
          {
            kind: 'put',
            collection: APPROVALS_COLLECTION,
            id: approvalId,
            data: escalated as unknown as Record<string, unknown>,
            expectedVersion: doc.version,
          },
        ],
      });
      await handles
        .getPort<NotifierKitPort>(NOTIFIER_PORT)
        ?.notify(ctx, {
          tenantId: ctx.tenantId,
          kind: 'escalation',
          ref: approvalId,
          title: `Approval SLA escalation (#${stepIndex + 1}) for ${a.toolName}`,
          summary: `Approval "${approvalId}" remains pending after ${step.afterMs}ms; escalated to roles: ${step.escalateToRoles.join(', ')}.`,
          ...(a.taskId !== undefined ? { taskId: a.taskId } : {}),
          ...(a.goalId !== undefined ? { goalId: a.goalId } : {}),
          metadata: {
            toolName: a.toolName,
            stepIndex,
            escalateToRoles: step.escalateToRoles,
            ...(step.notifyChannel !== undefined ? { notifyChannel: step.notifyChannel } : {}),
          },
        })
        .catch(() => undefined);
      return escalated;
    } catch (err) {
      if (!isCasConflict(err)) throw err;
    }
  }
  return undefined;
};

/**
 * Expires a pending approval whose time is up: it turns `expired` and its `signal.resolved`
 * (outcome `expired`) is committed with that change, which wakes the task waiting on it. Returns
 * the approval as it stands, unchanged when it is not pending or not yet due.
 */
export const expireIfDue = async (rt: ApprovalsRuntime, ctx: RuntimeContext, approvalId: string): Promise<ApprovalRecord | undefined> => {
  const { handles } = rt;
  const store = handles.storeFor(ctx);
  for (let attempt = 0; attempt < 5; attempt++) {
    const doc = await store.get<ApprovalRecord>(APPROVALS_COLLECTION, approvalId);
    if (!doc) return undefined;
    const a = doc.data;
    if (a.status !== 'pending' || a.expiresAtMs === undefined || ctx.nowMs() < a.expiresAtMs) return a;
    const expired: ApprovalRecord = { ...a, status: 'expired', updatedAt: ctx.nowIso() };
    try {
      await store.commit({
        writes: [
          {
            kind: 'put',
            collection: APPROVALS_COLLECTION,
            id: approvalId,
            data: expired as unknown as Record<string, unknown>,
            expectedVersion: doc.version,
          },
        ],
        events: [
          {
            type: EVENT_SIGNAL_RESOLVED,
            source: APPROVALS_KIT.id,
            traceId: ctx.traceId,
            payload: {
              kind: APPROVAL_SIGNAL_KIND,
              ref: approvalId,
              ...(a.taskId !== undefined ? { taskId: a.taskId } : {}),
              outcome: 'expired',
              byClock: true,
            } satisfies SignalResolvedPayload,
          },
          {
            type: EVENT_APPROVAL_EXPIRED,
            source: APPROVALS_KIT.id,
            traceId: ctx.traceId,
            payload: {
              approvalId,
              toolName: a.toolName,
              ...(a.goalId !== undefined ? { goalId: a.goalId } : {}),
              ...(a.taskId !== undefined ? { taskId: a.taskId } : {}),
              ...(a.runId !== undefined ? { runId: a.runId } : {}),
            } satisfies ApprovalExpiredPayload,
          },
        ],
      });
      // The inbox announced the request, so it is told the request is gone: once, by the
      // caller whose commit expired it.
      await handles
        .getPort<NotifierKitPort>(NOTIFIER_PORT)
        ?.notify(ctx, {
          tenantId: ctx.tenantId,
          kind: 'approval_expired',
          ref: approvalId,
          title: `Approval expired for ${a.toolName}`,
          summary: `Nobody decided the request for "${a.toolName}" before it expired; the action did not run.`,
          ...(a.taskId !== undefined ? { taskId: a.taskId } : {}),
          ...(a.goalId !== undefined ? { goalId: a.goalId } : {}),
        })
        .catch(() => undefined);
      return expired;
    } catch (err) {
      // Decided in between: read it again.
      if (!isCasConflict(err)) throw err;
    }
  }
  return undefined;
};
