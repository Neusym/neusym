import { existsSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  compareWorkspaceLevel,
  validateConfig,
  validateConfigSchemaDefaults,
  type ConnectorDefinition,
  type ConnectorManifest,
  type PackManifest,
  type WorkspaceLevel,
} from '@neusym/sdk';
import { verifyContractDependencies } from './contracts.js';
import { readConfigFile } from './domain-packs.js';
import { verifyLibDependencies } from './libs.js';
import {
  assertSpecVersion,
  isInsideDir,
  isPlainObject,
  parsePackageSpec,
  readJsonFile,
  resolvePackageEntry,
  resolvePackagePath,
} from './resolve.js';
import {
  assertManifestParity,
  computePackageDigest,
  runPackageVerification,
  type LoadPackageOptions,
  type VerifyPackageFn,
} from './verify.js';

// Product packs and their connectors: finding and reading pack manifests, planning a workspace's packs
// from manifests alone, loading connectors, and the ports packs ask for.

export function loadPackManifest(packPath: string): PackManifest {
  return readConfigFile<PackManifest>(packPath);
}

const PACK_MANIFEST_FILENAMES = ['pack.json', 'pack.yaml', 'pack.yml'] as const;

export interface LocatedPackManifest {
  readonly spec: string;
  readonly manifestPath: string;
  readonly packDir: string;
  readonly isPath: boolean;
  readonly packageName?: string;
}

/**
 * Resolves a pack reference from `workspace.packs`, supporting both local file paths
 * (`./packs/legal/pack.yaml`, `../shared/pack.json`) and installed npm pack packages
 * (`@acme/pack-legal@1.0.0`, exporting `./pack.json`, `./pack.yaml`, or `./pack.yml`).
 */
export function locatePackManifestPath(
  spec: string,
  workspaceDir: string,
  fallbackDirs: readonly string[] = []
): LocatedPackManifest {
  const wsDir = resolve(workspaceDir);
  const isPath = spec.startsWith('./') || spec.startsWith('../') || spec.startsWith('/');
  if (isPath) {
    const manifestPath = resolve(wsDir, spec);
    return { spec, manifestPath, packDir: dirname(manifestPath), isPath: true };
  }
  const found: string[] = [];
  let lastErr: unknown;
  for (const filename of PACK_MANIFEST_FILENAMES) {
    try {
      found.push(resolvePackagePath(spec, filename, wsDir, fallbackDirs));
    } catch (err) {
      lastErr = err;
    }
  }
  if (found.length > 1) {
    throw new Error(
      `Pack package "${spec}" exports multiple pack manifests (${found.map((p) => basename(p)).join(', ')}); expose only one.`
    );
  }
  if (found.length === 0) {
    const detail = lastErr instanceof Error ? lastErr.message : String(lastErr);
    throw new Error(
      `Could not resolve pack package "${spec}" (expected an exported ./pack.json, ./pack.yaml, or ./pack.yml) from "${workspaceDir}": ${detail}`
    );
  }
  const manifestPath = found[0]!;
  return {
    spec,
    manifestPath,
    packDir: dirname(manifestPath),
    isPath: false,
    packageName: parsePackageSpec(spec).name,
  };
}

export interface LoadedWorkspacePackManifest {
  readonly spec: string;
  readonly manifest: PackManifest;
  readonly manifestPath: string;
  readonly packDir: string;
  readonly isPath: boolean;
  readonly packageName?: string;
}

/** Loads all pack manifests listed by a workspace (local paths or npm pack packages) without executing code. */
export function loadWorkspacePackManifests(
  workspaceDir: string,
  packs?: readonly string[],
  fallbackDirs: readonly string[] = []
): readonly LoadedWorkspacePackManifest[] {
  return (packs ?? []).map((spec) => {
    const located = locatePackManifestPath(spec, workspaceDir, fallbackDirs);
    const manifest = loadPackManifest(located.manifestPath);
    if (!located.isPath) {
      assertSpecVersion(spec, manifest.version, 'Pack');
    }
    return {
      spec,
      manifest,
      manifestPath: located.manifestPath,
      packDir: located.packDir,
      isPath: located.isPath,
      ...(located.packageName !== undefined ? { packageName: located.packageName } : {}),
    };
  });
}

/** Runs `verifyPackage` (`kind: 'pack'`) on every npm-packaged Domain Pack before resolving its domain assets. */
export async function verifyWorkspacePackPackages(
  packs: readonly LoadedWorkspacePackManifest[],
  verifyPackage: VerifyPackageFn | undefined
): Promise<void> {
  if (!verifyPackage) return;
  for (const pack of packs) {
    if (pack.isPath) continue;
    await runPackageVerification(verifyPackage, {
      kind: 'pack',
      packageName: pack.packageName ?? pack.manifest.id,
      version: pack.manifest.version,
      digest: computePackageDigest(pack.packDir, pack.manifestPath),
      entryPath: pack.manifestPath,
    });
  }
}

export function locateConnectorManifestPath(
  spec: string,
  fromDir: string,
  fallbackDirs: readonly string[]
): { readonly manifestPath: string; readonly entry: string; readonly isPath: boolean } {
  const isPath = spec.startsWith('./') || spec.startsWith('../') || spec.startsWith('/');
  if (!isPath) {
    const manifestPath = resolvePackagePath(spec, 'manifest.json', fromDir, fallbackDirs);
    const entry = resolvePackagePath(spec, undefined, fromDir, fallbackDirs);
    return { manifestPath, entry, isPath: false };
  }
  const baseDir = resolve(fromDir);
  const entry = resolve(baseDir, spec);
  if (!existsSync(entry)) {
    throw new Error(`Could not resolve connector entry "${spec}" from "${fromDir}".`);
  }
  const entryDir = dirname(entry);
  const leavesFromDir = isAbsolute(spec) || !isInsideDir(baseDir, entry);
  if (leavesFromDir) {
    const manifestPath = join(entryDir, 'manifest.json');
    if (existsSync(manifestPath)) {
      return { manifestPath, entry, isPath: true };
    }
    throw new Error(`Connector path "${spec}" from "${fromDir}" has no manifest.json in its entry folder.`);
  }
  let current = entryDir;
  while (isInsideDir(baseDir, current)) {
    const manifestPath = join(current, 'manifest.json');
    if (existsSync(manifestPath)) {
      return { manifestPath, entry, isPath: true };
    }
    if (current === baseDir) break;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  throw new Error(`Connector path "${spec}" from "${fromDir}" has no manifest.json within "${fromDir}".`);
}

export async function loadConnectorDefinition<TItem = unknown>(
  spec: string,
  fromDir: string,
  fallbackDirs: readonly string[] = [],
  options: LoadPackageOptions = {}
): Promise<ConnectorDefinition<TItem>> {
  const located = locateConnectorManifestPath(spec, fromDir, fallbackDirs);
  const jsonManifest = readJsonFile<ConnectorManifest>(located.manifestPath);
  if (!located.isPath) assertSpecVersion(spec, jsonManifest.version, 'Connector');
  if (options.verifyPackage) {
    // A connector imports the contract packages and libs it depends on, as a kit does: they are
    // checked before its code runs.
    const verified = options.verifiedContracts ?? new Set<string>();
    await verifyContractDependencies(dirname(located.manifestPath), options.verifyPackage, verified);
    await verifyLibDependencies(dirname(located.manifestPath), options.verifyPackage, verified);
    await runPackageVerification(options.verifyPackage, {
      kind: 'connector',
      packageName: located.isPath ? jsonManifest.id : parsePackageSpec(spec).name,
      version: jsonManifest.version,
      digest: computePackageDigest(dirname(located.manifestPath), located.entry),
      entryPath: located.entry,
    });
  }
  const mod = (await import(pathToFileURL(located.entry).href)) as { default?: unknown };
  const def = mod.default as Partial<ConnectorDefinition<TItem>> | undefined;
  if (!def || typeof def !== 'object' || !def.manifest || typeof def.create !== 'function') {
    throw new Error(
      `Connector package "${spec}" must default-export a ConnectorDefinition ({ manifest, create }).`
    );
  }
  if (!located.isPath) {
    assertSpecVersion(spec, def.manifest.version, 'Connector');
  }
  assertManifestParity('Connector', spec, jsonManifest, def.manifest);
  return def as ConnectorDefinition<TItem>;
}

/**
 * Loads a connector's `manifest.json` without importing connector code, supporting both package
 * names (`@neusym/example-connector-demo`) and relative/absolute file paths.
 */
export function loadConnectorManifestByPackage(
  spec: string,
  fromDir: string,
  fallbackDirs: readonly string[] = []
): ConnectorManifest {
  const located = locateConnectorManifestPath(spec, fromDir, fallbackDirs);
  const manifest = readJsonFile<ConnectorManifest>(located.manifestPath);
  if (!located.isPath) {
    assertSpecVersion(spec, manifest.version, 'Connector');
  }
  return manifest;
}

export interface PlannedWorkspaceConnector {
  readonly alias: string;
  readonly spec: string;
  readonly packId: string;
  readonly packDir: string;
  readonly manifest: ConnectorManifest;
  readonly config: Record<string, unknown>;
}

export interface PlannedWorkspacePacks {
  readonly packs: readonly PackManifest[];
  readonly connectors: readonly PlannedWorkspaceConnector[];
}

export interface PlanWorkspacePacksOptions {
  workspaceDir: string;
  level: WorkspaceLevel;
  portProviders: ReadonlySet<string> | ReadonlyMap<string, unknown>;
  packs?: readonly string[];
  connectorConfigs?: Readonly<Record<string, Record<string, unknown>>>;
  fallbackDirs?: readonly string[];
}

/**
 * Validates product packs and their connectors purely from manifests (never executing connector
 * code): level floor, required pack/connector ports, connector entrypoints, duplicate connector
 * ids, `configSchema` defaults, and `workspace.json` `connectorConfigs` overrides.
 */
export function planWorkspacePacks(options: PlanWorkspacePacksOptions): PlannedWorkspacePacks {
  const wsDir = resolve(options.workspaceDir);
  const fallbackDirs = options.fallbackDirs ?? [];
  const hasPort = (port: string): boolean =>
    options.portProviders instanceof Set
      ? options.portProviders.has(port)
      : (options.portProviders as ReadonlyMap<string, unknown>).has(port);

  if (options.connectorConfigs !== undefined && !isPlainObject(options.connectorConfigs)) {
    throw new Error('connectorConfigs must be an object keyed by connector id.');
  }

  const packs: PackManifest[] = [];
  const connectors: PlannedWorkspaceConnector[] = [];
  const seenConnectorIds = new Set<string>();

  for (const packSpec of options.packs ?? []) {
    const located = locatePackManifestPath(packSpec, wsDir, fallbackDirs);
    const pack = loadPackManifest(located.manifestPath);
    if (!located.isPath) {
      assertSpecVersion(packSpec, pack.version, 'Pack');
    }
    if (pack.minLevel && compareWorkspaceLevel(options.level, pack.minLevel) < 0) {
      throw new Error(
        `Pack "${pack.id}" requires minimum level "${pack.minLevel}", but workspace level is "${options.level}".`
      );
    }
    for (const reqPort of pack.needsPorts ?? []) {
      if (!hasPort(reqPort)) {
        throw new Error(
          `Pack "${pack.id}" requires port "${reqPort}", which has no provider in this workspace.`
        );
      }
    }
    packs.push(pack);

    const packDir = located.packDir;
    for (const [alias, spec] of Object.entries(pack.connectors ?? {})) {
      const searchFallback = [wsDir, ...fallbackDirs];
      const manifest = loadConnectorManifestByPackage(spec, packDir, searchFallback);
      const isPath = spec.startsWith('./') || spec.startsWith('../') || spec.startsWith('/');
      if (!isPath) {
        resolvePackageEntry(spec, packDir, searchFallback, 'Connector');
      }
      for (const reqPort of manifest.requires ?? []) {
        if (!hasPort(reqPort)) {
          throw new Error(
            `Connector "${manifest.id}" (in pack "${pack.id}") requires port "${reqPort}", which has no provider in this workspace.`
          );
        }
      }
      if (seenConnectorIds.has(manifest.id)) {
        throw new Error(`Duplicate connector id "${manifest.id}" declared across workspace packs.`);
      }
      seenConnectorIds.add(manifest.id);

      const defaultErrors = validateConfigSchemaDefaults(
        manifest.configSchema,
        `${manifest.id}.configSchema`
      );
      if (defaultErrors.length > 0) {
        throw new Error(`Invalid connector configSchema for "${manifest.id}": ${defaultErrors.join('; ')}`);
      }
      const hasOverride =
        options.connectorConfigs !== undefined && Object.hasOwn(options.connectorConfigs, manifest.id);
      const rawCfg = hasOverride ? options.connectorConfigs![manifest.id] : {};
      if (hasOverride && !isPlainObject(rawCfg)) {
        throw new Error(`connectorConfigs.${manifest.id}: expected object.`);
      }
      const cfgRes = validateConfig(
        manifest.configSchema,
        rawCfg,
        `connectorConfigs.${manifest.id}`
      );
      if (!cfgRes.ok) {
        throw new Error(`Invalid config for connector "${manifest.id}": ${cfgRes.errors.join('; ')}`);
      }
      connectors.push({
        alias,
        spec,
        packId: pack.id,
        packDir,
        manifest,
        config: cfgRes.value,
      });
    }
  }

  for (const cfgId of Object.keys(options.connectorConfigs ?? {})) {
    if (!seenConnectorIds.has(cfgId)) {
      throw new Error(
        `Config supplied for connector "${cfgId}", which is not declared by any pack in this workspace.`
      );
    }
  }

  return { packs, connectors };
}

export interface LoadWorkspacePackConnectorsOptions extends PlanWorkspacePacksOptions {
  connectorRuntimeOverrides?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  /**
   * The port views for a connector, by port, from the ports its manifest declares (`requires` and
   * `optional`): the session passes the kernel's `readOnlyPortView` under `connector:<id>`. A
   * connector that declares ports gets them as `runtime.ports`; a port with no view is left out.
   */
  connectorPortViews?: (connectorId: string, ports: readonly string[]) => Readonly<Record<string, unknown>>;
  /** Optional pre-import verifier (e.g. wired to `supply-chain@1.checkInstall`). */
  verifyPackage?: VerifyPackageFn;
}

/**
 * Validates packs and `connectorConfigs`, loads each declared connector package, and creates its
 * items (e.g. `ToolDefinition[]`) with validated config and `workspaceDir` runtime context.
 */
export async function loadWorkspacePackConnectors<TItem = unknown>(
  options: LoadWorkspacePackConnectorsOptions
): Promise<readonly TItem[]> {
  const wsDir = resolve(options.workspaceDir);
  const fallbackDirs = options.fallbackDirs ?? [];
  const planned = planWorkspacePacks(options);
  const items: TItem[] = [];

  for (const conn of planned.connectors) {
    const def = await loadConnectorDefinition<TItem>(conn.spec, conn.packDir, [wsDir, ...fallbackDirs], {
      ...(options.verifyPackage ? { verifyPackage: options.verifyPackage } : {}),
    });
    if (def.manifest.id !== conn.manifest.id) {
      throw new Error(
        `Connector manifest id mismatch for "${conn.spec}": expected "${conn.manifest.id}", got "${def.manifest.id}".`
      );
    }
    const declared = [...new Set([...(conn.manifest.requires ?? []), ...(conn.manifest.optional ?? [])])];
    const runtime: Record<string, unknown> = {
      workspaceDir: wsDir,
      ...(declared.length > 0 && options.connectorPortViews
        ? { ports: options.connectorPortViews(conn.manifest.id, declared) }
        : {}),
      ...(options.connectorRuntimeOverrides?.[conn.manifest.id] ?? {}),
    };
    const created = await def.create(conn.config, runtime);
    items.push(...created);
  }

  return items;
}

/**
 * The ports a workspace's packs ask for: each pack's `needsPorts`, and the `requires` and `optional`
 * of each connector it declares (read from the connectors' manifests, no code run). A pack whose
 * connector needs a driver port no kit requires would otherwise find that driver never loaded.
 */
export function workspacePackPorts(
  workspaceDir: string,
  packs: readonly LoadedWorkspacePackManifest[],
  fallbackDirs: readonly string[] = []
): readonly string[] {
  const ports = new Set<string>();
  const searchFallback = [resolve(workspaceDir), ...fallbackDirs];
  for (const pack of packs) {
    for (const port of pack.manifest.needsPorts ?? []) ports.add(port);
    for (const spec of Object.values(pack.manifest.connectors ?? {})) {
      const connector = readJsonFile<ConnectorManifest>(locateConnectorManifestPath(spec, pack.packDir, searchFallback).manifestPath);
      for (const port of [...(connector.requires ?? []), ...(connector.optional ?? [])]) ports.add(port);
    }
  }
  return [...ports];
}
