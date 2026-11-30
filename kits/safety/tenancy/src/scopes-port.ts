import {
  EVENT_SCOPE_REVOKED,
  type ScopeRecord,
  type ScopeRevokedPayload,
  type ScopesPort,
} from '@neusym/contract-scopes';
import { StoreError, type ReadOnlyTenantStoreView } from '@neusym/sdk';
import { MAX_MARKER_WRITE_ATTEMPTS, RESERVED_TENANT_IDS, TENANCY_KIT } from './constants.js';
import { assertNotReservedTenant, byId, scopeVerdict } from './helpers.js';
import type { TenancyRuntime } from './types.js';

/** Every scope record of an actor, by id (`store` is a tenant view, or a guard's read-only one). */
export const actorScopes = async (
  store: ReadOnlyTenantStoreView,
  actorId: string
): Promise<ScopeRecord[]> =>
  (await store.query<ScopeRecord>('scopes', { index: 'by_actor', values: [actorId] })).map((d) => d.data).sort(byId);

export function createScopesPort(rt: TenancyRuntime): ScopesPort {
  const { handles } = rt;
  const scopesPort: ScopesPort = {
    async grantScope(ctx, scope) {
      if (RESERVED_TENANT_IDS.has(ctx.tenantId)) {
        throw new Error(`Cannot grant actor scopes for reserved tenant "${ctx.tenantId}".`);
      }
      const record: ScopeRecord = { ...scope, tenantId: ctx.tenantId, revoked: false };
      const store = handles.storeFor(ctx);
      // review #14: a scope id names one grant to one actor for good. Re-granting a revoked id
      // would silently un-revoke it, and moving an id to another actor would leave its first
      // actor with no scopes at all, which reads as unscoped (unrestricted).
      const existing = await store.get<ScopeRecord>('scopes', record.id);
      if (existing?.data.revoked === true) {
        throw Object.assign(
          new Error(`Scope "${record.id}" was revoked and cannot be granted again; grant a new scope id.`),
          { code: 'SCOPE_REVOKED' }
        );
      }
      if (existing && existing.data.actorId !== record.actorId) {
        throw Object.assign(
          new Error(`Scope id "${record.id}" already belongs to another actor.`),
          { code: 'SCOPE_ID_IN_USE' }
        );
      }
      await store.commit({
        writes: [
          {
            kind: 'put',
            collection: 'scopes',
            id: record.id,
            data: record as unknown as Record<string, unknown>,
            expectedVersion: existing?.version ?? 0,
          },
        ],
      });
      return record;
    },

    async revokeScope(ctx, scopeId) {
      assertNotReservedTenant(ctx, 'revoke actor scopes');
      const store = handles.storeFor(ctx);
      for (let attempt = 1; ; attempt++) {
        const existing = await store.get<ScopeRecord>('scopes', scopeId);
        if (!existing || existing.data.revoked) return;
        const updated: ScopeRecord = { ...existing.data, revoked: true };
        const payload: ScopeRevokedPayload = { scopeId, actorId: updated.actorId };
        try {
          await store.commit({
            writes: [
              {
                kind: 'put',
                collection: 'scopes',
                id: scopeId,
                data: updated as unknown as Record<string, unknown>,
                expectedVersion: existing.version,
              },
            ],
            events: [
              {
                type: EVENT_SCOPE_REVOKED,
                source: TENANCY_KIT.id,
                traceId: ctx.traceId,
                payload,
              },
            ],
          });
          return;
        } catch (err) {
          const conflict = err instanceof StoreError && err.code === 'CAS_CONFLICT';
          if (!conflict || attempt >= MAX_MARKER_WRITE_ATTEMPTS) throw err;
        }
      }
    },

    async listActorScopes(ctx, actorId) {
      assertNotReservedTenant(ctx, 'list actor scopes');
      return actorScopes(handles.storeFor(ctx), actorId);
    },

    async getActorScope(ctx, actorId) {
      assertNotReservedTenant(ctx, 'read actor scopes');
      const scopes = await actorScopes(handles.storeFor(ctx), actorId);
      return scopes.find((scope) => !scope.revoked) ?? scopes[0];
    },

    async isProducerAllowed(ctx, producerId) {
      // Fails closed: nothing is produced into a reserved tenant.
      if (RESERVED_TENANT_IDS.has(ctx.tenantId)) return false;
      if (!ctx.actorId) return true;
      const verdict = scopeVerdict(await actorScopes(handles.storeFor(ctx), ctx.actorId), producerId, true);
      return verdict === 'unscoped' || verdict === 'allowed';
    },
  };
  return scopesPort;
}
