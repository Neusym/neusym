import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { PLATFORM_LEVEL_POLICY, PLATFORM_LEVEL_RULES } from '@neusym/contract-levels';
import {
  SUPPLY_CHAIN_PORT,
  supplyChainInstallCheck,
  type SupplyChainPort,
} from '@neusym/contract-supply-chain';
import { TOOLS_PORT, type ToolDefinition, type ToolsPort } from '@neusym/contract-tools';
import { bootKernel, type DeliveryIssue, type Kernel } from '@neusym/kernel';
import {
  collectWorkspaceDomainLockFiles,
  composePackageVerifiers,
  createDigestLockVerifier,
  loadDriversFromProfile,
  loadKitDefinition,
  loadProfileBySpec,
  loadWorkspaceConfig,
  loadWorkspacePackConnectors,
  loadWorkspacePackManifests,
  parseTrustedPublicKeys,
  readPackageDigestLock,
  resolveWorkspaceDomain,
  verifyPackageDigestLockSignature,
  verifyWorkspaceDomainLock,
  verifyWorkspacePackPackages,
  type ResolvedDomainSeeds,
  type SecretRefreshSettings,
  type VerifyPackageFn,
} from '@neusym/loader';
import { applyDomainSeeds, hasDomainSeeds, type AppliedDomainSeeds } from '@neusym/operator';
import {
  type Clock,
  type IdGenerator,
  type WorkspaceLevel,
} from '@neusym/sdk';

export const serverSystemClock: Clock = {
  nowMs: () => Date.now(),
  nowIso: () => new Date().toISOString(),
};

export function createServerIds(): IdGenerator {
  let counter = 0;
  const nonce = randomUUID().replace(/-/g, '').slice(0, 8);
  return {
    next(prefix = 'id') {
      counter++;
      return `${prefix}_${Date.now().toString(36)}${nonce}${counter.toString(36).padStart(3, '0')}`;
    },
  };
}

export interface OpenServerWorkspaceOptions {
  fallbackRoot?: string;
  runtimeOverrides?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  env?: Readonly<Record<string, string | undefined>>;
  clock?: Clock;
  ids?: IdGenerator;
  /** Optional pre-import supply-chain verifier for kits, drivers, contracts, and connectors. */
  verifyPackage?: VerifyPackageFn;
  /** Path to a `PackageDigestLock` JSON file (also read from `NEUSYM_PACKAGE_LOCK`). */
  packageLockPath?: string;
  /** Optional trusted Ed25519 public keys keyed by `keyId` (also read from `NEUSYM_TRUSTED_PUBKEYS`). */
  trustedPublicKeys?: Readonly<Record<string, string>>;
  /** Tenant context used when automatically verifying pack connectors via loaded `supply-chain@1`. */
  supplyChainTenantId?: string;
  /** Host-asserted package registry forwarded to `supply-chain@1.checkInstall` (also `NEUSYM_SUPPLY_CHAIN_REGISTRY`). */
  supplyChainRegistry?: string;
  /** Tenants to seed with declarative `domain.seeds` at boot (defaults to `[defaultTenant]` when seeds exist). */
  seedTenants?: readonly string[];
  /** Optional static per-connector runtime overrides keyed by connector manifest id. */
  connectorRuntimeOverrides?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  /** Optional builder producing per-connector runtime overrides from the booted kernel (e.g. injecting `artifacts@1`). */
  createConnectorRuntimes?: (kernel: Kernel) => Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  /** Told about every automatic event delivery that failed, threw, or hit the round limit (see the kernel's `onDeliveryIssue`). */
  onDeliveryIssue?: (issue: DeliveryIssue) => void;
  /** How the drivers' `vault:` secrets are kept alive after boot (`@neusym/loader`'s `secretRefresh`). */
  secretRefresh?: SecretRefreshSettings;
}

export interface ServerWorkspace {
  readonly kernel: Kernel;
  readonly level: WorkspaceLevel;
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly identityDriver?: string;
  /** Roles named by the workspace's worker-pool `allowedRoles` and tasks `allowedCreateRoles` (for queue depths). */
  readonly queueRoles: readonly string[];
  /** Declarative domain bootstrap seeds resolved from packs and workspace.domain. */
  readonly seeds: ResolvedDomainSeeds;
  /** Applies declared domain bootstrap seeds idempotently to a tenant (e.g. during tenant onboarding). */
  applyDomainSeeds(tenantId: string): Promise<AppliedDomainSeeds>;
  close(): Promise<void>;
}

/**
 * Boots a workspace directory for `@neusym/server` purely by package names via `@neusym/loader`,
 * with automatic event delivery enabled so approval decisions and webhooks settle promptly.
 */
export async function openServerWorkspace(
  workspaceDir: string,
  options: OpenServerWorkspaceOptions = {}
): Promise<ServerWorkspace> {
  const wsDir = resolve(workspaceDir);
  const fallbackDirs = options.fallbackRoot ? [resolve(options.fallbackRoot)] : [];
  const env = options.env ?? process.env;
  const lockPath = (options.packageLockPath ?? env.NEUSYM_PACKAGE_LOCK)?.trim() || undefined;
  const parsedLock = lockPath ? readPackageDigestLock(resolve(lockPath)) : undefined;
  const trustedKeys = options.trustedPublicKeys ?? parseTrustedPublicKeys(env.NEUSYM_TRUSTED_PUBKEYS);
  verifyPackageDigestLockSignature(parsedLock, trustedKeys);
  const lockVerifier = parsedLock ? createDigestLockVerifier(parsedLock) : undefined;
  const packageVerifier = composePackageVerifiers(options.verifyPackage, lockVerifier);
  const verifiedContracts = new Set<string>();

  const ws = loadWorkspaceConfig(wsDir);
  const profile = loadProfileBySpec(ws.profile, wsDir, fallbackDirs);
  const kits = await Promise.all(
    ws.kits.map((spec) =>
      loadKitDefinition(spec, wsDir, fallbackDirs, {
        ...(packageVerifier ? { verifyPackage: packageVerifier, verifiedContracts } : {}),
        ...(ws.isolation ? { isolation: ws.isolation } : {}),
      })
    )
  );
  const packManifests = loadWorkspacePackManifests(wsDir, ws.packs, fallbackDirs);
  await verifyWorkspacePackPackages(packManifests, packageVerifier);
  const resolvedDomain = resolveWorkspaceDomain({
    workspaceDir: wsDir,
    workspace: ws,
    packs: packManifests,
    loadedKitIds: new Set(kits.map((k) => k.manifest.id)),
  });
  if (parsedLock) {
    verifyWorkspaceDomainLock(
      parsedLock,
      wsDir,
      collectWorkspaceDomainLockFiles(wsDir, ws, packManifests, resolvedDomain.files)
    );
  }
  const mergedKitConfigs = resolvedDomain.kitConfigs;
  const clock = options.clock ?? serverSystemClock;
  const ids = options.ids ?? createServerIds();

  const loaded = await loadDriversFromProfile({
    profile,
    level: ws.level,
    levelPolicy: PLATFORM_LEVEL_POLICY,
    kits: kits.map((k) => k.manifest),
    fromDir: wsDir,
    fallbackDirs,
    extraPorts: ['identity'],
    ...(ws.bindingOverrides ? { bindingOverrides: ws.bindingOverrides } : {}),
    ...(ws.observe ? { observe: ws.observe } : {}),
    ...(packageVerifier ? { verifyPackage: packageVerifier, verifiedContracts } : {}),
    clock,
    ids,
    bootstrapSecrets: env,
    runtimeOverrides: {
      ...options.runtimeOverrides,
      vault: { env, ...options.runtimeOverrides?.vault },
    },
    ...(options.secretRefresh ? { secretRefresh: options.secretRefresh } : {}),
  });
  // The drivers have two owners: `loaded.stop()` ends the secret refresher, then closes them; and
  // `kernel.stop()` closes the drivers in its options. The kernel gets a map of its own, emptied at
  // `close`, so the drivers are closed once (a second close is not safe for every driver).
  const kernelDrivers = new Map(loaded.drivers);

  const vettingTenantId =
    options.supplyChainTenantId ?? env.NEUSYM_SUPPLY_CHAIN_TENANT_ID ?? env.NEUSYM_TENANT_ID ?? 'default';

  let kernel: Kernel;
  try {
    kernel = await bootKernel({
      level: ws.level,
      profile,
      kits,
      drivers: kernelDrivers,
      driverOrder: loaded.orderedPorts,
      clock,
      ids,
      levelRules: PLATFORM_LEVEL_RULES,
      ...(ws.grants ? { grants: ws.grants } : {}),
      ...(Object.keys(mergedKitConfigs).length > 0 ? { kitConfigs: mergedKitConfigs } : {}),
      ...(ws.observe ? { observe: ws.observe } : {}),
      ...(ws.resilience ? { resilience: ws.resilience } : {}),
      migrationTenants: options.seedTenants ?? [vettingTenantId],
      eventDelivery: 'auto',
      ...(options.onDeliveryIssue ? { onDeliveryIssue: options.onDeliveryIssue } : {}),
    });
  } catch (err) {
    await loaded.stop().catch(() => undefined);
    throw err;
  }

  /**
   * Stops the kernel's own parts (delivery, kits) with the drivers still open, then the secret
   * refresher, then the drivers, once each, in reverse dependency order (`loaded.stop()`).
   */
  const close = async (): Promise<void> => {
    kernelDrivers.clear();
    const errors: unknown[] = [];
    await kernel.stop().catch((err: unknown) => errors.push(err));
    await loaded.stop().catch((err: unknown) => errors.push(err));
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, `Closing the workspace: ${errors.length} steps failed.`);
  };

  try {
    const tools = kernel.getPort<ToolsPort>(TOOLS_PORT);
    const supplyChain = kernel.getPort<SupplyChainPort>(SUPPLY_CHAIN_PORT);
    const registry = options.supplyChainRegistry ?? env.NEUSYM_SUPPLY_CHAIN_REGISTRY;
    const supplyChainVerifier: VerifyPackageFn | undefined = supplyChain
      ? supplyChainInstallCheck(
          supplyChain,
          () => kernel.createContext({ tenantId: vettingTenantId, actorId: 'loader' }),
          registry
        )
      : undefined;
    const connectorVerifier = composePackageVerifiers(options.verifyPackage, lockVerifier, supplyChainVerifier);
    const dynamicOverrides = options.createConnectorRuntimes?.(kernel);
    const mergedConnectorOverrides: Record<string, Readonly<Record<string, unknown>>> = {};
    for (const [id, vals] of Object.entries(options.connectorRuntimeOverrides ?? {})) {
      mergedConnectorOverrides[id] = { ...vals };
    }
    for (const [id, vals] of Object.entries(dynamicOverrides ?? {})) {
      mergedConnectorOverrides[id] = { ...(mergedConnectorOverrides[id] ?? {}), ...vals };
    }
    const packTools = await loadWorkspacePackConnectors<ToolDefinition>({
      workspaceDir: wsDir,
      level: kernel.plan.level,
      portProviders: kernel.plan.portProviders,
      packs: ws.packs,
      connectorConfigs: ws.connectorConfigs,
      fallbackDirs,
      ...(Object.keys(mergedConnectorOverrides).length > 0
        ? { connectorRuntimeOverrides: mergedConnectorOverrides }
        : {}),
      ...(connectorVerifier ? { verifyPackage: connectorVerifier } : {}),
    });
    if (tools) {
      for (const tool of packTools) {
        tools.registerTool(tool);
      }
    }
    if (hasDomainSeeds(resolvedDomain.seeds)) {
      const targetTenants = options.seedTenants ?? [vettingTenantId];
      for (const tenantId of targetTenants) {
        const seedCtx = kernel.createContext({ tenantId, actorId: 'loader' });
        await applyDomainSeeds(kernel, seedCtx, resolvedDomain.seeds);
      }
    }
  } catch (err) {
    await close().catch(() => undefined);
    throw err;
  }

  const identityDriver = ws.bindingOverrides?.identity?.driver ?? profile.bindings.identity?.driver;
  const roleNames = (value: unknown): string[] =>
    Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string' && v !== '*') : [];
  const kitConfigs = mergedKitConfigs as Readonly<Record<string, Readonly<Record<string, unknown>> | undefined>>;
  const queueRoles = [
    ...new Set([...roleNames(kitConfigs['worker-pool']?.allowedRoles), ...roleNames(kitConfigs.tasks?.allowedCreateRoles)]),
  ];

  return {
    kernel,
    level: ws.level,
    clock,
    ids,
    queueRoles,
    seeds: resolvedDomain.seeds,
    applyDomainSeeds: async (tenantId: string) => {
      const seedCtx = kernel.createContext({ tenantId, actorId: 'loader' });
      return applyDomainSeeds(kernel, seedCtx, resolvedDomain.seeds);
    },
    ...(identityDriver !== undefined ? { identityDriver } : {}),
    // Without the refresher stopped, every closed workspace (each generation a reload retires, too)
    // kept renewing its drivers' vault leases on its timers, against drivers already closed.
    close,
  };
}
