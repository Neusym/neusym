import {
  type ApprovalRecord,
  type ApprovalsPort,
  type DecideApprovalInput,
  type ListApprovalsFilter,
  type RequestApprovalInput,
} from '@neusym/contract-approvals';
import type { IndexScalar, RuntimeContext, StoredDoc } from '@neusym/sdk';
import { APPROVAL_STATUSES, APPROVALS_COLLECTION } from './constants.js';
import { decideApprovalAs } from './decide.js';
import { buildRequest, markStale, openRequest } from './requests.js';
import { applyDecisionRules } from './rules.js';
import type { ApprovalsRuntime } from './types.js';

export function createApprovalsPort(rt: ApprovalsRuntime): ApprovalsPort {
  const { handles } = rt;
  const approvalsPort: ApprovalsPort = {
    async requestApproval(ctx: RuntimeContext, input: RequestApprovalInput): Promise<ApprovalRecord> {
      // A request opens for a person; the workspace's decision rules may approve it at once.
      return applyDecisionRules(rt, ctx, await openRequest(rt, ctx, await buildRequest(rt, ctx, input)), input.args);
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
      return open ?? applyDecisionRules(rt, ctx, await openRequest(rt, ctx, wanted), input.args);
    },

    async decideApproval(ctx: RuntimeContext, approvalId: string, input: DecideApprovalInput): Promise<ApprovalRecord> {
      return decideApprovalAs(rt, ctx, approvalId, input);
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
