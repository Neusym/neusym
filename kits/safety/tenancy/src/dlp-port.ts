import { MIN_DLP_MARKER_LENGTH, type DlpPort } from '@neusym/contract-dlp';
import { StoreError, type RuntimeContext } from '@neusym/sdk';
import {
  MARKERS_COLLECTION,
  MARKERS_KIND,
  MAX_CACHED_MATCHERS,
  MAX_MARKER_WRITE_ATTEMPTS,
  PLATFORM_TENANT_ID,
  REGISTRY_HEAD_ID,
  REGISTRY_HEAD_KIND,
  RESERVED_TENANT_IDS,
} from './constants.js';
import { compileForeignMatcher } from './helpers.js';
import type { RegistryHeadDoc, TenancyRuntime, TenantMarkersDoc } from './types.js';

export const loadAllMarkers = async (rt: TenancyRuntime): Promise<TenantMarkersDoc[]> => {
  const { registry } = rt;
  const docs = await registry.query<TenantMarkersDoc>(PLATFORM_TENANT_ID, MARKERS_COLLECTION, {
    index: 'by_kind',
    values: [MARKERS_KIND],
  });
  return docs.map((d) => d.data);
};

/**
 * The matcher for every other tenant's markers, as of now. Markers live in the store (not in
 * process memory), so the cross-tenant checks hold after a restart and for every kernel that shares
 * the store; a stale copy would let another tenant's data through. So each check reads the
 * registry head (one point read): every marker write rewrites the head in the same commit, and the
 * full registry is read again, and matchers rebuilt, only when the head's version moved. The head is
 * read before the markers, so a copy is never tagged with a version newer than what it holds.
 */
export const foreignMarkerMatcher = async (rt: TenancyRuntime, tenantId: string): Promise<RegExp | null> => {
  const head = await rt.registry.get<RegistryHeadDoc>(PLATFORM_TENANT_ID, MARKERS_COLLECTION, REGISTRY_HEAD_ID);
  const headVersion = head?.version ?? 0;
  if (rt.markerCache?.headVersion !== headVersion) {
    rt.markerCache = { headVersion, docs: await loadAllMarkers(rt), foreignMatchers: new Map() };
  }
  const cache = rt.markerCache;
  const known = cache.foreignMatchers.get(tenantId);
  if (known !== undefined) return known;
  const matcher = compileForeignMatcher(cache.docs, tenantId);
  if (cache.foreignMatchers.size >= MAX_CACHED_MATCHERS) cache.foreignMatchers.clear();
  cache.foreignMatchers.set(tenantId, matcher);
  return matcher;
};

/** The tenant a host-supplied context belongs to; refuses a context the kernel did not issue. */
export const tenantOf = (rt: TenancyRuntime, ctx: RuntimeContext): string => {
  const { handles } = rt;
  handles.storeFor(ctx);
  if (!ctx.tenantId || RESERVED_TENANT_IDS.has(ctx.tenantId)) {
    throw new Error(`Cannot keep DLP markers for reserved tenant "${ctx.tenantId}".`);
  }
  return ctx.tenantId;
};

/**
 * Rewrites one tenant's marker document, retrying when another writer got there first. It rewrites
 * the registry head in the same commit, as a registration does, so every kernel's cached copy of
 * the registry is replaced on its next check.
 */
export const updateMarkers = async (rt: TenancyRuntime, tenantId: string, change: (current: readonly string[]) => string[]): Promise<void> => {
  const { registry } = rt;
  for (let attempt = 1; ; attempt++) {
    const head = await registry.get<RegistryHeadDoc>(PLATFORM_TENANT_ID, MARKERS_COLLECTION, REGISTRY_HEAD_ID);
    const existing = await registry.get<TenantMarkersDoc>(PLATFORM_TENANT_ID, MARKERS_COLLECTION, tenantId);
    const current = existing?.data.markers ?? [];
    const next = [...new Set(change(current))].sort();
    if (JSON.stringify(next) === JSON.stringify(current)) return;
    const doc: TenantMarkersDoc = { tenantId, kind: MARKERS_KIND, markers: next };
    const nextHead: RegistryHeadDoc = { kind: REGISTRY_HEAD_KIND, registrations: head?.data.registrations ?? 0 };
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

export function createDlpPort(rt: TenancyRuntime): DlpPort {
  const { registry } = rt;
  /** Host-only (`audience: "host"`): see `DLP_CONTRACT`. */
  const dlpPort: DlpPort = {
    async registerTenantMarkers(ctx, markers) {
      const tenantId = tenantOf(rt, ctx);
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
        const all = await loadAllMarkers(rt);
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
      const tenantId = tenantOf(rt, ctx);
      const drop = new Set(markers);
      await updateMarkers(rt, tenantId, (current) => current.filter((marker) => !drop.has(marker)));
    },

    async listTenantMarkers(ctx) {
      const tenantId = tenantOf(rt, ctx);
      const doc = await registry.get<TenantMarkersDoc>(PLATFORM_TENANT_ID, MARKERS_COLLECTION, tenantId);
      return [...(doc?.data.markers ?? [])];
    },
  };
  return dlpPort;
}
