import {
  APPROVAL_SIGNAL_KIND,
  CODE_APPROVER_ROLE_FORBIDDEN,
  CODE_DUPLICATE_APPROVER,
  EVENT_APPROVAL_DECIDED,
  type ApprovalDecidedPayload,
  type ApprovalRecord,
  type ApproverDecisionRecord,
  type DecideApprovalInput,
} from '@neusym/contract-approvals';
import { DIAGNOSTICS_PORT, type DiagnosticsPort } from '@neusym/contract-diagnostics';
import { GOALS_PORT, type GoalsPort } from '@neusym/contract-goals';
import { GRANTS_PORT, type GrantsPort } from '@neusym/contract-grants';
import { SCOPES_PORT, type ScopesPort } from '@neusym/contract-scopes';
import { REDACTOR_PORT, type RedactorPort } from '@neusym/contract-redactor';
import { EVENT_SIGNAL_RESOLVED, type SignalResolvedPayload } from '@neusym/contract-tasks';
import type { RuntimeContext } from '@neusym/sdk';
import { APPROVALS_COLLECTION, APPROVALS_KIT } from './constants.js';
import { codedError } from './helpers.js';
import { expireIfDue, markStale } from './requests.js';
import type { ApprovalRuleDecider, ApprovalsRuntime } from './types.js';

/**
 * Decides a pending approval: for the context's actor (a person, through `decideApproval`), or for a
 * decision rule (`rule`), recorded as the actor `rule:<id>` with the rule's id.
 */
export async function decideApprovalAs(
  rt: ApprovalsRuntime,
  ctx: RuntimeContext,
  approvalId: string,
  input: DecideApprovalInput,
  rule?: ApprovalRuleDecider
): Promise<ApprovalRecord> {
  const { handles, allowSelfApprove } = rt;
  // Who decides: the context's actor, or, for a decision rule, the rule (`rule:<id>`).
  const actorId = rule !== undefined ? `rule:${rule.ruleId}` : ctx.actorId;
  if (input.decision !== 'approved' && input.decision !== 'rejected') {
    throw codedError('INVALID_DECISION', `Approval decision must be "approved" or "rejected".`);
  }

  const store = handles.storeFor(ctx);
  const grants = handles.requirePort<GrantsPort>(GRANTS_PORT);
  const goals = handles.getPort<GoalsPort>(GOALS_PORT);
  const diagnostics = handles.getPort<DiagnosticsPort>(DIAGNOSTICS_PORT);
  const secrets = handles.getPort<RedactorPort>(REDACTOR_PORT);

  const existingDoc = await store.get<ApprovalRecord>(APPROVALS_COLLECTION, approvalId);
  if (!existingDoc) {
    throw codedError('APPROVAL_NOT_FOUND', `Approval "${approvalId}" was not found.`);
  }
  const existing = existingDoc.data;

  if (existing.status === 'stale') {
    throw codedError(
      'APPROVAL_STALE',
      existing.staleReason ?? `Approval "${approvalId}" is stale and cannot be decided.`
    );
  }
  if (existing.status !== 'pending') {
    throw codedError(
      'APPROVAL_NOT_PENDING',
      `Approval "${approvalId}" is already "${existing.status}".`
    );
  }

  // Expiry check: an approval past its time is expired (waking its task), never decided.
  if (existing.expiresAtMs !== undefined && ctx.nowMs() >= existing.expiresAtMs) {
    await expireIfDue(rt, ctx, approvalId);
    throw codedError('APPROVAL_EXPIRED', `Approval "${approvalId}" has expired.`);
  }

  // Separation of duties: prevent self-approval unless explicitly allowed by config
  if (input.decision === 'approved' && !allowSelfApprove) {
    if (actorId === undefined || (existing.requestedBy !== undefined && actorId === existing.requestedBy)) {
      throw codedError(
        'SELF_APPROVAL_FORBIDDEN',
        `Self-approval is forbidden: actor "${actorId ?? '(anonymous)'}" cannot approve their own request "${approvalId}".`
      );
    }
  }

  // Role-based approver verification when `allowedApproverRoles` is configured on the request.
  // A decision rule is the operator's own config, the authority that sets those roles.
  if (rule === undefined && existing.allowedApproverRoles && existing.allowedApproverRoles.length > 0) {
    if (!actorId) {
      throw codedError(
        CODE_APPROVER_ROLE_FORBIDDEN,
        `Approval "${approvalId}" requires an authenticated actor with role(s) [${existing.allowedApproverRoles.join(', ')}].`
      );
    }
    const actorRoles = new Set<string>(rt.approverRolesByActor[actorId] ?? []);
    const scopes = handles.getPort<ScopesPort>(SCOPES_PORT);
    if (scopes) {
      const activeScopes = (await scopes.listActorScopes(ctx, actorId)).filter((s) => !s.revoked);
      for (const s of activeScopes) {
        actorRoles.add(s.id);
        if (s.id.startsWith('role:')) actorRoles.add(s.id.slice('role:'.length));
      }
    }
    const authorized = existing.allowedApproverRoles.some((r) => actorRoles.has(r));
    if (!authorized) {
      throw codedError(
        CODE_APPROVER_ROLE_FORBIDDEN,
        `Actor "${actorId}" lacks required approver role(s) [${existing.allowedApproverRoles.join(', ')}] for "${approvalId}".`
      );
    }
  }

  // Multi-sig duplicate-approver prevention
  const requiredApprovers = Math.max(1, existing.requiredApprovers ?? 1);
  const priorDecisions = existing.approverDecisions ?? [];
  if (input.decision === 'approved' && requiredApprovers > 1) {
    if (!actorId) {
      throw codedError(
        CODE_DUPLICATE_APPROVER,
        `Multi-signature approval "${approvalId}" requires an authenticated actorId.`
      );
    }
    if (priorDecisions.some((d) => d.actorId === actorId)) {
      throw codedError(
        CODE_DUPLICATE_APPROVER,
        `Actor "${actorId}" has already recorded an approval signature on "${approvalId}".`
      );
    }
  }

  // Live goal revision & status verification (catches scope changes even before bus delivery — v5-03)
  if (input.decision === 'approved' && existing.goalId !== undefined && goals) {
    const liveGoal = await goals.getGoal(ctx, existing.goalId);
    if (!liveGoal || liveGoal.status !== 'active') {
      await markStale(rt, ctx, approvalId, `Goal "${existing.goalId}" is no longer active.`);
      throw codedError('APPROVAL_STALE', `Approval "${approvalId}" is stale because goal "${existing.goalId}" is not active.`);
    }
    if (existing.goalRevision !== undefined && liveGoal.revision !== existing.goalRevision) {
      await markStale(
        rt,
        ctx,
        approvalId,
        `Goal "${existing.goalId}" revised from ${existing.goalRevision} to ${liveGoal.revision}.`
      );
      throw codedError(
        'APPROVAL_STALE',
        `Approval "${approvalId}" is stale: goal "${existing.goalId}" moved from revision ${existing.goalRevision} to ${liveGoal.revision}.`
      );
    }
  }

  // Target-state binding verification
  if (
    input.decision === 'approved' &&
    existing.targetStateHash !== undefined &&
    (input.currentTargetStateHash === undefined || input.currentTargetStateHash !== existing.targetStateHash)
  ) {
    await markStale(rt, ctx, approvalId, 'Target state hash changed or was omitted before approval decision.');
    throw codedError(
      'APPROVAL_TARGET_STATE_CHANGED',
      `Approval "${approvalId}" is stale: target state changed before approval.`
    );
  }

  const safeReason =
    input.reason !== undefined
      ? secrets
        ? secrets.redactText(ctx, input.reason)
        : input.reason
      : undefined;
  const now = ctx.nowIso();
  const nextDecisions: ApproverDecisionRecord[] =
    actorId !== undefined
      ? [
          ...priorDecisions,
          {
            actorId: actorId,
            decision: input.decision,
            ...(safeReason !== undefined ? { reason: safeReason } : {}),
            decidedAt: now,
          },
        ]
      : [...priorDecisions];
  const approvedCount = nextDecisions.filter((d) => d.decision === 'approved').length;

  // Partial multi-sig approval: record this approver's signature and remain `pending` until quorum is reached.
  if (input.decision === 'approved' && approvedCount < requiredApprovers) {
    const partial: ApprovalRecord = {
      ...existing,
      approverDecisions: nextDecisions,
      updatedAt: now,
    };
    await store.commit({
      writes: [
        {
          kind: 'put',
          collection: APPROVALS_COLLECTION,
          id: approvalId,
          data: partial as unknown as Record<string, unknown>,
          expectedVersion: existingDoc.version,
        },
      ],
    });
    return partial;
  }

  let issuedGrantId: string | undefined;
  if (input.decision === 'approved') {
    const grant = await grants.issueGrant(ctx, {
      policyVersion: existing.policyVersion,
      ...(existing.requestedBy !== undefined ? { actorId: existing.requestedBy } : {}),
      ...(existing.goalId !== undefined ? { goalId: existing.goalId } : {}),
      ...(existing.goalRevision !== undefined ? { goalRevision: existing.goalRevision } : {}),
      paramsHash: existing.paramsHash,
      ...(existing.opKey !== undefined ? { opKey: existing.opKey } : {}),
      ...(existing.taskId !== undefined ? { taskId: existing.taskId } : {}),
      tools: [existing.toolName],
      effects: [existing.effect ?? 'commit'],
      maxUses: 1,
      ...(existing.expiresAtMs !== undefined ? { expiresAtMs: existing.expiresAtMs } : {}),
    });
    issuedGrantId = grant.id;
  }

  const updated: ApprovalRecord = {
    ...existing,
    status: input.decision,
    ...(nextDecisions.length > 0 ? { approverDecisions: nextDecisions } : {}),
    ...(issuedGrantId !== undefined ? { grantId: issuedGrantId } : {}),
    ...(actorId !== undefined ? { decidedBy: actorId } : {}),
    ...(rule !== undefined ? { decidedByRule: rule.ruleId } : {}),
    ...(safeReason !== undefined ? { decisionReason: safeReason } : {}),
    decidedAt: now,
    updatedAt: now,
  };

  const signalPayload: SignalResolvedPayload = {
    kind: APPROVAL_SIGNAL_KIND,
    ref: approvalId,
    ...(existing.taskId !== undefined ? { taskId: existing.taskId } : {}),
    outcome: input.decision,
  };

  try {
    await store.commit({
      writes: [
        {
          kind: 'put',
          collection: APPROVALS_COLLECTION,
          id: approvalId,
          data: updated as unknown as Record<string, unknown>,
          expectedVersion: existingDoc.version,
        },
        // A rule's daily count rises in the same commit as its decision, so processes that share
        // a store never decide more than the count between them.
        ...(rule?.countWrite !== undefined ? [rule.countWrite] : []),
      ],
      events: [
        {
          type: EVENT_SIGNAL_RESOLVED,
          source: APPROVALS_KIT.id,
          traceId: ctx.traceId,
          payload: signalPayload,
        },
        {
          type: EVENT_APPROVAL_DECIDED,
          source: APPROVALS_KIT.id,
          traceId: ctx.traceId,
          payload: {
            approvalId,
            toolName: existing.toolName,
            decision: input.decision,
            ...(actorId !== undefined ? { decidedBy: actorId } : {}),
            ...(rule !== undefined ? { ruleId: rule.ruleId } : {}),
            ...(issuedGrantId !== undefined ? { grantId: issuedGrantId } : {}),
            ...(existing.goalId !== undefined ? { goalId: existing.goalId } : {}),
            ...(existing.taskId !== undefined ? { taskId: existing.taskId } : {}),
            ...(existing.runId !== undefined ? { runId: existing.runId } : {}),
          } satisfies ApprovalDecidedPayload,
        },
      ],
    });
  } catch (err) {
    // If CAS raced and failed after we issued a grant, immediately revoke the orphaned grant
    if (issuedGrantId !== undefined) {
      await grants.revokeGrant(ctx, issuedGrantId, 'Approval commit conflicted').catch(() => undefined);
    }
    throw err;
  }

  // Record rejection reasons as human feedback in diagnostics@1 when bound
  if (input.decision === 'rejected' && diagnostics && existing.runId !== undefined) {
    await diagnostics
      .recordFeedback(ctx, {
        runId: existing.runId,
        rating: 'down',
        source: 'person',
        ...(safeReason !== undefined ? { comment: safeReason } : { comment: 'Approval rejected' }),
        labels: ['approval_rejected'],
      })
      .catch(() => undefined);
  }

  return updated;
    }
