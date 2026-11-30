import type {
  CollectionSpec,
  KitManifest,
  KitMigration,
  RuntimeContext,
  StoreSlot,
} from '@neusym/sdk';
import { createKitDataScope, createTenantStoreView, eventRunContextOf } from './tenant-store.js';

export const KIT_SCHEMA_VERSIONS_COLLECTION = '__kit_schema_versions' as const;
export const CODE_KIT_MIGRATION_MISSING = 'KIT_MIGRATION_MISSING' as const;
export const CODE_KIT_SCHEMA_DOWNGRADE_FORBIDDEN = 'KIT_SCHEMA_DOWNGRADE_FORBIDDEN' as const;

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

  const byFrom = new Map<number, KitMigration>();
  for (const m of migrations) {
    if (!Number.isInteger(m.fromVersion) || !Number.isInteger(m.toVersion) || m.toVersion <= m.fromVersion) {
      throw Object.assign(
        new Error(`Kit "${kitId}" declared invalid migration range ${m.fromVersion} -> ${m.toVersion}.`),
        { code: CODE_KIT_MIGRATION_MISSING, kitId }
      );
    }
    const existing = byFrom.get(m.fromVersion);
    if (!existing || m.toVersion > existing.toVersion) {
      byFrom.set(m.fromVersion, m);
    }
  }

  const chain: KitMigration[] = [];
  let cursor = fromVersion;
  while (cursor < targetVersion) {
    const step = byFrom.get(cursor);
    if (!step || step.toVersion > targetVersion) {
      throw Object.assign(
        new Error(
          `Kit "${kitId}" has no migration path from version ${cursor} to target dataSchemaVersion ${targetVersion}.`
        ),
        { code: CODE_KIT_MIGRATION_MISSING, kitId, fromVersion: cursor, targetVersion }
      );
    }
    chain.push(step);
    cursor = step.toVersion;
  }
  return chain;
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
  if (effectiveChain.length > 0) {
    const scope = createKitDataScope(manifest);
    const kitStore = createTenantStoreView(store, tenantId, scope, eventRunContextOf(ctx));
    for (const step of effectiveChain) {
      await step.migrate(kitStore, ctx);
    }
  }

  const record: StoredKitSchemaVersion = {
    kitId: manifest.id,
    version: targetVersion,
    migratedAt: ctx.nowIso(),
  };

  try {
    await store.commit({
      tenantId,
      fence: { scope: fenceScope, epoch },
      writes: [
        {
          kind: 'put',
          collection: KIT_SCHEMA_VERSIONS_COLLECTION,
          id: manifest.id,
          data: record as unknown as Record<string, unknown>,
          expectedVersion: reloadedDoc ? reloadedDoc.version : 0,
        },
      ],
    });
  } catch (err) {
    const code = (err as { code?: unknown }).code;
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
