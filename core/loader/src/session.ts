import { resolve } from 'node:path';
import { bootKernel, type Kernel, type KernelBootOptions } from '@neusym/kernel';
import type {
  Clock,
  CompositionRule,
  IdGenerator,
  LevelPolicy,
  ProfileManifest,
  WorkspaceConfig,
} from '@neusym/sdk';
import { resolveWorkspaceDomain, type ResolvedDomainSeeds } from './domain-packs.js';
import { loadDriversFromProfile, type LoadedDrivers, type SecretRefreshSettings } from './drivers.js';
import { loadKitDefinition } from './kits.js';
import {
  collectWorkspaceDomainLockFiles,
  createDigestLockVerifier,
  readPackageDigestLock,
  verifyWorkspaceDomainLock,
  type PackageDigestLock,
} from './lockfile.js';
import {
  loadWorkspacePackConnectors,
  loadWorkspacePackManifests,
  verifyWorkspacePackPackages,
  type LoadedWorkspacePackManifest,
} from './packs.js';
import { loadProfileBySpec, loadWorkspaceConfig } from './resolve.js';
import { parseTrustedPublicKeys, verifyPackageDigestLockSignature } from './signing.js';
import { composePackageVerifiers, type VerifyPackageFn } from './verify.js';

// One way for a host to open a workspace: what apps/server's openServerWorkspace and apps/cli's
// openWorkspace each did, in one place, so the two cannot drift apart again (the CLI did not hand the
// driver loader its packs, nor stop the secret refresher before the kernel).

/** The kernel options a host chooses; everything else comes from the workspace. */
export type WorkspaceSessionKernelOptions = Pick<
  KernelBootOptions,
  | 'spanSink'
  | 'spanFlushTimeoutMs'
  | 'spanMaxInFlight'
  | 'eventDelivery'
  | 'maxEventDepth'
  | 'onDeliveryIssue'
  | 'deliveryRetry'
  | 'migrationTenants'
  | 'extraRules'
>;

type RuntimeOverrides = Readonly<Record<string, Readonly<Record<string, unknown>>>>;

export interface OpenWorkspaceSessionOptions<TConnectorItem = unknown> {
  /** The workspace folder (its `workspace.json`, `.yaml` or `.yml`). */
  readonly workspaceDir: string;
  /** More folders to resolve packages from (the repository root when run from a checkout). */
  readonly fallbackDirs?: readonly string[];
  /**
   * The platform's level policy and composition rules (`PLATFORM_LEVEL_POLICY` and
   * `PLATFORM_LEVEL_RULES` from @neusym/contract-levels): the loader imports no contract package.
   */
  readonly levelPolicy: LevelPolicy;
  readonly levelRules: readonly CompositionRule[];
  readonly clock: Clock;
  readonly ids: IdGenerator;
  /**
   * Where `env:*` secrets and the env vault read, and where `NEUSYM_PACKAGE_LOCK` and
   * `NEUSYM_TRUSTED_PUBKEYS` are read when the options below leave them out (default `process.env`).
   */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** The host's own pre-import verifier, composed with the lock's (and, for connectors, `connectorVerifier`). */
  readonly verifyPackage?: VerifyPackageFn;
  /** The `PackageDigestLock` file every package and local domain file is checked against (default `env.NEUSYM_PACKAGE_LOCK`). */
  readonly packageLockPath?: string;
  /** Trusted Ed25519 public keys by key id (default `env.NEUSYM_TRUSTED_PUBKEYS`); once any is given, the lock must be signed by one. */
  readonly trustedPublicKeys?: Readonly<Record<string, string>>;
  /** More driver ports to load when the profile binds them (the server's `identity`). */
  readonly extraPorts?: readonly string[];
  /** Per-port injections for the drivers; `vault` always gets `env` too. */
  readonly runtimeOverrides?: RuntimeOverrides;
  /**
   * Where notice lines go: the `notifier` binding's `writeLine` (a `writeLine` in
   * `runtimeOverrides.notifier` wins). The CLI notifier (`@neusym/driver-notifier-cli`) keeps its
   * inbox in this process and writes a line per notice only through it, so without one a notice (an
   * alert, an approval asked for, a review waiting for arbitration) reaches no one. `neusym-server`
   * passes its log and the `neusym` command line its stderr.
   */
  readonly onNoticeLine?: (line: string) => void;
  /** How the drivers' `vault:` secrets are kept alive after boot. */
  readonly secretRefresh?: SecretRefreshSettings;
  /**
   * The kernel options the host chooses, or a function building them from the loaded drivers (a span
   * sink that also forwards to the bound telemetry driver).
   */
  readonly kernel?: WorkspaceSessionKernelOptions | ((drivers: LoadedDrivers) => WorkspaceSessionKernelOptions);
  /**
   * Builds, from the booted kernel, one more verifier for the packs' connectors: the host's wiring of
   * supply-chain@1 (`(kernel) => supplyChainInstallCheck(port, contextFor, registry)` from
   * @neusym/contract-supply-chain when the workspace loads the port), composed after the host's and the
   * lock's. The loader imports no contract package, so the host names the port and its context.
   */
  readonly connectorVerifier?: (kernel: Kernel) => VerifyPackageFn | undefined;
  /**
   * Runtime values for the connectors, by connector id: fixed ones, and ones built from the booted kernel
   * (merged over the fixed ones per connector).
   */
  readonly connectorRuntimeOverrides?: RuntimeOverrides;
  readonly createConnectorRuntimes?: (kernel: Kernel) => RuntimeOverrides | undefined;
  /**
   * Runs once the kernel is booted and the connectors are created, before the session is handed back:
   * registering the connectors' tools, applying domain seeds (@neusym/operator), registering producer
   * tokens. A throw closes the session and is rethrown.
   */
  readonly prepare?: (session: WorkspaceSession<TConnectorItem>) => Promise<void> | void;
}

export interface WorkspaceSession<TConnectorItem = unknown> {
  readonly workspaceDir: string;
  readonly workspace: WorkspaceConfig;
  readonly profile: ProfileManifest;
  readonly kernel: Kernel;
  /** The loaded drivers. The kernel owns them: close the session, never `drivers.stop()`. */
  readonly drivers: LoadedDrivers;
  readonly packs: readonly LoadedWorkspacePackManifest[];
  /** Each kit's config, with the domain sections of the packs and the workspace merged in, by kit id. */
  readonly kitConfigs: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  /** The domain seeds the packs and the workspace declare, for the host to apply (@neusym/operator). */
  readonly seeds: ResolvedDomainSeeds;
  /** What the packs' and the workspace's domain files say that has no effect (`ResolvedWorkspaceDomain.warnings`). */
  readonly seedWarnings: readonly string[];
  /** What the packs' connectors created (tool definitions, for tool connectors), in pack order. */
  readonly connectorItems: readonly TConnectorItem[];
  /** The digest lock the session was checked against, when there is one. */
  readonly lock?: PackageDigestLock;
  /**
   * Stops the drivers' secret refresher (waiting for a refresh in progress), then the kernel: its kits,
   * then each driver once, in reverse dependency order. Runs once; a second call waits for the first.
   */
  close(): Promise<void>;
}

/**
 * Opens a workspace the way a host does, every step in one place:
 * 1. the digest lock (`packageLockPath` or `NEUSYM_PACKAGE_LOCK`) and its Ed25519 signature, when keys
 *    are trusted;
 * 2. the kits, by package name, each verified before its code is imported (with the contract and lib
 *    packages it depends on), in process or isolated as `workspace.isolation` says;
 * 3. the packs (npm-packaged ones verified) and their domain sections, routed to the kits that take
 *    them, and the local domain files checked against the lock;
 * 4. the drivers the level, the kits, the packs and their connectors ask for (`packs` passed on);
 * 5. the kernel, booted with them; a failed boot closes the drivers it was handed;
 * 6. the packs' connectors, vetted by the host's verifier, the lock and `connectorVerifier` (supply-chain@1);
 * 7. `prepare`.
 * A failure after boot closes the session as `close()` does; nothing is left running either way.
 */
export async function openWorkspaceSession<TConnectorItem = unknown>(
  options: OpenWorkspaceSessionOptions<TConnectorItem>
): Promise<WorkspaceSession<TConnectorItem>> {
  const wsDir = resolve(options.workspaceDir);
  const fallbackDirs = options.fallbackDirs ?? [];
  const env = options.env ?? process.env;

  const lockPath = (options.packageLockPath ?? env.NEUSYM_PACKAGE_LOCK)?.trim() || undefined;
  const lock = lockPath ? readPackageDigestLock(resolve(lockPath)) : undefined;
  verifyPackageDigestLockSignature(lock, options.trustedPublicKeys ?? parseTrustedPublicKeys(env.NEUSYM_TRUSTED_PUBKEYS));
  const lockVerifier = lock ? createDigestLockVerifier(lock) : undefined;
  const packageVerifier = composePackageVerifiers(options.verifyPackage, lockVerifier);
  const verifiedContracts = new Set<string>();

  const workspace = loadWorkspaceConfig(wsDir);
  const profile = loadProfileBySpec(workspace.profile, wsDir, fallbackDirs);
  const kits = await Promise.all(
    workspace.kits.map((spec) =>
      loadKitDefinition(spec, wsDir, fallbackDirs, {
        ...(packageVerifier ? { verifyPackage: packageVerifier, verifiedContracts } : {}),
        ...(workspace.isolation ? { isolation: workspace.isolation } : {}),
      })
    )
  );
  const kitManifests = kits.map((kit) => kit.manifest);
  const packs = loadWorkspacePackManifests(wsDir, workspace.packs, fallbackDirs);
  await verifyWorkspacePackPackages(packs, packageVerifier);
  const domain = resolveWorkspaceDomain({ workspaceDir: wsDir, workspace, packs, kits: kitManifests });
  if (lock) {
    verifyWorkspaceDomainLock(lock, wsDir, collectWorkspaceDomainLockFiles(wsDir, workspace, packs, domain.files));
  }

  const drivers = await loadDriversFromProfile({
    profile,
    level: workspace.level,
    levelPolicy: options.levelPolicy,
    kits: kitManifests,
    fromDir: wsDir,
    fallbackDirs,
    packs,
    ...(options.extraPorts ? { extraPorts: options.extraPorts } : {}),
    ...(workspace.bindingOverrides ? { bindingOverrides: workspace.bindingOverrides } : {}),
    ...(workspace.observe ? { observe: workspace.observe } : {}),
    ...(packageVerifier ? { verifyPackage: packageVerifier, verifiedContracts } : {}),
    clock: options.clock,
    ids: options.ids,
    bootstrapSecrets: env,
    runtimeOverrides: {
      ...options.runtimeOverrides,
      vault: { env, ...options.runtimeOverrides?.vault },
      ...(options.onNoticeLine !== undefined
        ? { notifier: { writeLine: options.onNoticeLine, ...options.runtimeOverrides?.notifier } }
        : {}),
    },
    ...(options.secretRefresh ? { secretRefresh: options.secretRefresh } : {}),
  });

  let kernel: Kernel;
  try {
    const chosen = typeof options.kernel === 'function' ? options.kernel(drivers) : (options.kernel ?? {});
    kernel = await bootKernel({
      ...chosen,
      level: workspace.level,
      profile,
      kits,
      drivers: drivers.drivers,
      driverOrder: drivers.orderedPorts,
      clock: options.clock,
      ids: options.ids,
      levelRules: options.levelRules,
      ...(workspace.grants ? { grants: workspace.grants } : {}),
      ...(Object.keys(domain.kitConfigs).length > 0 ? { kitConfigs: domain.kitConfigs } : {}),
      ...(workspace.observe ? { observe: workspace.observe } : {}),
      ...(workspace.resilience ? { resilience: workspace.resilience } : {}),
    });
  } catch (err) {
    // No kernel owns the drivers: they are closed here (the refresher first), each once.
    await drivers.stop().catch(() => undefined);
    throw err;
  }

  // The kernel owns the drivers from boot on; `drivers.stop()` would close them a second time.
  let closing: Promise<void> | undefined;
  const close = (): Promise<void> =>
    (closing ??= (async () => {
      try {
        await drivers.stopSecretRefresh();
      } finally {
        await kernel.stop();
      }
    })());

  try {
    const connectorVerifier = composePackageVerifiers(options.verifyPackage, lockVerifier, options.connectorVerifier?.(kernel));
    const connectorRuntimes: Record<string, Readonly<Record<string, unknown>>> = {};
    for (const [id, values] of Object.entries(options.connectorRuntimeOverrides ?? {})) connectorRuntimes[id] = { ...values };
    for (const [id, values] of Object.entries(options.createConnectorRuntimes?.(kernel) ?? {})) {
      connectorRuntimes[id] = { ...connectorRuntimes[id], ...values };
    }
    const connectorItems = await loadWorkspacePackConnectors<TConnectorItem>({
      workspaceDir: wsDir,
      level: kernel.plan.level,
      portProviders: kernel.plan.portProviders,
      packs: workspace.packs,
      connectorConfigs: workspace.connectorConfigs,
      fallbackDirs,
      ...(Object.keys(connectorRuntimes).length > 0 ? { connectorRuntimeOverrides: connectorRuntimes } : {}),
      ...(connectorVerifier ? { verifyPackage: connectorVerifier } : {}),
      // Each connector gets read-only, context-checked views of the kit ports it declares, made in
      // its own name, instead of the host's raw ports (which would take any context it built).
      connectorPortViews: (connectorId, ports) =>
        Object.fromEntries(
          ports.flatMap((port) => {
            const view = kernel.readOnlyPortView(port, `connector:${connectorId}`);
            return view === undefined ? [] : [[port, view]];
          })
        ),
    });
    const session: WorkspaceSession<TConnectorItem> = {
      workspaceDir: wsDir,
      workspace,
      profile,
      kernel,
      drivers,
      packs,
      kitConfigs: domain.kitConfigs,
      seeds: domain.seeds,
      seedWarnings: domain.warnings,
      connectorItems,
      ...(lock ? { lock } : {}),
      close,
    };
    await options.prepare?.(session);
    return session;
  } catch (err) {
    await close().catch(() => undefined);
    throw err;
  }
}
