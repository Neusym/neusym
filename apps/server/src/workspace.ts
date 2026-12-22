import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { PLATFORM_LEVEL_POLICY, PLATFORM_LEVEL_RULES } from '@neusym/contract-levels';
import {
  SUPPLY_CHAIN_PORT,
  supplyChainInstallCheck,
  type SupplyChainPort,
} from '@neusym/contract-supply-chain';
import { TASKS_PORT } from '@neusym/contract-tasks';
import { TOOLS_PORT, type ToolDefinition, type ToolsPort } from '@neusym/contract-tools';
import { WORKERS_PORT } from '@neusym/contract-workers';
import type { DeliveryIssue, Kernel } from '@neusym/kernel';
import {
  openWorkspaceSession,
  type ResolvedDomainSeeds,
  type SecretRefreshSettings,
  type VerifyPackageFn,
} from '@neusym/loader';
import {
  applyDomainSeeds,
  compareDomainSeeds,
  hasDomainSeeds,
  type AppliedDomainSeeds,
  type SeedComparison,
} from '@neusym/operator';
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
  /** Where notice lines go (the CLI notifier's only output): `neusym-server` passes its log. See `openWorkspaceSession`. */
  onNoticeLine?: (line: string) => void;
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
  /**
   * Told, for each seed tenant once its seeds are applied, when the store holds something other than
   * the seed files declare (`compareDomainSeeds`; seeds only ever add), or that comparing failed. The
   * start goes on either way. Without it nothing is compared.
   */
  seedDrift?: {
    onDrift(comparison: SeedComparison): void;
    onError(tenantId: string, err: unknown): void;
  };
}

export interface ServerWorkspace {
  readonly kernel: Kernel;
  readonly level: WorkspaceLevel;
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly identityDriver?: string;
  /**
   * Roles named by the `allowedRoles` of the kit providing workers@1 (worker-pool) and the
   * `allowedCreateRoles` of the kit providing tasks@1 (tasks): for queue depths and queue wakeups.
   */
  readonly queueRoles: readonly string[];
  /** Declarative domain bootstrap seeds resolved from packs and workspace.domain. */
  readonly seeds: ResolvedDomainSeeds;
  /** Applies declared domain bootstrap seeds idempotently to a tenant (e.g. during tenant onboarding). */
  applyDomainSeeds(tenantId: string): Promise<AppliedDomainSeeds>;
  close(): Promise<void>;
}

/**
 * Boots a workspace directory for `@neusym/server` purely by package names via `@neusym/loader`
 * (`openWorkspaceSession`, the one way every host opens a workspace), with automatic event delivery
 * enabled so approval decisions and webhooks settle promptly.
 */
export async function openServerWorkspace(
  workspaceDir: string,
  options: OpenServerWorkspaceOptions = {}
): Promise<ServerWorkspace> {
  const env = options.env ?? process.env;
  const clock = options.clock ?? serverSystemClock;
  const ids = options.ids ?? createServerIds();
  const vettingTenantId =
    options.supplyChainTenantId ?? env.NEUSYM_SUPPLY_CHAIN_TENANT_ID ?? env.NEUSYM_TENANT_ID ?? 'default';
  const seedTenants = options.seedTenants ?? [vettingTenantId];
  const registry = options.supplyChainRegistry ?? env.NEUSYM_SUPPLY_CHAIN_REGISTRY;

  // The session checks the digest lock and its signature, loads the kits, packs and drivers, boots the
  // kernel (closing the drivers if that fails), and loads the packs' connectors; `prepare` registers
  // their tools and seeds the seed tenants. A failure after boot closes the session as `close()` does.
  const session = await openWorkspaceSession<ToolDefinition>({
    workspaceDir,
    ...(options.fallbackRoot ? { fallbackDirs: [resolve(options.fallbackRoot)] } : {}),
    levelPolicy: PLATFORM_LEVEL_POLICY,
    levelRules: PLATFORM_LEVEL_RULES,
    clock,
    ids,
    env,
    ...(options.verifyPackage ? { verifyPackage: options.verifyPackage } : {}),
    ...(options.packageLockPath !== undefined ? { packageLockPath: options.packageLockPath } : {}),
    ...(options.trustedPublicKeys ? { trustedPublicKeys: options.trustedPublicKeys } : {}),
    extraPorts: ['identity'],
    ...(options.runtimeOverrides ? { runtimeOverrides: options.runtimeOverrides } : {}),
    ...(options.onNoticeLine ? { onNoticeLine: options.onNoticeLine } : {}),
    ...(options.secretRefresh ? { secretRefresh: options.secretRefresh } : {}),
    kernel: {
      migrationTenants: seedTenants,
      eventDelivery: 'auto',
      ...(options.onDeliveryIssue ? { onDeliveryIssue: options.onDeliveryIssue } : {}),
    },
    // supply-chain@1, when loaded, vets each pack connector before it is imported, as
    // actor `loader` of the vetting tenant.
    connectorVerifier: (kernel) => {
      const supplyChain = kernel.getPort<SupplyChainPort>(SUPPLY_CHAIN_PORT);
      return supplyChain
        ? supplyChainInstallCheck(
            supplyChain,
            () => kernel.createContext({ tenantId: vettingTenantId, actorId: 'loader' }),
            registry
          )
        : undefined;
    },
    ...(options.connectorRuntimeOverrides ? { connectorRuntimeOverrides: options.connectorRuntimeOverrides } : {}),
    ...(options.createConnectorRuntimes ? { createConnectorRuntimes: options.createConnectorRuntimes } : {}),
    prepare: async ({ kernel, connectorItems, seeds }) => {
      const tools = kernel.getPort<ToolsPort>(TOOLS_PORT);
      if (tools) {
        for (const tool of connectorItems) {
          tools.registerTool(tool);
        }
      }
      if (hasDomainSeeds(seeds)) {
        for (const tenantId of seedTenants) {
          const seedCtx = kernel.createContext({ tenantId, actorId: 'loader' });
          await applyDomainSeeds(kernel, seedCtx, seeds);
          if (options.seedDrift) {
            try {
              const comparison = await compareDomainSeeds(kernel, seedCtx, seeds);
              if (comparison.drift > 0) options.seedDrift.onDrift(comparison);
            } catch (err) {
              options.seedDrift.onError(tenantId, err);
            }
          }
        }
      }
    },
  });
  const { kernel, workspace: ws, profile } = session;

  const identityDriver = ws.bindingOverrides?.identity?.driver ?? profile.bindings.identity?.driver;
  const roleNames = (value: unknown): string[] =>
    Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string' && v !== '*') : [];
  const kitConfigs = session.kitConfigs as Readonly<Record<string, Readonly<Record<string, unknown>> | undefined>>;
  // The roles with task queues of their own come from the kits that provide workers@1 (the roles
  // its pool serves) and tasks@1 (the roles a task may be created for), whichever kits those are.
  const providerConfig = (port: string): Readonly<Record<string, unknown>> | undefined => {
    const provider = kernel.plan.portProviders.get(port);
    return provider?.startsWith('kit:') ? kitConfigs[provider.slice('kit:'.length)] : undefined;
  };
  const queueRoles = [
    ...new Set([
      ...roleNames(providerConfig(WORKERS_PORT)?.allowedRoles),
      ...roleNames(providerConfig(TASKS_PORT)?.allowedCreateRoles),
    ]),
  ];

  return {
    kernel,
    level: ws.level,
    clock,
    ids,
    queueRoles,
    seeds: session.seeds,
    applyDomainSeeds: async (tenantId: string) => {
      const seedCtx = kernel.createContext({ tenantId, actorId: 'loader' });
      return applyDomainSeeds(kernel, seedCtx, session.seeds);
    },
    ...(identityDriver !== undefined ? { identityDriver } : {}),
    // The session's close ends the secret refresher, then stops the kernel: its own parts (delivery,
    // kits) with the drivers still open, then the drivers, once each, in reverse dependency order.
    // Without the refresher stopped, every closed workspace (each generation a reload retires, too)
    // kept renewing its drivers' vault leases on its timers, against drivers already closed.
    close: session.close,
  };
}
