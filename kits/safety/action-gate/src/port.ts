import {
  CODE_STANDING_SEAL_COMMIT_FORBIDDEN,
  EVENT_GRANT_ISSUED,
  EVENT_GRANT_REVOKED,
  type GrantIssuedPayload,
  type GrantRecord,
  type GrantRevokedPayload,
  type GrantsPort,
  type GrantStatus,
  type IssueGrantInput,
  type IssueStandingSealInput,
  type ReplaceStandingSealInput,
  type StandingSealRecord,
} from '@neusym/contract-grants';
import type { ActionEffectKind, RuntimeContext } from '@neusym/sdk';
import {
  ACTION_GATE_KIT,
  DEFAULT_POLICY_VERSION,
  GRANTS_COLLECTION,
  SEALS_COLLECTION,
  VALID_EFFECTS,
} from './constants.js';
import { isCasConflict, sealChangedEvent } from './helpers.js';
import type { ActionGateRuntime } from './types.js';

/**
 * What a standing seal covers, checked: a non-empty label, at least one tool, its effects (default
 * `execute`), and its policy version. Shared by issuing and replacing a seal.
 */
function sealCoverage(input: IssueStandingSealInput): Pick<StandingSealRecord, 'workKind' | 'policyVersion' | 'tools' | 'effects'> {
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
  return {
    workKind,
    policyVersion: input.policyVersion?.trim() || DEFAULT_POLICY_VERSION,
    tools: [...input.tools],
    effects,
  };
}

export const revokeGrantInternal = async (
  rt: ActionGateRuntime,
  ctx: RuntimeContext,
  grantId: string,
  reason?: string
): Promise<GrantRecord> => {
  const { handles } = rt;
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

/**
 * Moves the tenant's active grants that can no longer authorize anything out of `active`: past
 * `expiresAtMs` to `expired`, used `maxUses` times (records written before the guard set `spent`
 * itself) to `spent`. The authorization hot path reads only `active` grants, so this keeps it
 * bounded by the grants still in force. Best effort: a grant changed meanwhile (CAS conflict) or a
 * failed write is left for the next sweep; the guard refuses such a grant whatever its status says.
 */
export async function sweepEndedGrants(rt: ActionGateRuntime, ctx: RuntimeContext): Promise<void> {
  const store = rt.handles.storeFor(ctx);
  const nowMs = ctx.nowMs();
  const active = await store.query<GrantRecord>(GRANTS_COLLECTION, { index: 'by_status', values: ['active'] });
  for (const doc of active) {
    const g = doc.data;
    const status: GrantStatus | undefined =
      g.expiresAtMs !== undefined && nowMs >= g.expiresAtMs
        ? 'expired'
        : g.maxUses !== undefined && g.usedCount >= g.maxUses
          ? 'spent'
          : undefined;
    if (status === undefined) continue;
    const updated: GrantRecord = { ...g, status, updatedAt: ctx.nowIso() };
    try {
      await store.commit({
        writes: [
          {
            kind: 'put',
            collection: GRANTS_COLLECTION,
            id: doc.id,
            data: updated as unknown as Record<string, unknown>,
            expectedVersion: doc.version,
          },
        ],
      });
    } catch {
      // Left active for the next sweep; the guard already treats it as expired or spent.
    }
  }
}

export function createGrantsPort(rt: ActionGateRuntime): GrantsPort {
  const { handles } = rt;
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
      // Issuing is the point where grants are added, so it is where ended ones are taken out of
      // the active set: it stays bounded by the grants still in force, not by every grant issued.
      await sweepEndedGrants(rt, ctx);

      return record;
    },

    async revokeGrant(ctx: RuntimeContext, grantId: string, reason?: string): Promise<GrantRecord> {
      return revokeGrantInternal(rt, ctx, grantId, reason);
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
      const coverage = sealCoverage(input);
      const store = handles.storeFor(ctx);
      const id = input.id?.trim() || handles.ids.next('seal');
      const now = ctx.nowIso();
      const record: StandingSealRecord = {
        id,
        tenantId: ctx.tenantId,
        ...coverage,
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

    async replaceStandingSeal(ctx: RuntimeContext, input: ReplaceStandingSealInput): Promise<StandingSealRecord> {
      const coverage = sealCoverage(input);
      const id = typeof input.id === 'string' ? input.id.trim() : '';
      const store = handles.storeFor(ctx);
      const existing = id.length > 0 ? await store.get<StandingSealRecord>(SEALS_COLLECTION, id) : undefined;
      if (!existing) throw new Error(`Standing seal "${id}" not found.`);
      // Revoking is a decision against the seal: it stays revoked, and new coverage takes a new id.
      if (!existing.data.active) throw new Error(`Standing seal "${id}" is revoked; issue the new coverage under a new id.`);
      const updated: StandingSealRecord = {
        ...existing.data,
        ...coverage,
        updatedAt: ctx.nowIso(),
      };
      await store.commit({
        writes: [
          {
            kind: 'put',
            collection: SEALS_COLLECTION,
            id,
            data: updated as unknown as Record<string, unknown>,
            expectedVersion: existing.version,
          },
        ],
        events: [sealChangedEvent(ctx, updated, 'replaced')],
      });
      return updated;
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
  return grantsPort;
}
