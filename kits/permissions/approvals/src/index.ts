import {
  APPROVAL_SIGNAL_KIND,
  APPROVALS_CONTRACT,
  APPROVALS_EVENTS,
  APPROVALS_PORT,
  EVENT_APPROVAL_DECIDED,
  EVENT_APPROVAL_EXPIRED,
  EVENT_APPROVAL_REQUESTED,
  EVENT_APPROVAL_STALE,
  approvalBindingHash,
  approvalParamsHash,
  type ApprovalDecidedPayload,
  type ApprovalExpiredPayload,
  type ApprovalRecord,
  type ApprovalRequestedPayload,
  type ApprovalStalePayload,
  type ApprovalsPort,
  type DecideApprovalInput,
  type ListApprovalsFilter,
  type RequestApprovalInput,
} from '@nsym/contract-approvals';
import { DIAGNOSTICS_CONTRACT, DIAGNOSTICS_PORT, type DiagnosticsPort } from '@nsym/contract-diagnostics';
import {
  EVENT_GOAL_REVISED,
  GOALS_CONTRACT,
  GOALS_EVENTS,
  GOALS_PORT,
  type GoalRevisedPayload,
  type GoalsPort,
} from '@nsym/contract-goals';
import { GRANTS_CONTRACT, GRANTS_PORT, type GrantsPort } from '@nsym/contract-grants';
import { NOTIFIER_CONTRACT, NOTIFIER_PORT, type NotifierKitPort } from '@nsym/contract-notifier';
import { SCHEDULER_CONTRACT, SCHEDULER_PORT, TIMER_SIGNAL_KIND, type SchedulerPort } from '@nsym/contract-scheduler';
import { SECRETS_CONTRACT, SECRETS_PORT, type SecretsPort } from '@nsym/contract-secrets';
import { EVENT_SIGNAL_RESOLVED, TASKS_EVENTS, type SignalResolvedPayload } from '@nsym/contract-tasks';
import { TOOLS_POINTS, type ActionAuthorizeInput } from '@nsym/contract-tools';
import {
  StoreError,
  type KitDefinition,
  type KitManifest,
  type RuntimeContext,
} from '@nsym/sdk';
import kitJson from '../kit.json' with { type: 'json' };
import {
  classifyAudienceWriteRule,
  DEFAULT_APPROVAL_EXPIRY_MS,
  DEFAULT_APPROVAL_REMINDER_MS,
  evaluateApprovalTtl,
  type ApprovalTtlOptions,
  type ApprovalTtlState,
  type AudienceTargetDescriptor,
} from './lifecycle.js';

export {
  classifyAudienceWriteRule,
  DEFAULT_APPROVAL_EXPIRY_MS,
  DEFAULT_APPROVAL_REMINDER_MS,
  evaluateApprovalTtl,
  type ApprovalTtlOptions,
  type ApprovalTtlState,
  type AudienceTargetDescriptor,
};

export const APPROVALS_KIT: KitManifest = kitJson as KitManifest;

const APPROVALS_COLLECTION = 'approvals' as const;
/** The id of the scheduler@1 timer that expires an approval: this prefix plus the approval id. */
export const APPROVAL_EXPIRY_TIMER_PREFIX = 'approval-expiry:';
const DEFAULT_POLICY_VERSION = 'approval-v1';

function isCasConflict(err: unknown): boolean {
  return err instanceof StoreError && err.code === 'CAS_CONFLICT';
}

function codedError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

export const approvalsKit: KitDefinition = {
  manifest: APPROVALS_KIT,
  contracts: {
    ports: [
      APPROVALS_CONTRACT,
      GRANTS_CONTRACT,
      GOALS_CONTRACT,
      NOTIFIER_CONTRACT,
      DIAGNOSTICS_CONTRACT,
      SCHEDULER_CONTRACT,
      SECRETS_CONTRACT,
    ],
    points: [...TOOLS_POINTS],
    events: [...APPROVALS_EVENTS, ...GOALS_EVENTS, ...TASKS_EVENTS],
  },
  create(handles, config) {
    const allowSelfApprove = config.allowSelfApprove as boolean;
    const expireAfterMs = config.expireAfterMs as number;

    const markStale = async (
      ctx: RuntimeContext,
      approvalId: string,
      staleReason: string
    ): Promise<ApprovalRecord | undefined> => {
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
    const buildRequest = async (ctx: RuntimeContext, input: RequestApprovalInput): Promise<ApprovalRecord> => {
        const toolName = input.toolName.trim();
        if (toolName.length === 0) {
          throw codedError('INVALID_APPROVAL_REQUEST', 'Approval toolName must be a non-empty string.');
        }
        if (input.expiresAtMs !== undefined && (typeof input.expiresAtMs !== 'number' || !Number.isFinite(input.expiresAtMs))) {
          throw codedError('INVALID_APPROVAL_REQUEST', 'Approval expiresAtMs must be a finite timestamp.');
        }

        const goals = handles.getPort<GoalsPort>(GOALS_PORT);
        const secrets = handles.getPort<SecretsPort>(SECRETS_PORT);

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
    const openRequest = async (ctx: RuntimeContext, record: ApprovalRecord): Promise<ApprovalRecord> => {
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
        if (scheduler && record.expiresAtMs !== undefined) {
          await scheduler
            .scheduleTimer(ctx, {
              id: `${APPROVAL_EXPIRY_TIMER_PREFIX}${record.id}`,
              dueAtMs: record.expiresAtMs,
              purpose: 'approval-expiry',
            })
            .catch(() => undefined);
        }

        return record;
    };

    /**
     * Expires a pending approval whose time is up: it turns `expired` and its `signal.resolved`
     * (outcome `expired`) is committed with that change, which wakes the task waiting on it. Returns
     * the approval as it stands, unchanged when it is not pending or not yet due.
     */
    const expireIfDue = async (ctx: RuntimeContext, approvalId: string): Promise<ApprovalRecord | undefined> => {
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

    const approvalsPort: ApprovalsPort = {
      async requestApproval(ctx: RuntimeContext, input: RequestApprovalInput): Promise<ApprovalRecord> {
        return openRequest(ctx, await buildRequest(ctx, input));
      },

      async ensureApproval(ctx: RuntimeContext, input: RequestApprovalInput): Promise<ApprovalRecord> {
        const wanted = await buildRequest(ctx, input);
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
              await markStale(ctx, a.id, `The state of what "${a.toolName}" would change is no longer the one this approval was asked for.`);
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
        return open ?? openRequest(ctx, wanted);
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
          await expireIfDue(ctx, approvalId);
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

        // Live goal revision & status verification (catches scope changes even before bus delivery — v5-03)
        if (input.decision === 'approved' && existing.goalId !== undefined && goals) {
          const liveGoal = await goals.getGoal(ctx, existing.goalId);
          if (!liveGoal || liveGoal.status !== 'active') {
            await markStale(ctx, approvalId, `Goal "${existing.goalId}" is no longer active.`);
            throw codedError('APPROVAL_STALE', `Approval "${approvalId}" is stale because goal "${existing.goalId}" is not active.`);
          }
          if (existing.goalRevision !== undefined && liveGoal.revision !== existing.goalRevision) {
            await markStale(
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
          await markStale(ctx, approvalId, 'Target state hash changed or was omitted before approval decision.');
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

        const now = ctx.nowIso();
        const updated: ApprovalRecord = {
          ...existing,
          status: input.decision,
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
        const docs =
          filter?.status !== undefined
            ? await store.query<ApprovalRecord>(APPROVALS_COLLECTION, {
                index: 'by_status',
                values: [filter.status],
              })
            : await store.query<ApprovalRecord>(APPROVALS_COLLECTION, {
                index: 'by_tenant',
                values: [ctx.tenantId],
              });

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

    return {
      ports: {
        [APPROVALS_PORT]: approvalsPort,
      },
      guards: {
        'commit-approval': async ({ ctx, store }, proposal: ActionAuthorizeInput) => {
          if (proposal.effect === 'read') {
            return { decision: 'abstain' };
          }

          // review #64: matched by the real arguments' digest, as the approval recorded it.
          const paramsHash = approvalParamsHash(proposal.toolName, proposal.args ?? {});

          const docs = await store.query<ApprovalRecord>(APPROVALS_COLLECTION, {
            index: 'by_params',
            values: [paramsHash],
          });

          const candidateDocs = docs.filter((d) => {
            const a = d.data;
            if (a.toolName !== proposal.toolName) return false;
            if ((a.effect ?? 'commit') !== proposal.effect) return false;
            if (a.goalId !== undefined && a.goalId !== proposal.goalId) return false;
            if (a.opKey !== undefined && a.opKey !== proposal.opKey) return false;
            if (a.requestedBy !== undefined && ctx.actorId !== undefined && a.requestedBy !== ctx.actorId) return false;
            // review #58: an approval asked for one task's call is never spent by another task.
            if (a.taskId !== undefined && a.taskId !== ctx.taskId) return false;
            return true;
          });

          const goals = handles.getPort<GoalsPort>(GOALS_PORT);
          // review #61: the revision a call is for: the one it names, else the goal's live revision.
          // Approvals bound to another revision (gone stale when the goal was revised) do not answer
          // this call, so it asks for a new approval instead of being denied for the old one.
          const liveRevisions = new Map<string, number | undefined>();
          const revisionFor = async (goalId: string): Promise<number | undefined> => {
            if (proposal.goalRevision !== undefined) return proposal.goalRevision;
            if (!liveRevisions.has(goalId)) {
              liveRevisions.set(goalId, goals ? (await goals.getGoal(ctx, goalId))?.revision : undefined);
            }
            return liveRevisions.get(goalId);
          };
          const nowMs = ctx.nowMs();
          let sawPending: ApprovalRecord | undefined;
          let sawStale: ApprovalRecord | undefined;
          let sawRejected: ApprovalRecord | undefined;
          let sawExpired: ApprovalRecord | undefined;

          for (const doc of candidateDocs) {
            const a = doc.data;
            if (a.goalId !== undefined && a.goalRevision !== undefined) {
              const callRevision = await revisionFor(a.goalId);
              if (callRevision !== undefined && callRevision !== a.goalRevision) continue;
            }
            // An approval bound to a target state answers only a call made on that same state: one
            // that changed after it was asked for (or that this call could not read) asks again.
            if (a.targetStateHash !== undefined && a.targetStateHash !== proposal.targetStateHash) continue;
            if (a.status === 'stale') {
              sawStale = a;
              continue;
            }
            if (a.status === 'rejected') {
              sawRejected = a;
              continue;
            }
            if (a.status === 'expired' || (a.expiresAtMs !== undefined && nowMs >= a.expiresAtMs)) {
              // An unused approval that ran out while this task waited on it answers this task's call:
              // the window passed, so the call is refused instead of being put to a person again.
              if ((a.usedCount ?? 0) === 0 && a.taskId !== undefined && a.taskId === ctx.taskId) sawExpired = a;
              continue;
            }
            if ((a.usedCount ?? 0) >= 1) {
              continue;
            }
            // Live goal-revision check
            if (a.goalId !== undefined && goals) {
              const liveGoal = await goals.getGoal(ctx, a.goalId);
              if (!liveGoal || liveGoal.status !== 'active' || (a.goalRevision !== undefined && liveGoal.revision !== a.goalRevision)) {
                sawStale = a;
                continue;
              }
            }
            if (a.goalRevision !== undefined && proposal.goalRevision !== undefined && proposal.goalRevision !== a.goalRevision) {
              sawStale = a;
              continue;
            }
            if (a.status === 'approved') {
              // Valid bound approval found; atomically consume it in Phase 2 (on live execution)
              // while action-gate consumes the paired single-use grant.
              if ((ctx.mode ?? 'live') === 'live') {
                const consumed: ApprovalRecord = {
                  ...a,
                  usedCount: (a.usedCount ?? 0) + 1,
                  updatedAt: ctx.nowIso(),
                };
                return {
                  decision: 'abstain',
                  commitWrites: [
                    {
                      kind: 'put',
                      collection: APPROVALS_COLLECTION,
                      id: doc.id,
                      data: consumed as unknown as Record<string, unknown>,
                      expectedVersion: doc.version,
                    },
                  ],
                };
              }
              return { decision: 'abstain' };
            }
            if (a.status === 'pending') {
              sawPending = a;
            }
          }

          if (sawStale) {
            return {
              decision: 'deny',
              code: 'APPROVAL_STALE',
              reason: `Approval "${sawStale.id}" is stale because its goal scope or state changed.`,
            };
          }
          if (sawRejected) {
            return {
              decision: 'deny',
              code: 'APPROVAL_REJECTED',
              reason: `Approval "${sawRejected.id}" for "${proposal.toolName}" was rejected.`,
            };
          }
          if (sawExpired) {
            return {
              decision: 'deny',
              code: 'APPROVAL_EXPIRED',
              reason: `Approval "${sawExpired.id}" for "${proposal.toolName}" expired before it was used.`,
            };
          }
          if (sawPending) {
            return {
              decision: 'require_approval',
              code: 'APPROVAL_PENDING',
              reason: `Action "${proposal.toolName}" (${proposal.effect}) is awaiting decision on approval "${sawPending.id}".`,
            };
          }
          if (proposal.effect === 'commit') {
            return {
              decision: 'require_approval',
              code: 'APPROVAL_REQUIRED',
              reason: `Commit action "${proposal.toolName}" requires explicit human approval.`,
            };
          }
          return { decision: 'abstain' };
        },
      },
      events: {
        /** An approval's expiry timer fired: the approval expires if it is still pending and due. */
        [EVENT_SIGNAL_RESOLVED]: async (ev, ctx) => {
          const signal = (ev.payload ?? {}) as Partial<SignalResolvedPayload>;
          if (signal.kind !== TIMER_SIGNAL_KIND || typeof signal.ref !== 'string') return;
          if (!signal.ref.startsWith(APPROVAL_EXPIRY_TIMER_PREFIX)) return;
          // The approval's own expiry time decides, so no timer can expire an approval early.
          await expireIfDue(ctx, signal.ref.slice(APPROVAL_EXPIRY_TIMER_PREFIX.length));
        },
        [EVENT_GOAL_REVISED]: async (ev, ctx) => {
          const payload = (ev.payload ?? {}) as Partial<GoalRevisedPayload>;
          if (typeof payload.goalId !== 'string' || typeof payload.revision !== 'number') return;
          const all = await approvalsPort.listApprovals(ctx, { goalId: payload.goalId });
          for (const a of all) {
            if (
              (a.status === 'pending' || a.status === 'approved') &&
              a.goalRevision !== undefined &&
              a.goalRevision < payload.revision
            ) {
              await markStale(
                ctx,
                a.id,
                `Goal "${payload.goalId}" revised to revision ${payload.revision} (approval bound to ${a.goalRevision}).`
              );
            }
          }
        },
      },
    };
  },
};

export function createApprovalsKit(): KitDefinition {
  return approvalsKit;
}

export default approvalsKit;
