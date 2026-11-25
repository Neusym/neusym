import {
  EVENT_GOAL_REVISED,
  GOALS_CONTRACT,
  GOALS_EVENTS,
  GOALS_PORT,
  type GoalRevisedPayload,
  type GoalsPort,
} from '@nsym/contract-goals';
import {
  CODE_STANDING_SEAL_COMMIT_FORBIDDEN,
  EVENT_GRANT_ISSUED,
  EVENT_GRANT_REVOKED,
  EVENT_STANDING_SEAL_CHANGED,
  GRANTS_CONTRACT,
  GRANTS_EVENTS,
  GRANTS_PORT,
  type GrantIssuedPayload,
  type GrantRecord,
  type GrantRevokedPayload,
  type GrantStatus,
  type GrantsPort,
  type IssueGrantInput,
  type IssueStandingSealInput,
  type StandingSealChangedPayload,
  type StandingSealRecord,
} from '@nsym/contract-grants';
import { DELEGATION_POINTS, type DelegationSpawnInput } from '@nsym/contract-delegation';
import { TOOLS_POINTS, type ActionAuthorizeInput } from '@nsym/contract-tools';
import {
  StoreError,
  sha256Hex,
  stableJson,
  type ActionEffectKind,
  type KitDefinition,
  type KitManifest,
  type RuntimeContext,
} from '@nsym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const ACTION_GATE_KIT: KitManifest = kitJson as KitManifest;

const GRANTS_COLLECTION = 'grants' as const;
const SEALS_COLLECTION = 'standing_seals' as const;
const DEFAULT_POLICY_VERSION = 'v1';
const VALID_EFFECTS: ReadonlySet<ActionEffectKind> = new Set(['read', 'draft', 'execute', 'commit']);

function isCasConflict(err: unknown): boolean {
  return err instanceof StoreError && err.code === 'CAS_CONFLICT';
}

function matchesTool(tools: readonly string[], toolName: string): boolean {
  return tools.includes('*') || tools.includes(toolName);
}

/** The `standing_seal.changed` event for `seal`: ids, label, policy and coverage, nothing else. */
function sealChangedEvent(ctx: RuntimeContext, seal: StandingSealRecord, action: 'issued' | 'revoked') {
  const payload: StandingSealChangedPayload = {
    sealId: seal.id,
    action,
    workKind: seal.workKind,
    policyVersion: seal.policyVersion,
    tools: seal.tools,
    effects: seal.effects,
  };
  return { type: EVENT_STANDING_SEAL_CHANGED, source: ACTION_GATE_KIT.id, traceId: ctx.traceId, payload };
}

export const actionGateKit: KitDefinition = {
  manifest: ACTION_GATE_KIT,
  contracts: {
    ports: [GRANTS_CONTRACT, GOALS_CONTRACT],
    points: [...DELEGATION_POINTS, ...TOOLS_POINTS],
    events: [...GRANTS_EVENTS, ...GOALS_EVENTS],
  },
  create(handles, config) {
    const standingSealMode = config.standingSealMode as 'off' | 'enforce';

    const revokeGrantInternal = async (
      ctx: RuntimeContext,
      grantId: string,
      reason?: string
    ): Promise<GrantRecord> => {
      const store = handles.storeFor(ctx);
      for (let attempt = 0; attempt < 5; attempt++) {
        const existing = await store.get<GrantRecord>(GRANTS_COLLECTION, grantId);
        if (!existing) {
          throw new Error(`Grant "${grantId}" was not found.`);
        }
        if (existing.data.status === 'revoked') {
          return existing.data;
        }
        const now = ctx.nowIso();
        const updated: GrantRecord = {
          ...existing.data,
          status: 'revoked',
          version: existing.data.version + 1,
          ...(reason !== undefined ? { revokedReason: reason } : {}),
          revokedAt: now,
          updatedAt: now,
        };
        const payload: GrantRevokedPayload = {
          grantId: updated.id,
          policyVersion: updated.policyVersion,
          version: updated.version,
          ...(reason !== undefined ? { reason } : {}),
          ...(updated.goalId !== undefined ? { goalId: updated.goalId } : {}),
        };
        try {
          await store.commit({
            writes: [
              {
                kind: 'put',
                collection: GRANTS_COLLECTION,
                id: grantId,
                data: updated as unknown as Record<string, unknown>,
                expectedVersion: existing.version,
              },
            ],
            events: [
              {
                type: EVENT_GRANT_REVOKED,
                source: ACTION_GATE_KIT.id,
                traceId: ctx.traceId,
                payload,
              },
            ],
          });
          return updated;
        } catch (err) {
          if (isCasConflict(err)) continue;
          throw err;
        }
      }
      throw new Error(`Failed to revoke grant "${grantId}" after repeated concurrent updates.`);
    };

    const grantsPort: GrantsPort = {
      async issueGrant(ctx: RuntimeContext, input: IssueGrantInput): Promise<GrantRecord> {
        if (!Array.isArray(input.tools) || input.tools.length === 0) {
          throw new Error('Grant must specify at least one tool (or "*").');
        }
        if (input.maxUses !== undefined && (!Number.isInteger(input.maxUses) || input.maxUses < 1)) {
          throw new Error(`Grant maxUses must be a positive integer, got ${String(input.maxUses)}.`);
        }
        if (input.goalRevision !== undefined && (!Number.isInteger(input.goalRevision) || input.goalRevision < 1)) {
          throw new Error(`Grant goalRevision must be a positive integer, got ${String(input.goalRevision)}.`);
        }
        if (input.expiresAtMs !== undefined && (typeof input.expiresAtMs !== 'number' || !Number.isFinite(input.expiresAtMs))) {
          throw new Error(`Grant expiresAtMs must be a finite timestamp, got ${String(input.expiresAtMs)}.`);
        }
        const effects: readonly ActionEffectKind[] = input.effects && input.effects.length > 0 ? [...input.effects] : ['execute'];
        for (const e of effects) {
          if (!VALID_EFFECTS.has(e)) {
            throw new Error(`Invalid grant effect "${String(e)}".`);
          }
        }
        const store = handles.storeFor(ctx);
        const id = input.id?.trim() || handles.ids.next('grant');
        const policyVersion = input.policyVersion?.trim() || DEFAULT_POLICY_VERSION;
        const now = ctx.nowIso();

        const record: GrantRecord = {
          id,
          tenantId: ctx.tenantId,
          version: 1,
          policyVersion,
          status: 'active',
          ...(input.actorId !== undefined ? { actorId: input.actorId } : {}),
          ...(input.goalId !== undefined ? { goalId: input.goalId } : {}),
          ...(input.goalRevision !== undefined ? { goalRevision: input.goalRevision } : {}),
          ...(input.paramsHash !== undefined ? { paramsHash: input.paramsHash } : {}),
          ...(input.opKey !== undefined ? { opKey: input.opKey } : {}),
          ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
          tools: [...input.tools],
          effects,
          ...(input.maxUses !== undefined ? { maxUses: input.maxUses } : {}),
          usedCount: 0,
          ...(input.expiresAtMs !== undefined ? { expiresAtMs: input.expiresAtMs } : {}),
          createdAt: now,
          updatedAt: now,
        };

        const payload: GrantIssuedPayload = {
          grantId: record.id,
          policyVersion: record.policyVersion,
          version: record.version,
          ...(record.goalId !== undefined ? { goalId: record.goalId } : {}),
          ...(record.goalRevision !== undefined ? { goalRevision: record.goalRevision } : {}),
          tools: record.tools,
          effects: record.effects,
        };

        await store.commit({
          writes: [
            {
              kind: 'put',
              collection: GRANTS_COLLECTION,
              id,
              data: record as unknown as Record<string, unknown>,
              expectedVersion: 0,
            },
          ],
          events: [
            {
              type: EVENT_GRANT_ISSUED,
              source: ACTION_GATE_KIT.id,
              traceId: ctx.traceId,
              payload,
            },
          ],
        });

        return record;
      },

      async revokeGrant(ctx: RuntimeContext, grantId: string, reason?: string): Promise<GrantRecord> {
        return revokeGrantInternal(ctx, grantId, reason);
      },

      async getGrant(ctx: RuntimeContext, grantId: string): Promise<GrantRecord | undefined> {
        const doc = await handles.storeFor(ctx).get<GrantRecord>(GRANTS_COLLECTION, grantId);
        return doc?.data;
      },

      async listGrants(
        ctx: RuntimeContext,
        filter?: { goalId?: string; status?: GrantStatus }
      ): Promise<readonly GrantRecord[]> {
        const docs =
          filter?.status !== undefined
            ? await handles
                .storeFor(ctx)
                .query<GrantRecord>(GRANTS_COLLECTION, { index: 'by_status', values: [filter.status] })
            : await handles
                .storeFor(ctx)
                .query<GrantRecord>(GRANTS_COLLECTION, { index: 'by_tenant', values: [ctx.tenantId] });
        return docs
          .map((d) => d.data)
          .filter((g) => {
            if (filter?.goalId !== undefined && g.goalId !== filter.goalId) return false;
            if (filter?.status !== undefined && g.status !== filter.status) return false;
            return true;
          });
      },

      async issueStandingSeal(ctx: RuntimeContext, input: IssueStandingSealInput): Promise<StandingSealRecord> {
        const workKind = typeof input.workKind === 'string' ? input.workKind.trim() : '';
        if (workKind.length === 0) throw new Error('A standing seal needs a non-empty workKind label.');
        if (!Array.isArray(input.tools) || input.tools.length === 0 || input.tools.some((t) => typeof t !== 'string' || t.length === 0)) {
          throw new Error('A standing seal needs at least one tool name.');
        }
        const effects: ActionEffectKind[] = input.effects && input.effects.length > 0 ? [...new Set(input.effects)] : ['execute'];
        // contract review #5: a commit is authorized by a person, through the single-use grant an
        // approval issues; a standing policy never stands in for that.
        if (effects.includes('commit')) {
          throw Object.assign(
            new Error('A standing seal cannot cover "commit": commits are authorized by a person through an approval.'),
            { code: CODE_STANDING_SEAL_COMMIT_FORBIDDEN }
          );
        }
        const store = handles.storeFor(ctx);
        const id = input.id?.trim() || handles.ids.next('seal');
        const now = ctx.nowIso();
        const record: StandingSealRecord = {
          id,
          tenantId: ctx.tenantId,
          workKind,
          policyVersion: input.policyVersion?.trim() || DEFAULT_POLICY_VERSION,
          tools: [...input.tools],
          effects,
          active: true,
          ...(ctx.actorId !== undefined ? { createdBy: ctx.actorId } : {}),
          createdAt: now,
          updatedAt: now,
        };
        await store.commit({
          writes: [
            {
              kind: 'put',
              collection: SEALS_COLLECTION,
              id,
              data: record as unknown as Record<string, unknown>,
              expectedVersion: 0,
            },
          ],
          events: [sealChangedEvent(ctx, record, 'issued')],
        });
        return record;
      },

      async revokeStandingSeal(ctx: RuntimeContext, sealId: string): Promise<StandingSealRecord> {
        const store = handles.storeFor(ctx);
        const existing = await store.get<StandingSealRecord>(SEALS_COLLECTION, sealId);
        if (!existing) throw new Error(`Standing seal "${sealId}" not found.`);
        if (!existing.data.active) return existing.data;
        const updated: StandingSealRecord = { ...existing.data, active: false, updatedAt: ctx.nowIso() };
        await store.commit({
          writes: [
            {
              kind: 'put',
              collection: SEALS_COLLECTION,
              id: sealId,
              data: updated as unknown as Record<string, unknown>,
              expectedVersion: existing.version,
            },
          ],
          events: [sealChangedEvent(ctx, updated, 'revoked')],
        });
        return updated;
      },

      async getStandingSeal(ctx: RuntimeContext, sealId: string): Promise<StandingSealRecord | undefined> {
        const doc = await handles.storeFor(ctx).get<StandingSealRecord>(SEALS_COLLECTION, sealId);
        return doc?.data;
      },

      async listStandingSeals(
        ctx: RuntimeContext,
        filter?: { activeOnly?: boolean }
      ): Promise<readonly StandingSealRecord[]> {
        const docs = await handles
          .storeFor(ctx)
          .query<StandingSealRecord>(SEALS_COLLECTION, { index: 'by_tenant', values: [ctx.tenantId] });
        return docs
          .map((d) => d.data)
          .filter((s) => (filter?.activeOnly ? s.active : true));
      },
    };

    return {
      ports: {
        [GRANTS_PORT]: grantsPort,
      },
      guards: {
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

            // Matching active grant found: atomically increment usedCount in Phase 2 when capped (live mode only)
            if (g.maxUses !== undefined && (ctx.mode ?? 'live') === 'live') {
              const updated: GrantRecord = {
                ...g,
                usedCount: g.usedCount + 1,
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
      },
      events: {
        [EVENT_GOAL_REVISED]: async (ev, ctx) => {
          const payload = (ev.payload ?? {}) as Partial<GoalRevisedPayload>;
          if (typeof payload.goalId !== 'string' || typeof payload.revision !== 'number') return;
          const active = await grantsPort.listGrants(ctx, { goalId: payload.goalId, status: 'active' });
          for (const g of active) {
            if (g.goalRevision !== undefined && g.goalRevision < payload.revision) {
              await revokeGrantInternal(
                ctx,
                g.id,
                `Goal "${payload.goalId}" revised to revision ${payload.revision}.`
              );
            }
          }
        },
      },
    };
  },
};

export function createActionGateKit(): KitDefinition {
  return actionGateKit;
}

export default actionGateKit;
