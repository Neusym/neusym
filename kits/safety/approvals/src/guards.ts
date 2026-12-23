import { approvalParamsHash, type ApprovalRecord } from '@neusym/contract-approvals';
import { GOALS_PORT, type GoalsPort } from '@neusym/contract-goals';
import { CODE_APPROVAL_REQUIRED, CODE_APPROVAL_USED, type ActionAuthorizeInput } from '@neusym/contract-tools';
import type { KitInstance } from '@neusym/sdk';
import { APPROVALS_COLLECTION } from './constants.js';
import type { ApprovalsRuntime } from './types.js';

export function createApprovalsGuards(rt: ApprovalsRuntime): NonNullable<KitInstance['guards']> {
  const { handles } = rt;
  return {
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
        // A call with no actor is not the requester's: like the grant it pairs with, an approval
        // asked for by one actor answers only that actor's calls.
        if (a.requestedBy !== undefined && a.requestedBy !== ctx.actorId) return false;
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

      // A person's approval is used before a rule's: a call both approved was escalated after the rule
      // decided, so the person's is the one that let it through and must not be left for another call.
      const byDecider = [...candidateDocs].sort(
        (x, y) => Number(x.data.decidedByRule !== undefined) - Number(y.data.decidedByRule !== undefined)
      );
      for (const doc of byDecider) {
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
              code: CODE_APPROVAL_USED,
              reason:
                a.decidedByRule !== undefined
                  ? `Rule "${a.decidedByRule}" in the workspace config approved this call before it ran; no person did (approval "${a.id}").`
                  : `A person approved this call before it ran (approval "${a.id}").`,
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
          code: CODE_APPROVAL_REQUIRED,
          reason: `Commit action "${proposal.toolName}" requires explicit human approval.`,
        };
      }
      return { decision: 'abstain' };
    },
  };
}
