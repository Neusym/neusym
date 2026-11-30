import type { DelegationSpawnInput } from '@neusym/contract-delegation';
import { GOALS_PORT, type GoalsPort } from '@neusym/contract-goals';
import type { GrantRecord, StandingSealRecord } from '@neusym/contract-grants';
import type { ActionAuthorizeInput } from '@neusym/contract-tools';
import { sha256Hex, stableJson, type KitInstance } from '@neusym/sdk';
import { GRANTS_COLLECTION, SEALS_COLLECTION } from './constants.js';
import { matchesTool } from './helpers.js';
import type { ActionGateRuntime } from './types.js';

export function createActionGateGuards(rt: ActionGateRuntime): NonNullable<KitInstance['guards']> {
  const { handles, standingSealMode } = rt;
  return {
    'level-and-grant': async ({ ctx, store }, proposal: ActionAuthorizeInput) => {
      // Read and draft actions require no execution grant; as authority for `action.authorize`,
      // explicitly allow them once all earlier guards (level ceiling, tenancy, budget, taint, precheck) pass.
      if (proposal.effect === 'read' || proposal.effect === 'draft') {
        return { decision: 'allow' };
      }

      const nowMs = ctx.nowMs();
      // Hot path: scan only currently active grants first so historical revoked grants never
      // slow down normal authorization. Only query revoked grants when no active grant matched.
      const activeGrantDocs = await store.query<GrantRecord>(GRANTS_COLLECTION, {
        index: 'by_status',
        values: ['active'],
      });

      const proposalParamsHash = sha256Hex(
        stableJson({ toolName: proposal.toolName, args: proposal.args ?? {} })
      );
      const matchesCandidate = (doc: { data: GrantRecord }): boolean => {
        const g = doc.data;
        if (!matchesTool(g.tools, proposal.toolName)) return false;
        if (!g.effects.includes(proposal.effect)) return false;
        if (g.actorId !== undefined && g.actorId !== ctx.actorId) return false;
        if (g.goalId !== undefined && g.goalId !== proposal.goalId) return false;
        if (g.paramsHash !== undefined && g.paramsHash !== proposalParamsHash) return false;
        if (g.opKey !== undefined && g.opKey !== proposal.opKey) return false;
        // review #58: a grant issued for one task's call is never spent by another task.
        if (g.taskId !== undefined && g.taskId !== ctx.taskId) return false;
        return true;
      };
      const candidates = activeGrantDocs.filter(matchesCandidate);

      const goals = handles.getPort<GoalsPort>(GOALS_PORT);
      // review #61: the revision a call is for: the one it names, else the goal's live revision.
      // Grants bound to another revision of the goal (revoked or gone stale when it was revised)
      // do not answer this call, so a commit under the new revision asks for a new approval
      // instead of being denied for the old one.
      const liveRevisions = new Map<string, number | undefined>();
      const revisionFor = async (goalId: string): Promise<number | undefined> => {
        if (proposal.goalRevision !== undefined) return proposal.goalRevision;
        if (!liveRevisions.has(goalId)) {
          liveRevisions.set(goalId, goals ? (await goals.getGoal(ctx, goalId))?.revision : undefined);
        }
        return liveRevisions.get(goalId);
      };
      let sawRevoked: GrantRecord | undefined;
      let sawInactiveGoal: GrantRecord | undefined;
      let sawStaleGoal: GrantRecord | undefined;
      let sawExpiredOrUsed: GrantRecord | undefined;

      for (const doc of candidates) {
        const g = doc.data;
        if (g.goalId !== undefined && g.goalRevision !== undefined) {
          const callRevision = await revisionFor(g.goalId);
          if (callRevision !== undefined && callRevision !== g.goalRevision) continue;
        }
        if (g.status === 'revoked') {
          sawRevoked = g;
          continue;
        }
        if (g.expiresAtMs !== undefined && nowMs >= g.expiresAtMs) {
          sawExpiredOrUsed = g;
          continue;
        }
        if (g.maxUses !== undefined && g.usedCount >= g.maxUses) {
          sawExpiredOrUsed = g;
          continue;
        }
        if (goals && g.goalId !== undefined) {
          const liveGoal = await goals.getGoal(ctx, g.goalId);
          if (!liveGoal || liveGoal.status !== 'active') {
            sawInactiveGoal = g;
            continue;
          }
          if (g.goalRevision !== undefined && liveGoal.revision !== g.goalRevision) {
            sawStaleGoal = g;
            continue;
          }
        }
        if (
          g.goalRevision !== undefined &&
          proposal.goalRevision !== undefined &&
          proposal.goalRevision !== g.goalRevision
        ) {
          sawStaleGoal = g;
          continue;
        }

        // Matching active grant found: atomically increment usedCount in Phase 2 when capped (live mode only).
        // The use that reaches maxUses also moves the grant to `spent`, so used single-use approval
        // grants leave the active set this hot path reads instead of piling up in it.
        if (g.maxUses !== undefined && (ctx.mode ?? 'live') === 'live') {
          const usedCount = g.usedCount + 1;
          const updated: GrantRecord = {
            ...g,
            ...(usedCount >= g.maxUses ? { status: 'spent' as const } : {}),
            usedCount,
            updatedAt: ctx.nowIso(),
          };
          return {
            decision: 'allow',
            commitWrites: [
              {
                kind: 'put',
                collection: GRANTS_COLLECTION,
                id: doc.id,
                data: updated as unknown as Record<string, unknown>,
                expectedVersion: doc.version,
              },
            ],
          };
        }
        return { decision: 'allow' };
      }

      // Cold/failure path: only check revoked grants if no active grant authorized the call.
      if (!sawRevoked) {
        const revokedGrantDocs = await store.query<GrantRecord>(GRANTS_COLLECTION, {
          index: 'by_status',
          values: ['revoked'],
        });
        for (const doc of revokedGrantDocs) {
          if (!matchesCandidate(doc)) continue;
          const g = doc.data;
          if (g.goalId !== undefined && g.goalRevision !== undefined) {
            const callRevision = await revisionFor(g.goalId);
            if (callRevision !== undefined && callRevision !== g.goalRevision) continue;
          }
          sawRevoked = g;
          break;
        }
      }

      // Optional standing-seal fallback when standingSealMode === 'enforce'
      if (standingSealMode === 'enforce') {
        const seals = await store.query<StandingSealRecord>(SEALS_COLLECTION, {
          index: 'by_tenant',
          values: [ctx.tenantId],
        });
        // contract review #5: never for a commit, whatever an older seal record lists.
        const matchedSeal =
          proposal.effect === 'commit'
            ? undefined
            : seals.find(
                (s) => s.data.active && matchesTool(s.data.tools, proposal.toolName) && s.data.effects.includes(proposal.effect)
              );
        if (matchedSeal) {
          return { decision: 'allow' };
        }
      }

      // A commit is authorized by a person: its grant is the single-use one an approval issues. With
      // no grant to use yet (none, or only spent or expired ones), the action waits for an approval
      // instead of being denied for a grant nothing else can issue. A revoked grant, or one bound to
      // a goal that is no longer active or was revised, still denies.
      if (proposal.effect === 'commit' && !sawRevoked && !sawInactiveGoal && !sawStaleGoal) {
        return {
          decision: 'require_approval',
          code: sawExpiredOrUsed ? 'GRANT_EXPIRED' : 'GRANT_REQUIRED',
          reason: sawExpiredOrUsed
            ? `Grant "${sawExpiredOrUsed.id}" for commit action "${proposal.toolName}" is spent or expired; a new approval issues the next one.`
            : `Commit action "${proposal.toolName}" needs an approval, which issues its single-use grant.`,
        };
      }

      if (sawInactiveGoal) {
        return {
          decision: 'deny',
          code: 'GRANT_GOAL_INACTIVE',
          reason: `Grant "${sawInactiveGoal.id}" is bound to goal "${sawInactiveGoal.goalId}", which is not active.`,
        };
      }
      if (sawStaleGoal) {
        return {
          decision: 'deny',
          code: 'GRANT_GOAL_STALE',
          reason: `Grant "${sawStaleGoal.id}" is bound to stale goal revision ${sawStaleGoal.goalRevision}.`,
        };
      }
      if (sawExpiredOrUsed) {
        return {
          decision: 'deny',
          code: 'GRANT_EXPIRED',
          reason: `Grant "${sawExpiredOrUsed.id}" is expired or exhausted.`,
        };
      }
      if (sawRevoked) {
        return {
          decision: 'deny',
          code: 'GRANT_REVOKED',
          reason: `Grant "${sawRevoked.id}" (policyVersion "${sawRevoked.policyVersion}") was revoked; "${proposal.toolName}" denied.`,
        };
      }
      return {
        decision: 'deny',
        code: 'GRANT_REQUIRED',
        reason: `Action "${proposal.toolName}" (${proposal.effect}) requires an active execution grant.`,
      };
    },

    'delegation-policy': async ({ ctx, store }, _input: DelegationSpawnInput) => {
      if (standingSealMode !== 'enforce') return { decision: 'abstain' };
      const seals = await store.query<StandingSealRecord>(SEALS_COLLECTION, {
        index: 'by_tenant',
        values: [ctx.tenantId],
      });
      if (!seals.some((s) => s.data.active)) {
        return {
          decision: 'deny',
          code: 'STANDING_SEAL_REQUIRED',
          reason: 'Delegation requires an active standing seal when standingSealMode is "enforce".',
        };
      }
      return { decision: 'abstain' };
    },
  };
}
