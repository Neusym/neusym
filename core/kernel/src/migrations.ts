import type {
  CollectionSpec,
  CommitRequest,
  CommitResult,
  FenceCheck,
  KitManifest,
  KitMigration,
  RuntimeContext,
  StoreSlot,
} from '@neusym/sdk';
import { createKitDataScope, createTenantStoreView, eventRunContextOf } from './tenant-store.js';

export const KIT_SCHEMA_VERSIONS_COLLECTION = '__kit_schema_versions' as const;
export const CODE_KIT_MIGRATION_MISSING = 'KIT_MIGRATION_MISSING' as const;
export const CODE_KIT_SCHEMA_DOWNGRADE_FORBIDDEN = 'KIT_SCHEMA_DOWNGRADE_FORBIDDEN' as const;
export const CODE_KIT_MIGRATION_FENCE_CONFLICT = 'KIT_MIGRATION_FENCE_CONFLICT' as const;

export const KIT_SCHEMA_VERSIONS_SPEC: CollectionSpec = {
  name: KIT_SCHEMA_VERSIONS_COLLECTION,
  indexes: [],
};

export interface StoredKitSchemaVersion {
  readonly kitId: string;
  readonly version: number;
  readonly migratedAt: string;
}

export interface KitMigrationPlanReport {
  readonly kitId: string;
  readonly tenantId: string;
  readonly fromVersion: number;
  readonly targetVersion: number;
  readonly steps: readonly { readonly fromVersion: number; readonly toVersion: number; readonly description?: string }[];
  readonly applied: boolean;
}

/**
 * The steps that take a kit's data from `fromVersion` to `targetVersion`: the shortest path through
 * the declared `migrations` (fewest steps), or `KIT_MIGRATION_MISSING` when none reaches the target
 * and `KIT_SCHEMA_DOWNGRADE_FORBIDDEN` when the stored version is the newer one.
 */
export function resolveMigrationChain(
  kitId: string,
  fromVersion: number,
  targetVersion: number,
  migrations: readonly KitMigration[]
): readonly KitMigration[] {
  if (fromVersion > targetVersion) {
    throw Object.assign(
      new Error(
        `Kit "${kitId}" persisted schema version (${fromVersion}) is newer than manifest dataSchemaVersion (${targetVersion}); downgrades are forbidden.`
      ),
      { code: CODE_KIT_SCHEMA_DOWNGRADE_FORBIDDEN, kitId, fromVersion, targetVersion }
    );
  }
  if (fromVersion === targetVersion) return [];

  const byFrom = new Map<number, KitMigration[]>();
  for (const m of migrations) {
    if (!Number.isInteger(m.fromVersion) || !Number.isInteger(m.toVersion) || m.toVersion <= m.fromVersion) {
      throw Object.assign(
        new Error(`Kit "${kitId}" declared invalid migration range ${m.fromVersion} -> ${m.toVersion}.`),
        { code: CODE_KIT_MIGRATION_MISSING, kitId }
      );
    }
    // A step past the target never helps: the data would end newer than the code reading it.
    if (m.fromVersion < fromVersion || m.toVersion > targetVersion) continue;
    const steps = byFrom.get(m.fromVersion) ?? [];
    steps.push(m);
    byFrom.set(m.fromVersion, steps);
  }
  // Larger jumps first (a step declared twice keeps its first declaration), so of equally short
  // paths the one taking the larger jumps first wins, as the earlier greedy walk preferred.
  for (const steps of byFrom.values()) steps.sort((a, b) => b.toVersion - a.toVersion);

  // Breadth first from the stored version: the first step that reaches a version ends the shortest
  // path to it. A greedy walk (always the largest jump) failed where that jump overshot the target or
  // led to a version no step leaves, though smaller steps reached the target.
  const reachedBy = new Map<number, KitMigration>();
  const frontier: number[] = [fromVersion];
  for (let i = 0; i < frontier.length && !reachedBy.has(targetVersion); i++) {
    for (const step of byFrom.get(frontier[i]!) ?? []) {
      if (reachedBy.has(step.toVersion)) continue;
      reachedBy.set(step.toVersion, step);
      frontier.push(step.toVersion);
    }
  }
  if (!reachedBy.has(targetVersion)) {
    throw Object.assign(
      new Error(
        `Kit "${kitId}" has no migration path from version ${fromVersion} to target dataSchemaVersion ${targetVersion}.`
      ),
      { code: CODE_KIT_MIGRATION_MISSING, kitId, fromVersion, targetVersion }
    );
  }
  const chain: KitMigration[] = [];
  for (let version = targetVersion; version !== fromVersion; ) {
    const step = reachedBy.get(version)!;
    chain.unshift(step);
    version = step.fromVersion;
  }
  return chain;
}

/**
 * `store` with every commit made under the migration's `fence`, so a migrator whose fence a newer
 * one took (another process running the same migration) is refused (`FENCE_STALE`) from its next
 * write on, instead of migrating the same data a second time alongside it. A commit has one fence:
 * a step's commit that names its own would replace the migration's, so it is refused.
 */
function commitsUnderFence(store: StoreSlot, fence: FenceCheck, kitId: string): StoreSlot {
  const commit = async (request: CommitRequest): Promise<CommitResult> => {
    if (request.fence !== undefined) {
      throw Object.assign(
        new Error(
          `Kit "${kitId}" migration step committed under its own fence "${request.fence.scope}"; steps commit under the migration's fence, so they may not name another.`
        ),
        { code: CODE_KIT_MIGRATION_FENCE_CONFLICT, kitId }
      );
    }
    return store.commit({ ...request, fence });
  };
  return new Proxy(store, {
    get(target, prop) {
      if (prop === 'commit') return commit;
      const value: unknown = Reflect.get(target, prop, target);
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}

export async function runKitMigrationsForTenant(options: {
  readonly store: StoreSlot;
  readonly tenantId: string;
  readonly manifest: KitManifest;
  readonly migrations: readonly KitMigration[];
  readonly makeContext: (tenantId: string) => RuntimeContext;
  readonly dryRun?: boolean;
}): Promise<KitMigrationPlanReport | undefined> {
  const { store, tenantId, manifest, migrations, makeContext, dryRun = false } = options;
  const targetVersion = manifest.dataSchemaVersion;
  if (targetVersion === undefined) return undefined;

  const existingDoc = await store.get<StoredKitSchemaVersion>(
    tenantId,
    KIT_SCHEMA_VERSIONS_COLLECTION,
    manifest.id
  );
  // Existing un-stamped stores start at schema v1 so 1 -> N migrations upgrade v1 documents cleanly.
  const currentVersion = existingDoc?.data.version ?? 1;
  const chain = resolveMigrationChain(manifest.id, currentVersion, targetVersion, migrations);

  if (dryRun) {
    return {
      kitId: manifest.id,
      tenantId,
      fromVersion: currentVersion,
      targetVersion,
      steps: chain.map((s) => ({
        fromVersion: s.fromVersion,
        toVersion: s.toVersion,
        ...(s.description !== undefined ? { description: s.description } : {}),
      })),
      applied: false,
    };
  }

  if (chain.length === 0 && existingDoc !== undefined) {
    return {
      kitId: manifest.id,
      tenantId,
      fromVersion: currentVersion,
      targetVersion,
      steps: [],
      applied: false,
    };
  }

  const fenceScope = `__kit_migration:${manifest.id}`;
  const epoch = await store.acquireFence(tenantId, fenceScope);
  const reloadedDoc = await store.get<StoredKitSchemaVersion>(
    tenantId,
    KIT_SCHEMA_VERSIONS_COLLECTION,
    manifest.id
  );
  const reloadedVersion = reloadedDoc?.data.version ?? 1;
  const effectiveChain = resolveMigrationChain(manifest.id, reloadedVersion, targetVersion, migrations);

  const ctx = makeContext(tenantId);
  const fence: FenceCheck = { scope: fenceScope, epoch };
  // The stored version follows each step (stamped under the fence, compare-and-set on the record), so
  // a chain that fails part-way resumes after the last step that finished instead of running it
  // again on data it already migrated. A crash inside a step, between its own commits and its stamp,
  // still runs that step again: a step should be safe to repeat, or make its writes in one commit.
  let expectedVersion = reloadedDoc ? reloadedDoc.version : 0;
  const stamp = async (version: number): Promise<void> => {
    const record: StoredKitSchemaVersion = { kitId: manifest.id, version, migratedAt: ctx.nowIso() };
    await store.commit({
      tenantId,
      fence,
      writes: [
        {
          kind: 'put',
          collection: KIT_SCHEMA_VERSIONS_COLLECTION,
          id: manifest.id,
          data: record as unknown as Record<string, unknown>,
          expectedVersion,
        },
      ],
    });
    const stamped = await store.get(tenantId, KIT_SCHEMA_VERSIONS_COLLECTION, manifest.id);
    expectedVersion = stamped?.version ?? expectedVersion + 1;
  };

  try {
    if (effectiveChain.length > 0) {
      const scope = createKitDataScope(manifest);
      const fenced = commitsUnderFence(store, fence, manifest.id);
      const kitStore = createTenantStoreView(fenced, tenantId, scope, eventRunContextOf(ctx));
      for (const step of effectiveChain) {
        await step.migrate(kitStore, ctx);
        await stamp(step.toVersion);
      }
    } else if (reloadedDoc === undefined) {
      // Nothing to migrate, but the tenant's data is at the target from now on.
      await stamp(targetVersion);
    }
  } catch (err) {
    // Another migrator took the fence (or the record) and finished: nothing was left for this one.
    const code = (err as { code?: unknown } | null)?.code;
    if (code === 'CAS_CONFLICT' || code === 'FENCE_STALE') {
      const checkDoc = await store.get<StoredKitSchemaVersion>(
        tenantId,
        KIT_SCHEMA_VERSIONS_COLLECTION,
        manifest.id
      );
      if (checkDoc?.data.version === targetVersion) {
        return {
          kitId: manifest.id,
          tenantId,
          fromVersion: reloadedVersion,
          targetVersion,
          steps: [],
          applied: false,
        };
      }
    }
    throw err;
  }

  return {
    kitId: manifest.id,
    tenantId,
    fromVersion: reloadedVersion,
    targetVersion,
    steps: effectiveChain.map((s) => ({
      fromVersion: s.fromVersion,
      toVersion: s.toVersion,
      ...(s.description !== undefined ? { description: s.description } : {}),
    })),
    applied: effectiveChain.length > 0 || reloadedDoc === undefined,
  };
}
