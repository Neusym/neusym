import { dirname, isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { orderDriversByDependencies, type BoundDriverEntry } from '@neusym/kernel';
import {
  compareWorkspaceLevel,
  validateConfig,
  validateConfigSchemaDefaults,
  type AuthorityLevel,
  type Clock,
  type DriverCreateEnv,
  type DriverDefinition,
  type DriverInstance,
  type DriverManifest,
  type IdGenerator,
  type KitManifest,
  type LevelPolicy,
  type ObserveSettings,
  type ProfileBinding,
  type ProfileManifest,
  type WorkspaceLevel,
} from '@neusym/sdk';
import { assertCarriedContractsMatch, verifyContractDependencies } from './contracts.js';
import { verifyLibDependencies } from './libs.js';
import { workspacePackPorts, type LoadedWorkspacePackManifest } from './packs.js';
import {
  assertSpecVersion,
  isPlainObject,
  loadDriverManifestByPackage,
  parsePackageSpec,
  readJsonFile,
  resolvePackageEntry,
  resolvePackagePath,
} from './resolve.js';
import {
  startSecretRefresh,
  type DriverSecretSet,
  type LeasedDriverSecret,
  type RefreshingVault,
} from './secret-refresh.js';
import {
  assertManifestParity,
  computePackageDigest,
  runPackageVerification,
  type LoadPackageOptions,
  type VerifyPackageFn,
} from './verify.js';

// Drivers: loading a driver package, choosing the drivers a workspace needs from its profile, and
// building them in dependency order with their config checked and their vault secrets kept alive.

export async function loadDriverDefinition(
  spec: string,
  fromDir: string,
  fallbackDirs: readonly string[] = [],
  options: LoadPackageOptions = {}
): Promise<DriverDefinition> {
  // Always read the JSON manifest and verify before importing so untrusted or mismatched code never executes.
  const manifestPath = resolvePackagePath(spec, 'driver.json', fromDir, fallbackDirs);
  const manifest = readJsonFile<DriverManifest>(manifestPath);
  assertSpecVersion(spec, manifest.version, 'Driver');
  const entry = resolvePackageEntry(spec, fromDir, fallbackDirs, 'Driver');
  const pkgDir = dirname(manifestPath);
  if (options.verifyPackage) {
    const verified = options.verifiedContracts ?? new Set<string>();
    await verifyContractDependencies(pkgDir, options.verifyPackage, verified);
    await verifyLibDependencies(pkgDir, options.verifyPackage, verified);
    await runPackageVerification(options.verifyPackage, {
      kind: 'driver',
      packageName: parsePackageSpec(spec).name,
      version: manifest.version,
      digest: computePackageDigest(pkgDir, entry),
      entryPath: entry,
    });
  }
  const mod = (await import(pathToFileURL(entry).href)) as { default?: unknown };
  const def = mod.default as Partial<DriverDefinition> | undefined;
  if (!def || typeof def !== 'object' || !def.manifest || typeof def.create !== 'function') {
    throw new Error(`Driver package "${spec}" must default-export a DriverDefinition ({ manifest, create }).`);
  }
  assertSpecVersion(spec, def.manifest.version, 'Driver');
  assertManifestParity('Driver', spec, manifest, def.manifest);
  await assertCarriedContractsMatch('Driver', spec, pkgDir, def.contract ? { ports: [def.contract] } : undefined, options);
  return def as DriverDefinition;
}

/**
 * Combines a profile's base binding with a workspace `bindingOverrides` entry. When the override
 * switches to a different driver package, the base driver's `config` and `secrets` are discarded
 * rather than leaked into the new driver.
 */
export function mergeProfileBinding(
  base: ProfileBinding | undefined,
  override: Partial<ProfileBinding> | undefined
): { driver?: string; config: Record<string, unknown>; secrets: Record<string, string> } {
  const switchedDriver = override?.driver !== undefined && override.driver !== base?.driver;
  return {
    driver: override?.driver ?? base?.driver,
    config: switchedDriver ? { ...(override?.config ?? {}) } : { ...(base?.config ?? {}), ...(override?.config ?? {}) },
    secrets: switchedDriver
      ? { ...(override?.secrets ?? {}) }
      : { ...(base?.secrets ?? {}), ...(override?.secrets ?? {}) },
  };
}

/**
 * The configSchema annotations that mark a filesystem path a driver's config holds: a string at a
 * property marked `"x-resolvePath": true`, or each string of an array marked
 * `"x-resolvePathArray": true`. Config validation ignores them; the loader resolves those paths
 * against the workspace directory, so a relative path means the same from the CLI and the server,
 * whatever folder they run in.
 */
const RESOLVE_PATH = 'x-resolvePath';
const RESOLVE_PATH_ARRAY = 'x-resolvePathArray';

type SchemaNode = Readonly<Record<string, unknown>>;

/** A relative path resolved against `baseDir`; an absolute or empty one, or SQLite's `:memory:`, as it is. */
function resolveConfigPath(value: unknown, baseDir: string): unknown {
  return typeof value === 'string' && value.length > 0 && value !== ':memory:' && !isAbsolute(value)
    ? resolve(baseDir, value)
    : value;
}

/**
 * `value` with the paths its schema marks resolved, at any depth (`properties`,
 * `additionalProperties`, `items`). Copies only what changes: an unchanged value is returned as it
 * is, and the caller's config is never written to.
 */
function resolveSchemaPaths(schema: SchemaNode | undefined, value: unknown, baseDir: string): unknown {
  if (schema === undefined) return value;
  if (schema[RESOLVE_PATH] === true) return resolveConfigPath(value, baseDir);
  if (Array.isArray(value)) {
    const items = isPlainObject(schema.items) ? schema.items : undefined;
    const marked = schema[RESOLVE_PATH_ARRAY] === true;
    if (!marked && items === undefined) return value;
    let changed = false;
    const next = value.map((entry) => {
      const out = marked ? resolveConfigPath(entry, baseDir) : resolveSchemaPaths(items, entry, baseDir);
      if (out !== entry) changed = true;
      return out;
    });
    return changed ? next : value;
  }
  if (isPlainObject(value)) {
    const properties = isPlainObject(schema.properties) ? schema.properties : {};
    const additional = isPlainObject(schema.additionalProperties) ? schema.additionalProperties : undefined;
    let next: Record<string, unknown> | undefined;
    for (const [key, entry] of Object.entries(value)) {
      const child = Object.hasOwn(properties, key) && isPlainObject(properties[key]) ? properties[key] : additional;
      const out = resolveSchemaPaths(child, entry, baseDir);
      if (out !== entry) (next ??= { ...value })[key] = out;
    }
    return next ?? value;
  }
  return value;
}

/** A driver's validated config with the paths its `configSchema` marks resolved against `baseDir`. */
export function resolveDriverConfigPaths(
  config: Record<string, unknown>,
  configSchema: DriverManifest['configSchema'],
  baseDir: string | undefined
): Record<string, unknown> {
  if (!baseDir) return config;
  return resolveSchemaPaths(configSchema as unknown as SchemaNode, config, baseDir) as Record<string, unknown>;
}

/**
 * Selects only the driver ports needed by a workspace (demand-driven):
 * - Always `store` and `bus` (kernel slots)
 * - Driver ports referenced by any loaded kit's `requires`, or `optional` (if bound in profile)
 * - Driver ports the workspace's packs and their connectors ask for (`packPorts`, see `workspacePackPorts`)
 * - Driver ports required by the workspace's authority level (from the level policy)
 * - `telemetry` when explicitly requested via `bindingOverrides.telemetry` or `observe.spans` (other than `'off'`)
 * - Transitive driver dependencies (`manifest.requires`)
 * - `vault` whenever any selected non-vault binding references a `vault:*` or `vault?:*` secret
 *
 * A request that names a major (`model@2`) is met only by a bound driver of that port and major: a
 * profile binding `model` to a `model@1` driver loads it for a kit asking for `model@1`, not for one
 * asking for `model@2` (whose missing provider the kernel then reports). `store`, `bus`, telemetry
 * asked for by `observe`, `vault` pulled in by a secret and an unversioned extra port take any major.
 */
/** In `selectNeededDriverPorts`: a request for a port that names no major. */
const ANY_MAJOR = '*';

export function selectNeededDriverPorts(options: {
  profile: ProfileManifest;
  level: WorkspaceLevel;
  /** The level policy whose ports the workspace's level requires (for example `PLATFORM_LEVEL_POLICY`). */
  levelPolicy: LevelPolicy;
  kits: readonly KitManifest[];
  getDriverManifest: (port: string, driverSpec: string) => DriverManifest | undefined;
  bindingOverrides?: Readonly<Record<string, Partial<ProfileBinding>>>;
  observe?: ObserveSettings;
  /** Additional host-requested driver ports to load when bound in the profile (e.g. `['identity']`). */
  extraPorts?: readonly string[];
  /** The ports the workspace's packs and their connectors ask for (`workspacePackPorts`). */
  packPorts?: readonly string[];
}): ReadonlyMap<string, DriverManifest> {
  const { profile, level, levelPolicy, kits, getDriverManifest, bindingOverrides, observe, extraPorts, packPorts } = options;
  const boundPorts = new Set([
    ...Object.keys(profile.bindings),
    ...Object.keys(bindingOverrides ?? {}),
  ]);

  const queue: string[] = [];
  /** The versioned ports asked for under each port name; `ANY_MAJOR` for a request that names no major. */
  const wanted = new Map<string, Set<string>>();
  const enqueueIfBound = (portSpec: string, required: boolean): void => {
    const portName = portSpec.split('@')[0]!;
    if (boundPorts.has(portName)) {
      let asked = wanted.get(portName);
      if (!asked) wanted.set(portName, (asked = new Set()));
      asked.add(portSpec === portName ? ANY_MAJOR : portSpec);
      queue.push(portName);
    } else if (required) {
      // Leave unbound so planner produces a clear diagnostic
    }
  };

  enqueueIfBound('store', true);
  enqueueIfBound('bus', true);

  // Drivers are loaded on demand: telemetry comes in when a kit needs it, or when the workspace asks
  // for spans explicitly. Without either, spans stay in memory for the invocation (the kernel's
  // default 'stages' detail) and are not persisted across invocations.
  if (bindingOverrides?.telemetry !== undefined || (observe?.spans !== undefined && observe.spans !== 'off')) {
    enqueueIfBound('telemetry', false);
  }

  for (const l of ['review', 'draft', 'execute', 'commit'] as readonly AuthorityLevel[]) {
    if (compareWorkspaceLevel(level, l) < 0) continue;
    for (const portSpec of levelPolicy[l].ports) {
      enqueueIfBound(portSpec, false);
    }
  }

  for (const kit of kits) {
    for (const portSpec of [...kit.requires, ...kit.optional, ...Object.keys(kit.needs.capabilities ?? {})]) {
      enqueueIfBound(portSpec, false);
    }
  }

  for (const portSpec of [...(packPorts ?? []), ...(extraPorts ?? [])]) {
    enqueueIfBound(portSpec, false);
  }

  const selected = new Map<string, DriverManifest>();
  while (queue.length > 0) {
    const port = queue.shift()!;
    if (selected.has(port)) continue;
    const merged = mergeProfileBinding(profile.bindings[port], bindingOverrides?.[port]);
    const driver = merged.driver;
    if (!driver) continue;

    const manifest = getDriverManifest(port, driver);
    if (!manifest) continue;
    // The bound driver serves another major than every request so far: not loaded unless a later
    // request (a driver's dependency) asks for its major.
    const asked = wanted.get(port)!;
    if (!asked.has(ANY_MAJOR) && !asked.has(manifest.port)) continue;
    selected.set(port, manifest);

    // Transitive driver dependencies
    for (const reqPortSpec of manifest.requires) {
      const reqPort = reqPortSpec.split('@')[0]!;
      if (!selected.has(reqPort) && boundPorts.has(reqPort)) {
        enqueueIfBound(reqPortSpec, false);
      }
    }

    // Secret references like `vault:KEY` or `vault?:KEY` pull in `vault`
    if (port !== 'vault' && Object.values(merged.secrets).some((v) => v.startsWith('vault:') || v.startsWith('vault?:'))) {
      if (!selected.has('vault') && boundPorts.has('vault')) {
        enqueueIfBound('vault', false);
      }
    }
  }

  return selected;
}

/** How long a driver's `vault:` secret lease is asked to last, at boot and at each refresh. */
const DEFAULT_SECRET_TTL_SECONDS = 300;

export interface InstantiateDriversOptions {
  profile: ProfileManifest;
  /** Driver definitions keyed by short port name (e.g. `store`, `bus`, `vault`, `model`). */
  definitions: ReadonlyMap<string, DriverDefinition>;
  bindingOverrides?: Readonly<Record<string, Partial<ProfileBinding>>>;
  /** Workspace root the relative filesystem paths a driver's configSchema marks (`x-resolvePath`) resolve against. */
  baseDir?: string;
  clock: Clock;
  ids: IdGenerator;
  /** Bootstrap secret source for `vault` itself and `env:*` secret refs (defaults to `process.env`). */
  bootstrapSecrets?: Readonly<Record<string, string | undefined>>;
  /** Per-port non-serializable runtime/test injections (e.g. `{ model: { turns: [...] } }`). */
  runtimeOverrides?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  /** Keeping drivers' `vault:` secrets alive after boot (see `startSecretRefresh`). */
  secretRefresh?: SecretRefreshSettings;
}

export interface SecretRefreshSettings {
  /** Default true: renew (or lease again) drivers' vault secrets before their leases run out. */
  readonly enabled?: boolean;
  /** Lease length asked for at boot and at each refresh (default 300 s). */
  readonly ttlSeconds?: number;
  /** Refresh once this share of a lease's remaining life has passed (default 0.7). */
  readonly refreshAt?: number;
  readonly onError?: (err: Error, portName: string) => void;
}

export interface LoadedDrivers {
  readonly drivers: ReadonlyMap<string, BoundDriverEntry>;
  readonly orderedPorts: readonly string[];
  /**
   * Stops keeping the drivers' vault secrets alive, and waits for a refresh in progress; the drivers
   * stay open. For a host whose kernel closes the drivers (`kernel.stop()` with these drivers): call
   * this first, then `kernel.stop()`, and not `stop()`, which would close them a second time.
   */
  stopSecretRefresh(): Promise<void>;
  /**
   * Stops the secret refresher, then flushes and closes every driver in reverse dependency order:
   * for a host that closes the drivers itself (boot failed, or no kernel owns them). Runs once; a
   * second call waits for the first and closes nothing again.
   */
  stop(): Promise<void>;
}

type VaultLike = RefreshingVault;

/**
 * Instantiates drivers from a profile binding map in dependency order (Rule 9):
 * - Validates every driver's binding config against its own `driver.json` `configSchema` (Rule 11)
 * - Resolves `vault:*` secrets through the booted `vault` driver and `env:*` from bootstrap secrets
 * - Confines `env.requireDriver` to `manifest.requires`
 * - Stops all drivers (`flush?.()` then `close?.()`) in reverse dependency order
 */
export async function instantiateDriversFromProfile(
  options: InstantiateDriversOptions
): Promise<LoadedDrivers> {
  const manifests = new Map<string, DriverManifest>();
  for (const [portName, def] of options.definitions) {
    manifests.set(portName, def.manifest);
  }

  const orderedPorts = orderDriversByDependencies(manifests);
  const bootstrapEnv = options.bootstrapSecrets ?? process.env;
  const instancesByVersionedPort = new Map<string, unknown>();
  const bound = new Map<string, BoundDriverEntry>();
  const createdPorts: string[] = [];
  const secretTtlSeconds = options.secretRefresh?.ttlSeconds ?? DEFAULT_SECRET_TTL_SECONDS;
  const secretSets: DriverSecretSet[] = [];

  try {
    for (const portName of orderedPorts) {
      const def = options.definitions.get(portName)!;
      const merged = mergeProfileBinding(options.profile.bindings[portName], options.bindingOverrides?.[portName]);
      const mergedConfig = merged.config;
      const mergedSecretsSpec = merged.secrets;

      // Validate configSchema defaults & merged config
      const schemaDefaultErrors = validateConfigSchemaDefaults(
        def.manifest.configSchema,
        `${def.manifest.id}.configSchema`
      );
      if (schemaDefaultErrors.length > 0) {
        throw new Error(`Invalid driver configSchema for "${def.manifest.id}": ${schemaDefaultErrors.join('; ')}`);
      }
      const cfgResult = validateConfig(
        def.manifest.configSchema,
        mergedConfig,
        `profile.bindings.${portName}.config`
      );
      if (!cfgResult.ok) {
        throw new Error(
          `Invalid config for driver "${def.manifest.id}" (${portName}): ${cfgResult.errors.join('; ')}`
        );
      }
      const resolvedConfig = resolveDriverConfigPaths(cfgResult.value, def.manifest.configSchema, options.baseDir);

      // Resolve declared secrets (`vault:KEY` required, `vault?:KEY` optional, `env:KEY` optional)
      const resolvedSecrets: Record<string, string> = {};
      const leasedSecrets: LeasedDriverSecret[] = [];
      for (const [secretName, ref] of Object.entries(mergedSecretsSpec)) {
        if (ref.startsWith('env:')) {
          const envKey = ref.slice('env:'.length);
          const val = bootstrapEnv[envKey];
          if (val !== undefined && val.length > 0) resolvedSecrets[secretName] = val;
        } else if (ref.startsWith('vault:') || ref.startsWith('vault?:')) {
          const optional = ref.startsWith('vault?:');
          const vaultKey = ref.slice(optional ? 'vault?:'.length : 'vault:'.length);
          if (portName === 'vault') {
            const val = bootstrapEnv[vaultKey];
            if (val !== undefined && val.length > 0) {
              resolvedSecrets[secretName] = val;
            } else if (!optional) {
              // review #27: the vault driver's own required bootstrap secret fails boot when absent.
              throw new Error(
                `Driver "${def.manifest.id}" requires bootstrap secret "${vaultKey}" (${ref}), which is not set.`
              );
            }
          } else {
            const vaultInstance = instancesByVersionedPort.get('vault@1') as VaultLike | undefined;
            if (!vaultInstance) {
              if (optional) continue;
              throw new Error(
                `Driver "${def.manifest.id}" references secret "${ref}", but no vault@1 driver is bound.`
              );
            }
            try {
              const leased = await vaultInstance.lease(vaultKey, secretTtlSeconds);
              resolvedSecrets[secretName] = leased.value;
              leasedSecrets.push({ secretName, vaultKey, lease: leased });
            } catch (err) {
              // `vault?:` tolerates only a missing key (the vault@1 contract reports one with code
              // VAULT_KEY_NOT_FOUND); a broken or misconfigured vault still fails boot.
              if (!optional || !isVaultKeyMissing(err)) throw err;
            }
          }
        } else {
          resolvedSecrets[secretName] = ref;
        }
      }

      const declaredReqs = new Set(def.manifest.requires);
      const env: DriverCreateEnv = {
        clock: options.clock,
        ids: options.ids,
        requireDriver: <T = unknown>(reqPort: string): T => {
          if (!declaredReqs.has(reqPort)) {
            throw new Error(
              `Driver "${def.manifest.id}" requested "${reqPort}" without declaring it in manifest.requires.`
            );
          }
          if (!instancesByVersionedPort.has(reqPort)) {
            throw new Error(
              `Driver "${def.manifest.id}" requires "${reqPort}", which has not been instantiated.`
            );
          }
          return instancesByVersionedPort.get(reqPort) as T;
        },
        getDriver: <T = unknown>(reqPort: string): T | undefined => {
          if (!declaredReqs.has(reqPort)) {
            throw new Error(
              `Driver "${def.manifest.id}" requested "${reqPort}" without declaring it in manifest.requires.`
            );
          }
          return instancesByVersionedPort.get(reqPort) as T | undefined;
        },
        secrets: Object.freeze(resolvedSecrets),
        runtime: options.runtimeOverrides?.[portName],
      };

      const instance = await def.create(env, resolvedConfig);
      instancesByVersionedPort.set(def.manifest.port, instance);
      if (leasedSecrets.length > 0) {
        secretSets.push({ portName, driverId: def.manifest.id, instance, secrets: { ...resolvedSecrets }, leased: leasedSecrets });
      }
      bound.set(portName, {
        manifest: def.manifest,
        instance,
        contract: def.contract,
      });
      createdPorts.push(portName);
    }
  } catch (err) {
    // Clean up any already-created drivers in reverse order if boot fails midway
    for (const portName of [...createdPorts].reverse()) {
      const inst = bound.get(portName)?.instance as DriverInstance | undefined;
      // Best-effort cleanup on failed boot: a failed flush still closes the driver.
      try {
        await inst?.flush?.();
      } catch {
        // ignored
      }
      try {
        await inst?.close?.();
      } catch {
        // ignored
      }
    }
    throw err;
  }

  // Drivers' vault secrets are renewed (or leased again and handed over) before their leases run out.
  const vaultForRefresh = instancesByVersionedPort.get('vault@1') as VaultLike | undefined;
  const refresher =
    options.secretRefresh?.enabled !== false && vaultForRefresh && secretSets.length > 0
      ? startSecretRefresh(vaultForRefresh, secretSets, {
          clock: options.clock,
          ttlSeconds: secretTtlSeconds,
          ...(options.secretRefresh?.refreshAt !== undefined ? { refreshAt: options.secretRefresh.refreshAt } : {}),
          ...(options.secretRefresh?.onError !== undefined ? { onError: options.secretRefresh.onError } : {}),
        })
      : undefined;

  let refresherStopped: Promise<void> | undefined;
  const stopSecretRefresh = (): Promise<void> => (refresherStopped ??= refresher?.stop() ?? Promise.resolve());
  // review #22: one driver failing to flush or close never keeps the others (the store, closed
  // last) open; every failure is reported together once all drivers were asked to stop.
  const stopDrivers = async (): Promise<void> => {
    await stopSecretRefresh();
    const errors: unknown[] = [];
    for (const portName of [...orderedPorts].reverse()) {
      const inst = bound.get(portName)?.instance as DriverInstance | undefined;
      try {
        await inst?.flush?.();
      } catch (err) {
        errors.push(err);
      }
      try {
        await inst?.close?.();
      } catch (err) {
        errors.push(err);
      }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, `${errors.length} drivers failed to stop.`);
  };
  let stopped: Promise<void> | undefined;

  return {
    drivers: bound,
    orderedPorts,
    stopSecretRefresh,
    // A second close is not safe for every driver (SQLite throws, a spooling notifier rewrites its
    // spool empty), so the drivers are stopped once however often this is called.
    stop: () => (stopped ??= stopDrivers()),
  };
}

export interface LoadDriversFromProfileOptions {
  profile: ProfileManifest;
  level: WorkspaceLevel;
  levelPolicy: LevelPolicy;
  kits: readonly KitManifest[];
  fromDir: string;
  fallbackDirs?: readonly string[];
  bindingOverrides?: Readonly<Record<string, Partial<ProfileBinding>>>;
  observe?: ObserveSettings;
  /** Additional host-requested driver ports to load when bound in the profile (e.g. `['identity']`). */
  extraPorts?: readonly string[];
  /** The workspace's packs (`loadWorkspacePackManifests`): the driver ports they and their connectors ask for load too. */
  packs?: readonly LoadedWorkspacePackManifest[];
  clock: Clock;
  ids: IdGenerator;
  bootstrapSecrets?: Readonly<Record<string, string | undefined>>;
  runtimeOverrides?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  /** Optional pre-import verifier invoked before each driver package is imported. */
  verifyPackage?: VerifyPackageFn;
  /** Keeping drivers' `vault:` secrets alive after boot (renewed, or leased again and handed over). */
  secretRefresh?: SecretRefreshSettings;
  /**
   * Shared set of verified `contract.json` paths so each contract is verified once per boot. A path
   * joins it only after its check passed; loaders sharing the set wait on a check in progress.
   */
  verifiedContracts?: Set<string>;
}

/**
 * End-to-end profile driver loader: resolves needed driver packages by package name,
 * imports their default `DriverDefinition`s, validates configs, and builds them in dependency order.
 */
export async function loadDriversFromProfile(
  options: LoadDriversFromProfileOptions
): Promise<LoadedDrivers> {
  const fallbackDirs = options.fallbackDirs ?? [];
  const selectedManifests = selectNeededDriverPorts({
    profile: options.profile,
    level: options.level,
    levelPolicy: options.levelPolicy,
    kits: options.kits,
    bindingOverrides: options.bindingOverrides,
    observe: options.observe,
    ...(options.extraPorts ? { extraPorts: options.extraPorts } : {}),
    ...(options.packs ? { packPorts: workspacePackPorts(options.fromDir, options.packs, fallbackDirs) } : {}),
    getDriverManifest: (_port, driverSpec) =>
      loadDriverManifestByPackage(driverSpec, options.fromDir, fallbackDirs),
  });

  const verifiedContracts = options.verifiedContracts ?? new Set<string>();
  const definitions = new Map<string, DriverDefinition>();
  for (const portName of selectedManifests.keys()) {
    const driver =
      options.bindingOverrides?.[portName]?.driver ?? options.profile.bindings[portName]!.driver;
    const def = await loadDriverDefinition(driver, options.fromDir, fallbackDirs, {
      ...(options.verifyPackage ? { verifyPackage: options.verifyPackage } : {}),
      verifiedContracts,
    });
    definitions.set(portName, def);
  }

  return instantiateDriversFromProfile({
    profile: options.profile,
    definitions,
    bindingOverrides: options.bindingOverrides,
    baseDir: options.fromDir,
    clock: options.clock,
    ids: options.ids,
    bootstrapSecrets: options.bootstrapSecrets,
    runtimeOverrides: options.runtimeOverrides,
    ...(options.secretRefresh !== undefined ? { secretRefresh: options.secretRefresh } : {}),
  });
}

/**
 * Whether a vault lease failed only because the key is absent: the vault@1 contract's
 * VAULT_KEY_NOT_FOUND code, never a message that merely mentions "not found" or "missing" (a
 * "token missing" auth failure or an HTTP 404 from the vault endpoint still fails boot, review #23).
 */
function isVaultKeyMissing(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === 'VAULT_KEY_NOT_FOUND';
}
