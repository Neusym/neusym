import {
  APPROVAL_SIGNAL_KIND,
  CODE_APPROVER_ROLE_FORBIDDEN,
  CODE_DUPLICATE_APPROVER,
  EVENT_APPROVAL_DECIDED,
  type ApprovalDecidedPayload,
  type ApprovalRecord,
  type ApprovalsPort,
  type ApproverDecisionRecord,
  type DecideApprovalInput,
  type ListApprovalsFilter,
  type RequestApprovalInput,
} from '@neusym/contract-approvals';
import { DIAGNOSTICS_PORT, type DiagnosticsPort } from '@neusym/contract-diagnostics';
import { GOALS_PORT, type GoalsPort } from '@neusym/contract-goals';
import { GRANTS_PORT, type GrantsPort } from '@neusym/contract-grants';
import { SCOPES_PORT, type ScopesPort } from '@neusym/contract-scopes';
import { SECRETS_PORT, type SecretsPort } from '@neusym/contract-secrets';
import { EVENT_SIGNAL_RESOLVED, type SignalResolvedPayload } from '@neusym/contract-tasks';
import type { IndexScalar, RuntimeContext, StoredDoc } from '@neusym/sdk';
import { APPROVAL_STATUSES, APPROVALS_COLLECTION, APPROVALS_KIT } from './constants.js';
import { codedError } from './helpers.js';
import { buildRequest, expireIfDue, markStale, openRequest } from './requests.js';
import type { ApprovalsRuntime } from './types.js';

export function createApprovalsPort(rt: ApprovalsRuntime): ApprovalsPort {
  const { handles, allowSelfApprove } = rt;
  const approvalsPort: ApprovalsPort = {
    async requestApproval(ctx: RuntimeContext, input: RequestApprovalInput): Promise<ApprovalRecord> {
      return openRequest(rt, ctx, await buildRequest(rt, ctx, input));
    },

    async ensureApproval(ctx: RuntimeContext, input: RequestApprovalInput): Promise<ApprovalRecord> {
      const wanted = await buildRequest(rt, ctx, input);
      const nowMs = ctx.nowMs();
      // `bindingHash` covers the tool, the (redacted) arguments, the goal and its live revision, and
      // the target state; the rest of "exactly this call" is the op key, the requester and the task.
      const docs = await handles.storeFor(ctx).query<ApprovalRecord>(APPROVALS_COLLECTION, {
        index: 'by_params',
        values: [wanted.paramsHash],
      });
      const sameCall = (a: ApprovalRecord): boolean =>
        a.toolName === wanted.toolName &&
        (a.effect ?? 'commit') === (wanted.effect ?? 'commit') &&
        a.opKey === wanted.opKey &&
        a.requestedBy === wanted.requestedBy &&
        a.taskId === wanted.taskId &&
        a.goalId === wanted.goalId;
      // A request or unused approval for this same call, bound to a target state that is no longer
      // the current one, was for something nobody will act on: it goes stale (its grant revoked), so
      // the inbox does not show a decision that cannot apply.
      if (wanted.targetStateHash !== undefined) {
        for (const { data: a } of docs) {
          if (
            sameCall(a) &&
            a.targetStateHash !== undefined &&
            a.targetStateHash !== wanted.targetStateHash &&
            (a.status === 'pending' || (a.status === 'approved' && (a.usedCount ?? 0) === 0))
          ) {
            await markStale(rt, ctx, a.id, `The state of what "${a.toolName}" would change is no longer the one this approval was asked for.`);
          }
        }
      }
      const open = docs
        .map((d) => d.data)
        .find(
          (a) =>
            a.status === 'pending' &&
            (a.expiresAtMs === undefined || nowMs < a.expiresAtMs) &&
            a.bindingHash === wanted.bindingHash &&
            sameCall(a)
        );
      return open ?? openRequest(rt, ctx, wanted);
    },

    async decideApproval(
      ctx: RuntimeContext,
      approvalId: string,
      input: DecideApprovalInput
    ): Promise<ApprovalRecord> {
      if (input.decision !== 'approved' && input.decision !== 'rejected') {
        throw codedError('INVALID_DECISION', `Approval decision must be "approved" or "rejected".`);
      }

      const store = handles.storeFor(ctx);
      const grants = handles.requirePort<GrantsPort>(GRANTS_PORT);
      const goals = handles.getPort<GoalsPort>(GOALS_PORT);
      const diagnostics = handles.getPort<DiagnosticsPort>(DIAGNOSTICS_PORT);
      const secrets = handles.getPort<SecretsPort>(SECRETS_PORT);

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
        if (ctx.actorId === undefined || (existing.requestedBy !== undefined && ctx.actorId === existing.requestedBy)) {
          throw codedError(
            'SELF_APPROVAL_FORBIDDEN',
            `Self-approval is forbidden: actor "${ctx.actorId ?? '(anonymous)'}" cannot approve their own request "${approvalId}".`
          );
        }
      }

      // Role-based approver verification when `allowedApproverRoles` is configured on the request
      if (existing.allowedApproverRoles && existing.allowedApproverRoles.length > 0) {
        if (!ctx.actorId) {
          throw codedError(
            CODE_APPROVER_ROLE_FORBIDDEN,
            `Approval "${approvalId}" requires an authenticated actor with role(s) [${existing.allowedApproverRoles.join(', ')}].`
          );
        }
        const actorRoles = new Set<string>(rt.approverRolesByActor[ctx.actorId] ?? []);
        const scopes = handles.getPort<ScopesPort>(SCOPES_PORT);
        if (scopes) {
          const activeScopes = (await scopes.listActorScopes(ctx, ctx.actorId)).filter((s) => !s.revoked);
          for (const s of activeScopes) {
            actorRoles.add(s.id);
            if (s.id.startsWith('role:')) actorRoles.add(s.id.slice('role:'.length));
          }
        }
        const authorized = existing.allowedApproverRoles.some((r) => actorRoles.has(r));
        if (!authorized) {
          throw codedError(
            CODE_APPROVER_ROLE_FORBIDDEN,
            `Actor "${ctx.actorId}" lacks required approver role(s) [${existing.allowedApproverRoles.join(', ')}] for "${approvalId}".`
          );
        }
      }

      // Multi-sig duplicate-approver prevention
      const requiredApprovers = Math.max(1, existing.requiredApprovers ?? 1);
      const priorDecisions = existing.approverDecisions ?? [];
      if (input.decision === 'approved' && requiredApprovers > 1) {
        if (!ctx.actorId) {
          throw codedError(
            CODE_DUPLICATE_APPROVER,
            `Multi-signature approval "${approvalId}" requires an authenticated actorId.`
          );
        }
        if (priorDecisions.some((d) => d.actorId === ctx.actorId)) {
          throw codedError(
            CODE_DUPLICATE_APPROVER,
            `Actor "${ctx.actorId}" has already recorded an approval signature on "${approvalId}".`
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
        ctx.actorId !== undefined
          ? [
              ...priorDecisions,
              {
                actorId: ctx.actorId,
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
        ...(ctx.actorId !== undefined ? { decidedBy: ctx.actorId } : {}),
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
                ...(ctx.actorId !== undefined ? { decidedBy: ctx.actorId } : {}),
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

      // Record rejection reasons as human feedback in diagnostics@1 when bound (ROADMAP M4)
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
    },

    async getApproval(ctx: RuntimeContext, approvalId: string): Promise<ApprovalRecord | undefined> {
      const doc = await handles.storeFor(ctx).get<ApprovalRecord>(APPROVALS_COLLECTION, approvalId);
      return doc?.data;
    },

    async listApprovals(
      ctx: RuntimeContext,
      filter?: ListApprovalsFilter
    ): Promise<readonly ApprovalRecord[]> {
      const store = handles.storeFor(ctx);
      const byIndex = (index: string, values: readonly IndexScalar[]) =>
        store.query<ApprovalRecord>(APPROVALS_COLLECTION, { index, values });
      // The narrowest index for the filter, so a lookup by goal or task (a goal revision, a task's
      // approval check) reads that goal's or task's approvals, not every approval the tenant has.
      const keyed = async (index: string, key: string): Promise<readonly StoredDoc<ApprovalRecord>[]> =>
        filter?.status !== undefined
          ? byIndex(index, [key, filter.status])
          : (await Promise.all(APPROVAL_STATUSES.map((s) => byIndex(index, [key, s]))))
              .flat()
              .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      const docs =
        filter?.goalId !== undefined
          ? await keyed('by_goal_status', filter.goalId)
          : filter?.taskId !== undefined
            ? await keyed('by_task_status', filter.taskId)
            : filter?.status !== undefined
              ? await byIndex('by_status', [filter.status])
              : await byIndex('by_tenant', [ctx.tenantId]);

      return docs
        .map((d) => d.data)
        .filter((a) => {
          if (filter?.status !== undefined && a.status !== filter.status) return false;
          if (filter?.goalId !== undefined && a.goalId !== filter.goalId) return false;
          if (filter?.taskId !== undefined && a.taskId !== filter.taskId) return false;
          return true;
        });
    },
  };
  return approvalsPort;
}
