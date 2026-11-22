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
const MAX_MARKER_WRITE_ATTEMPTS = 3;

interface TenantMarkersDoc {
  tenantId: string;
  kind: typeof MARKERS_KIND;
  markers: string[];
}

function containsForeignMarker(foreignTenants: readonly TenantMarkersDoc[], texts: readonly string[]): boolean {
  return foreignTenants.some((tenant) =>
    tenant.markers.some((marker) => marker.length > 0 && texts.some((text) => text.includes(marker)))
  );
}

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
      if (!ctx.tenantId || ctx.tenantId === PLATFORM_TENANT_ID) {
        throw new Error(`Cannot keep DLP markers for tenant "${ctx.tenantId}".`);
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
          if (typeof marker !== 'string' || marker.length < MIN_DLP_MARKER_LENGTH) {
            throw new Error(`A DLP marker must be a string of at least ${MIN_DLP_MARKER_LENGTH} characters.`);
          }
        }
        if (markers.length === 0) return;
        // A marker two tenants share would block each of them in the other's output.
        const taken = new Set((await loadForeignMarkers(tenantId)).flatMap((d) => d.markers));
        const clash = markers.find((marker) => taken.has(marker));
        if (clash !== undefined) {
          throw new Error(`DLP marker "${clash}" is already registered by another tenant.`);
        }
        await updateMarkers(tenantId, (current) => [...current, ...markers]);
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

    const scopesPort: ScopesPort = {
      async grantScope(ctx, scope) {
        const record: ScopeRecord = { ...scope, tenantId: ctx.tenantId, revoked: false };
        await handles.storeFor(ctx).commit({
          writes: [
            {
              kind: 'put',
              collection: 'scopes',
              id: record.id,
              data: record as unknown as Record<string, unknown>,
            },
          ],
        });
        return record;
      },

      async revokeScope(ctx, scopeId) {
        const store = handles.storeFor(ctx);
        const existing = await store.get<ScopeRecord>('scopes', scopeId);
        if (!existing) return;
        const updated: ScopeRecord = { ...existing.data, revoked: true };
        const payload: ScopeRevokedPayload = { scopeId, actorId: updated.actorId };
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
      },

      async getActorScope(ctx, actorId) {
        const docs = await handles
          .storeFor(ctx)
          .query<ScopeRecord>('scopes', { index: 'by_actor', values: [actorId] });
        return docs[0]?.data;
      },

      async isProducerAllowed(ctx, producerId) {
        if (!ctx.actorId) return true;
        const scope = await scopesPort.getActorScope(ctx, ctx.actorId);
        if (!scope) return true;
        if (scope.revoked) return false;
        if (scope.allowedProducers && !scope.allowedProducers.includes(producerId)) return false;
        return true;
      },
    };

    return {
      ports: { [SCOPES_PORT]: scopesPort, [DLP_PORT]: dlpPort },
      guards: {
        'tenant-admit': async ({ ctx, store }, input: Partial<TriggerAdmitInput>) => {
          if (ctx.tenantId === PLATFORM_TENANT_ID) {
            return {
              decision: 'deny',
              code: 'RESERVED_TENANT',
              reason: `Tenant id "${PLATFORM_TENANT_ID}" is reserved for the platform.`,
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
            const docs = await store.query<ScopeRecord>('scopes', {
              index: 'by_actor',
              values: [ctx.actorId],
            });
            const scope = docs[0]?.data;
            if (scope?.revoked) {
              return {
                decision: 'deny',
                code: 'SCOPE_REVOKED',
                reason: `Scope for actor "${ctx.actorId}" is revoked.`,
              };
            }
            if (scope?.allowedProducers && input.source && !scope.allowedProducers.includes(input.source)) {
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
          if (ctx.tenantId === PLATFORM_TENANT_ID) {
            return {
              decision: 'deny',
              code: 'RESERVED_TENANT',
              reason: `Tenant id "${PLATFORM_TENANT_ID}" is reserved for the platform.`,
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
          if (ctx.actorId) {
            const docs = await store.query<ScopeRecord>('scopes', {
              index: 'by_actor',
              values: [ctx.actorId],
            });
            if (docs[0]?.data.revoked) {
              return {
                decision: 'deny',
                code: 'SCOPE_REVOKED',
                reason: `Scope for actor "${ctx.actorId}" is revoked.`,
              };
            }
          }
          return { decision: 'abstain' };
        },

        'tenant-dlp': async ({ ctx }, output: OutputReleaseInput) => {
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
