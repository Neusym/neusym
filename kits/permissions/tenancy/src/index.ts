import { DLP_CONTRACT, DLP_PORT, MIN_DLP_MARKER_LENGTH, type DlpPort } from '@nsym/contract-dlp';
import { EXECUTOR_POINTS } from '@nsym/contract-executor';
import { INTAKE_POINTS, type TriggerAdmitInput } from '@nsym/contract-intake';
import {
  EVENT_SCOPE_REVOKED,
  SCOPES_CONTRACT,
  SCOPES_EVENTS,
  SCOPES_PORT,
  type ScopeRecord,
  type ScopeRevokedPayload,
  type ScopesPort,
} from '@nsym/contract-scopes';
import { TASKS_POINTS, type OutputReleaseInput } from '@nsym/contract-tasks';
import { TOOLS_POINTS, type ActionAuthorizeInput } from '@nsym/contract-tools';
import {
  collectStrings,
  StoreError,
  type ContextItem,
  type KitDefinition,
  type KitManifest,
  type RuntimeContext,
  type ReadOnlyTenantStoreView,
} from '@nsym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const TENANCY_KIT: KitManifest = kitJson as KitManifest;

/**
 * Reserved tenant id under which this kit keeps its cross-tenant registry (the DLP markers of
 * every tenant). No real tenant may use it; `tenant-admit` and `tenant-scope` reject it.
 */
export const PLATFORM_TENANT_ID = '__platform__';

const MARKERS_COLLECTION = 'dlp_markers';
const MARKERS_KIND = 'tenant_markers';
/**
 * One document every registration rewrites (compare-and-set), so registrations commit one at a time:
 * a registration whose clash check read the registry before another one committed is retried.
 */
const REGISTRY_HEAD_ID = '__registry__';
const REGISTRY_HEAD_KIND = 'registry_head';
const MAX_MARKER_WRITE_ATTEMPTS = 5;
/** Reserved internal tenant identifiers that no user tenant may use. */
const RESERVED_TENANT_IDS: ReadonlySet<string> = new Set([PLATFORM_TENANT_ID, REGISTRY_HEAD_ID, '__queue__']);

/** Refuses work for a platform-reserved tenant id: no kit state of a real tenant may live there. */
function assertNotReservedTenant(ctx: RuntimeContext, what: string): void {
  if (RESERVED_TENANT_IDS.has(ctx.tenantId)) {
    throw new Error(`Cannot ${what} for reserved tenant "${ctx.tenantId}".`);
  }
}

interface TenantMarkersDoc {
  tenantId: string;
  kind: typeof MARKERS_KIND;
  markers: string[];
}

interface RegistryHeadDoc {
  kind: typeof REGISTRY_HEAD_KIND;
  registrations: number;
}

function containsForeignMarker(foreignTenants: readonly TenantMarkersDoc[], texts: readonly string[]): boolean {
  return foreignTenants.some((tenant) =>
    tenant.markers.some((marker) => marker.length > 0 && texts.some((text) => text.includes(marker)))
  );
}

/** How an actor's scopes decide: every scope counts, an active one allows, a revoked one never does. */
type ScopeVerdict = 'unscoped' | 'allowed' | 'revoked' | 'producer_not_allowed';

function scopeVerdict(scopes: readonly ScopeRecord[], producer?: string, checkProducer = false): ScopeVerdict {
  if (scopes.length === 0) return 'unscoped';
  const active = scopes.filter((scope) => !scope.revoked);
  if (active.length === 0) return 'revoked';
  if (!checkProducer && producer === undefined) return 'allowed';
  return active.some(
    (scope) => !scope.allowedProducers || (producer !== undefined && producer.length > 0 && scope.allowedProducers.includes(producer))
  )
    ? 'allowed'
    : 'producer_not_allowed';
}

const byId = (a: ScopeRecord, b: ScopeRecord): number => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export const tenancyKit: KitDefinition = {
  manifest: TENANCY_KIT,
  contracts: {
    ports: [SCOPES_CONTRACT, DLP_CONTRACT],
    points: [...INTAKE_POINTS, ...EXECUTOR_POINTS, ...TOOLS_POINTS, ...TASKS_POINTS],
    events: SCOPES_EVENTS,
  },
  create(handles) {
    // The marker registry spans tenants, so it lives under the reserved platform tenant and is
    // reached only through the cross-tenant view the workspace grants (`grants.systemStore`).
    const registry = handles.systemStore;
    if (!registry) {
      throw new Error(
        `Kit "${TENANCY_KIT.id}" keeps its cross-tenant DLP registry in systemStore; the workspace must grant it (grants.systemStore).`
      );
    }

    /**
     * Markers live in the store (not in process memory), so the cross-tenant checks hold after
     * a restart and for every kernel that shares the store. Read on each check: the registry
     * is small and a stale copy would silently let another tenant's data through.
     */
    const loadAllMarkers = async (): Promise<TenantMarkersDoc[]> => {
      const docs = await registry.query<TenantMarkersDoc>(PLATFORM_TENANT_ID, MARKERS_COLLECTION, {
        index: 'by_kind',
        values: [MARKERS_KIND],
      });
      return docs.map((d) => d.data);
    };
    const loadForeignMarkers = async (currentTenantId: string): Promise<TenantMarkersDoc[]> =>
      (await loadAllMarkers()).filter((d) => d.tenantId !== currentTenantId);

    /** The tenant a host-supplied context belongs to; refuses a context the kernel did not issue. */
    const tenantOf = (ctx: RuntimeContext): string => {
      handles.storeFor(ctx);
      if (!ctx.tenantId || RESERVED_TENANT_IDS.has(ctx.tenantId)) {
        throw new Error(`Cannot keep DLP markers for reserved tenant "${ctx.tenantId}".`);
      }
      return ctx.tenantId;
    };

    /** Rewrites one tenant's marker document, retrying when another writer got there first. */
    const updateMarkers = async (tenantId: string, change: (current: readonly string[]) => string[]): Promise<void> => {
      for (let attempt = 1; ; attempt++) {
        const existing = await registry.get<TenantMarkersDoc>(PLATFORM_TENANT_ID, MARKERS_COLLECTION, tenantId);
        const current = existing?.data.markers ?? [];
        const next = [...new Set(change(current))].sort();
        if (JSON.stringify(next) === JSON.stringify(current)) return;
        const doc: TenantMarkersDoc = { tenantId, kind: MARKERS_KIND, markers: next };
        try {
          await registry.commit({
            tenantId: PLATFORM_TENANT_ID,
            writes: [
              {
                kind: 'put',
                collection: MARKERS_COLLECTION,
                id: tenantId,
                data: doc as unknown as Record<string, unknown>,
                expectedVersion: existing?.version ?? 0,
              },
            ],
          });
          return;
        } catch (err) {
          const conflict = err instanceof StoreError && err.code === 'CAS_CONFLICT';
          if (!conflict || attempt >= MAX_MARKER_WRITE_ATTEMPTS) throw err;
        }
      }
    };

    /** Host-only (`audience: "host"`): see `DLP_CONTRACT`. */
    const dlpPort: DlpPort = {
      async registerTenantMarkers(ctx, markers) {
        const tenantId = tenantOf(ctx);
        for (const marker of markers) {
          if (typeof marker !== 'string' || marker.trim().length < MIN_DLP_MARKER_LENGTH) {
            throw new Error(`A DLP marker must be a non-whitespace string of at least ${MIN_DLP_MARKER_LENGTH} characters.`);
          }
        }
        if (markers.length === 0) return;
        for (let attempt = 1; ; attempt++) {
          // Read the head first: a registration committed after this read changes it, so this commit
          // fails and the check runs again against what that registration added.
          const head = await registry.get<RegistryHeadDoc>(PLATFORM_TENANT_ID, MARKERS_COLLECTION, REGISTRY_HEAD_ID);
          const own = await registry.get<TenantMarkersDoc>(PLATFORM_TENANT_ID, MARKERS_COLLECTION, tenantId);
          const all = await loadAllMarkers();
          // Each tenant's text is checked for every other tenant's markers as substrings: a marker inside
          // (or around) another tenant's would block that tenant's own data, and the same one both.
          const taken = all.filter((d) => d.tenantId !== tenantId).flatMap((d) => d.markers);
          const clash = markers.find((marker) => taken.some((other) => other.includes(marker) || marker.includes(other)));
          if (clash !== undefined) {
            throw new Error(`DLP marker "${clash}" overlaps a marker another tenant registered.`);
          }
          const current = own?.data.markers ?? [];
          const next = [...new Set([...current, ...markers])].sort();
          if (JSON.stringify(next) === JSON.stringify(current)) return;
          const doc: TenantMarkersDoc = { tenantId, kind: MARKERS_KIND, markers: next };
          const nextHead: RegistryHeadDoc = { kind: REGISTRY_HEAD_KIND, registrations: (head?.data.registrations ?? 0) + 1 };
          try {
            await registry.commit({
              tenantId: PLATFORM_TENANT_ID,
              writes: [
                {
                  kind: 'put',
                  collection: MARKERS_COLLECTION,
                  id: REGISTRY_HEAD_ID,
                  data: nextHead as unknown as Record<string, unknown>,
                  expectedVersion: head?.version ?? 0,
                },
                {
                  kind: 'put',
                  collection: MARKERS_COLLECTION,
                  id: tenantId,
                  data: doc as unknown as Record<string, unknown>,
                  expectedVersion: own?.version ?? 0,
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

      async removeTenantMarkers(ctx, markers) {
        const tenantId = tenantOf(ctx);
        const drop = new Set(markers);
        await updateMarkers(tenantId, (current) => current.filter((marker) => !drop.has(marker)));
      },

      async listTenantMarkers(ctx) {
        const tenantId = tenantOf(ctx);
        const doc = await registry.get<TenantMarkersDoc>(PLATFORM_TENANT_ID, MARKERS_COLLECTION, tenantId);
        return [...(doc?.data.markers ?? [])];
      },
    };

    /** Every scope record of an actor, by id (`store` is a tenant view, or a guard's read-only one). */
    const actorScopes = async (
      store: ReadOnlyTenantStoreView,
      actorId: string
    ): Promise<ScopeRecord[]> =>
      (await store.query<ScopeRecord>('scopes', { index: 'by_actor', values: [actorId] })).map((d) => d.data).sort(byId);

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

    return {
      ports: { [SCOPES_PORT]: scopesPort, [DLP_PORT]: dlpPort },
      guards: {
        'tenant-admit': async ({ ctx, store }, input: Partial<TriggerAdmitInput>) => {
          if (RESERVED_TENANT_IDS.has(ctx.tenantId)) {
            return {
              decision: 'deny',
              code: 'RESERVED_TENANT',
              reason: `Tenant id "${ctx.tenantId}" is reserved for the platform.`,
            };
          }
          // Fails closed: an envelope without a declared tenant is not assumed to belong here.
          if (input.declaredTenantId !== ctx.tenantId) {
            return {
              decision: 'deny',
              code: 'TENANT_MISMATCH',
              reason: `Trigger declared tenant "${input.declaredTenantId ?? '(none)'}" does not match context tenant "${ctx.tenantId}".`,
            };
          }
          if (ctx.actorId) {
            const verdict = scopeVerdict(await actorScopes(store, ctx.actorId), input.source, true);
            if (verdict === 'revoked') {
              return {
                decision: 'deny',
                code: 'SCOPE_REVOKED',
                reason: `Every scope of actor "${ctx.actorId}" is revoked.`,
              };
            }
            if (verdict === 'producer_not_allowed') {
              return {
                decision: 'deny',
                code: 'PRODUCER_NOT_ALLOWED',
                reason: `Producer "${input.source}" is not allowed for actor "${ctx.actorId}".`,
              };
            }
          }
          return { decision: 'allow' };
        },

        'tenant-scope': async ({ ctx, store }, proposal: ActionAuthorizeInput) => {
          if (RESERVED_TENANT_IDS.has(ctx.tenantId)) {
            return {
              decision: 'deny',
              code: 'RESERVED_TENANT',
              reason: `Tenant id "${ctx.tenantId}" is reserved for the platform.`,
            };
          }
          const argTenant = proposal.args?.tenantId;
          if (typeof argTenant === 'string' && argTenant !== ctx.tenantId) {
            return {
              decision: 'deny',
              code: 'CROSS_TENANT_ACTION',
              reason: `Action "${proposal.toolName}" targets foreign tenant "${argTenant}".`,
            };
          }
          if (ctx.actorId && scopeVerdict(await actorScopes(store, ctx.actorId)) === 'revoked') {
            return {
              decision: 'deny',
              code: 'SCOPE_REVOKED',
              reason: `Every scope of actor "${ctx.actorId}" is revoked.`,
            };
          }
          return { decision: 'abstain' };
        },

        'tenant-dlp': async ({ ctx }, output: OutputReleaseInput) => {
          if (RESERVED_TENANT_IDS.has(ctx.tenantId)) {
            return {
              decision: 'deny',
              code: 'RESERVED_TENANT',
              reason: `Tenant id "${ctx.tenantId}" is reserved for the platform.`,
            };
          }
          const foreignTenants = await loadForeignMarkers(ctx.tenantId);
          if (containsForeignMarker(foreignTenants, collectStrings([output.text ?? '', output.structured]))) {
            // The reason is stored on the task, which this tenant can read: it never names the other
            // tenant, nor which of its markers matched.
            return {
              decision: 'deny',
              code: 'CROSS_TENANT_DLP_BLOCKED',
              reason: 'Output blocked: it contains data another tenant registered as sensitive.',
            };
          }
          return { decision: 'abstain' };
        },
      },
      filters: {
        'tenant-filter': async (ctx: RuntimeContext, _input: unknown, items: readonly ContextItem[]) => {
          // A reserved tenant has no context of its own to show a model.
          if (RESERVED_TENANT_IDS.has(ctx.tenantId)) return [];
          const foreignTenants = await loadForeignMarkers(ctx.tenantId);
          return items.filter(
            (item) =>
              item.tenantId === ctx.tenantId && !containsForeignMarker(foreignTenants, collectStrings(item.content))
          );
        },
      },
    };
  },
};

export function createTenancyKit(): KitDefinition {
  return tenancyKit;
}

export default tenancyKit;
