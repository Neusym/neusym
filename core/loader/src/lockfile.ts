import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import {
  sha256Hex,
  type ConnectorManifest,
  type DriverManifest,
  type KitManifest,
  type LevelPolicy,
  type WorkspaceConfig,
} from '@neusym/sdk';
import { resolveWorkspaceDomain } from './domain-packs.js';
import { mergeProfileBinding, selectNeededDriverPorts } from './drivers.js';
import { libDependencies, verifyLibDependencies } from './libs.js';
import {
  loadWorkspacePackManifests,
  locateConnectorManifestPath,
  workspacePackPorts,
  type LoadedWorkspacePackManifest,
} from './packs.js';
import {
  assertSpecVersion,
  isInsideDir,
  isPlainObject,
  loadDriverManifestByPackage,
  loadProfileBySpec,
  loadWorkspaceConfig,
  locateWorkspaceConfigFile,
  parsePackageSpec,
  readJsonFile,
  resolvePackageEntry,
  resolvePackagePath,
} from './resolve.js';
import { CODE_LOCK_SIGNATURE_INVALID, type PackageDigestLockSignature } from './signing.js';
import {
  CODE_PACKAGE_DIGEST_MISMATCH,
  CODE_PACKAGE_NOT_IN_LOCK,
  computePackageDigest,
  runPackageVerification,
  type VerifyPackageFn,
} from './verify.js';

// The workspace digest lock: reading one, checking packages and local domain files against it, and
// computing the lock of a workspace from disk without running any package code.

export const CODE_DOMAIN_FILE_NOT_IN_LOCK = 'DOMAIN_FILE_NOT_IN_LOCK' as const;
export const CODE_DOMAIN_FILE_DIGEST_MISMATCH = 'DOMAIN_FILE_DIGEST_MISMATCH' as const;

export interface PackageDigestLock {
  readonly packages: Readonly<Record<string, string>>;
  /**
   * Optional SHA-256 digests of local declarative domain asset files, by path relative to
   * workspaceDir (`../../packs/...` for a path pack outside it).
   */
  readonly domainFiles?: Readonly<Record<string, string>>;
  /** Optional Ed25519 cryptographic signature over the canonical `{ packages, domainFiles }` payload. */
  readonly signature?: PackageDigestLockSignature;
}

const LOCK_DIGEST_RE = /^sha256:[0-9a-f]{64}$/;

/** Reads and validates a `PackageDigestLock` JSON file (`{ "packages": { "<name>@<version>": "sha256:..." }, "domainFiles"?: { ... }, "signature"?: { ... } }`). */
export function readPackageDigestLock(lockPath: string): PackageDigestLock {
  const raw = readJsonFile<unknown>(lockPath);
  if (!isPlainObject(raw) || !isPlainObject(raw.packages)) {
    throw new Error(`Invalid package digest lock at "${lockPath}": expected { "packages": { ... } }.`);
  }
  const packages: Record<string, string> = {};
  for (const [key, val] of Object.entries(raw.packages)) {
    if (typeof val !== 'string' || !LOCK_DIGEST_RE.test(val)) {
      throw new Error(`Invalid digest for "${key}" in package digest lock "${lockPath}".`);
    }
    packages[key] = val;
  }
  let domainFiles: Record<string, string> | undefined;
  if (raw.domainFiles !== undefined) {
    if (!isPlainObject(raw.domainFiles)) {
      throw new Error(`Invalid "domainFiles" in package digest lock "${lockPath}": expected an object.`);
    }
    domainFiles = {};
    for (const [relPath, val] of Object.entries(raw.domainFiles)) {
      if (typeof val !== 'string' || !LOCK_DIGEST_RE.test(val)) {
        throw new Error(`Invalid domainFiles digest for "${relPath}" in package digest lock "${lockPath}".`);
      }
      domainFiles[relPath] = val;
    }
  }
  let signature: PackageDigestLockSignature | undefined;
  if (raw.signature !== undefined) {
    if (
      !isPlainObject(raw.signature) ||
      raw.signature.alg !== 'ed25519' ||
      typeof raw.signature.keyId !== 'string' ||
      raw.signature.keyId.trim().length === 0 ||
      typeof raw.signature.sigBase64 !== 'string' ||
      raw.signature.sigBase64.trim().length === 0
    ) {
      throw Object.assign(
        new Error(`Invalid "signature" in package digest lock "${lockPath}".`),
        { code: CODE_LOCK_SIGNATURE_INVALID }
      );
    }
    signature = {
      alg: 'ed25519',
      keyId: raw.signature.keyId.trim(),
      sigBase64: raw.signature.sigBase64.trim(),
    };
  }
  return {
    packages,
    ...(domainFiles !== undefined ? { domainFiles } : {}),
    ...(signature !== undefined ? { signature } : {}),
  };
}

/**
 * Computes deterministic `sha256:<64 hex>` digests for local declarative domain files, keyed by
 * their path relative to `workspaceDir`: a path pack outside it (`../../packs/dev/team.pack.yaml`)
 * is pinned like one inside. A file under a `node_modules` folder is left out: files of
 * npm-installed packs are covered by `packages` (`collectWorkspaceDomainLockFiles` leaves them out
 * wherever they are installed).
 */
export function computeLocalDomainFileDigests(
  workspaceDir: string,
  files: readonly string[]
): Readonly<Record<string, string>> {
  const realWs = realpathSync(resolve(workspaceDir));
  const pairs: Array<[string, string]> = [];
  for (const fullPath of files) {
    const realFile = realpathSync(resolve(fullPath));
    const rel = relative(realWs, realFile).split('\\').join('/');
    if (rel.split('/').includes('node_modules')) continue;
    pairs.push([rel, `sha256:${sha256Hex(readFileSync(realFile).toString('base64'))}`]);
  }
  pairs.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const out: Record<string, string> = {};
  for (const [k, v] of pairs) out[k] = v;
  return out;
}

/**
 * Collects every local declarative domain file: external domain assets, local pack manifests that
 * declare `domain`, and the workspace config file itself, always. The config says which kits load,
 * at what level, with which grants, driver overrides and isolation; a lock that pins the packages
 * but not the file that chooses among them would let that file change unnoticed. A profile given by
 * path is pinned for the same reason: it binds the drivers and their config (a runner's mount roots,
 * its test-only switch). Files of an npm-installed pack are left out: its package digest covers its
 * folder.
 */
export function collectWorkspaceDomainLockFiles(
  workspaceDir: string,
  workspace: WorkspaceConfig,
  packs: readonly LoadedWorkspacePackManifest[],
  resolvedFiles: readonly string[]
): readonly string[] {
  const packageDirs = packs.filter((p) => !p.isPath).map((p) => realpathSync(p.packDir));
  const inPackagePack = (file: string): boolean => {
    const real = realpathSync(resolve(file));
    return packageDirs.some((dir) => isInsideDir(dir, real));
  };
  const out = new Set<string>(resolvedFiles.filter((f) => !inPackagePack(f)));
  const configFile = locateWorkspaceConfigFile(workspaceDir);
  if (workspace.domain || existsSync(configFile)) {
    out.add(configFile);
  }
  const profile = workspace.profile;
  if (profile.startsWith('./') || profile.startsWith('../') || profile.startsWith('/')) {
    out.add(resolve(workspaceDir, profile));
  }
  for (const pack of packs) {
    if (pack.isPath && pack.manifest.domain) {
      out.add(pack.manifestPath);
    }
  }
  return [...out];
}

/**
 * Verifies local declarative domain files against `lock.domainFiles` when present on the lock.
 * Unsigned locks without `domainFiles` (such as the platform-only `release/digests.json`) skip this
 * check. A signed lock vouches for one workspace, so it must pin its domain files: a signed lock
 * without `domainFiles` is refused (`DOMAIN_FILE_NOT_IN_LOCK`) when the workspace has any (its config
 * file, at least). `neusym lock` always writes them.
 */
export function verifyWorkspaceDomainLock(
  lock: PackageDigestLock,
  workspaceDir: string,
  files: readonly string[]
): void {
  if (!lock.domainFiles) {
    if (lock.signature === undefined) return;
    const unpinned = Object.keys(computeLocalDomainFileDigests(workspaceDir, files));
    if (unpinned.length > 0) {
      throw Object.assign(
        new Error(
          `The signed workspace digest lock pins no domain files, but the workspace has ${unpinned.map((f) => `"${f}"`).join(', ')}. Sign a lock made by \`neusym lock\` for this workspace.`
        ),
        { code: CODE_DOMAIN_FILE_NOT_IN_LOCK, path: unpinned[0] }
      );
    }
    return;
  }
  const actual = computeLocalDomainFileDigests(workspaceDir, files);
  for (const [relPath, digest] of Object.entries(actual)) {
    const expected = Object.hasOwn(lock.domainFiles, relPath) ? lock.domainFiles[relPath] : undefined;
    if (expected === undefined) {
      throw Object.assign(
        new Error(`Domain asset "${relPath}" is not present in the workspace digest lock.`),
        { code: CODE_DOMAIN_FILE_NOT_IN_LOCK, path: relPath }
      );
    }
    if (expected !== digest) {
      throw Object.assign(
        new Error(`Digest mismatch for domain asset "${relPath}": expected "${expected}", got "${digest}".`),
        { code: CODE_DOMAIN_FILE_DIGEST_MISMATCH, path: relPath }
      );
    }
  }
  for (const relPath of Object.keys(lock.domainFiles)) {
    if (!Object.hasOwn(actual, relPath)) {
      throw Object.assign(
        new Error(`Locked domain asset "${relPath}" is missing from the resolved workspace domain.`),
        { code: CODE_DOMAIN_FILE_NOT_IN_LOCK, path: relPath }
      );
    }
  }
}

/** Refuses a package absent from the lock (`PACKAGE_NOT_IN_LOCK`) or with another digest (`PACKAGE_DIGEST_MISMATCH`). */
export function createDigestLockVerifier(lock: PackageDigestLock): VerifyPackageFn {
  return (pkg) => {
    const key = `${pkg.packageName}@${pkg.version}`;
    const expected = Object.hasOwn(lock.packages, key) ? lock.packages[key] : undefined;
    if (expected === undefined) {
      return {
        allowed: false,
        code: CODE_PACKAGE_NOT_IN_LOCK,
        reason: `Package "${key}" (${pkg.kind}) is not present in the package digest lock.`,
      };
    }
    if (expected !== pkg.digest) {
      return {
        allowed: false,
        code: CODE_PACKAGE_DIGEST_MISMATCH,
        reason: `Digest mismatch for "${key}" (${pkg.kind}): expected "${expected}", got "${pkg.digest}".`,
      };
    }
    return { allowed: true };
  };
}

export interface ComputeWorkspaceDigestLockOptions {
  readonly workspaceDir: string;
  readonly levelPolicy: LevelPolicy;
  readonly fallbackDirs?: readonly string[];
  /** Extra driver ports to require and include if bound in the profile. */
  readonly extraPorts?: readonly string[];
  /**
   * Extra host-optional driver ports (e.g. `['identity']` for `neusym-server`): locked when the
   * profile binds them AND the driver package is installed, skipped gracefully on CLI-only installs
   * where no kit demands the port.
   */
  readonly optionalExtraPorts?: readonly string[];
}

/**
 * Computes the deterministic `PackageDigestLock` covering every kit, selected driver and pack
 * connector of a workspace, the contract packages each depends on, and the lib packages each depends
 * on (transitively), without importing any code.
 */
export function computeWorkspaceDigestLock(options: ComputeWorkspaceDigestLockOptions): PackageDigestLock {
  const wsDir = resolve(options.workspaceDir);
  const fallbackDirs = options.fallbackDirs ?? [];
  const ws = loadWorkspaceConfig(wsDir);
  const profile = loadProfileBySpec(ws.profile, wsDir, fallbackDirs);
  const entries = new Map<string, string>();
  const seenContracts = new Set<string>();

  const recordContractDeps = (pkgDir: string): void => {
    const pkgPath = join(pkgDir, 'package.json');
    if (!existsSync(pkgPath)) return;
    const pkg = readJsonFile<{ dependencies?: Record<string, string> }>(pkgPath);
    for (const dep of Object.keys(pkg.dependencies ?? {})) {
      let contractPath: string;
      try {
        contractPath = resolvePackagePath(dep, 'contract.json', pkgDir);
      } catch {
        continue;
      }
      if (seenContracts.has(contractPath)) continue;
      seenContracts.add(contractPath);
      const contractDir = dirname(contractPath);
      const depPkgPath = join(contractDir, 'package.json');
      const depPkg = existsSync(depPkgPath)
        ? readJsonFile<{ name?: string; version?: string }>(depPkgPath)
        : {};
      let entryPath: string;
      try {
        entryPath = resolvePackageEntry(dep, pkgDir, [], 'Contract');
      } catch {
        entryPath = contractPath;
      }
      const key = `${depPkg.name ?? dep}@${depPkg.version ?? '0.0.0'}`;
      entries.set(key, computePackageDigest(contractDir, entryPath));
    }
  };

  // The lib packages a kit, driver or connector depends on, transitively: the same walk that checks
  // them before a package loads (`verifyLibDependencies`).
  const recordLibDeps = (pkgDir: string): void => {
    for (const lib of libDependencies(pkgDir)) {
      entries.set(`${lib.name}@${lib.version}`, computePackageDigest(lib.dir, lib.entryPath));
    }
  };

  const kitManifests: KitManifest[] = [];
  for (const spec of ws.kits) {
    const manifestPath = resolvePackagePath(spec, 'kit.json', wsDir, fallbackDirs);
    const manifest = readJsonFile<KitManifest>(manifestPath);
    assertSpecVersion(spec, manifest.version, 'Kit');
    const entry = resolvePackageEntry(spec, wsDir, fallbackDirs, 'Kit');
    const pkgDir = dirname(manifestPath);
    entries.set(`${parsePackageSpec(spec).name}@${manifest.version}`, computePackageDigest(pkgDir, entry));
    recordContractDeps(pkgDir);
    recordLibDeps(pkgDir);
    kitManifests.push(manifest);
  }

  const effectiveExtraPorts: string[] = [...(options.extraPorts ?? [])];
  for (const portSpec of options.optionalExtraPorts ?? []) {
    const portName = portSpec.split('@')[0]!;
    const merged = mergeProfileBinding(profile.bindings[portName], ws.bindingOverrides?.[portName]);
    if (!merged.driver) continue;
    try {
      resolvePackagePath(merged.driver, 'driver.json', wsDir, fallbackDirs);
      effectiveExtraPorts.push(portSpec);
    } catch {
      // Optional host port (e.g. identity for neusym-server) is not installed in this CLI-only workspace;
      // if any kit or pack actually requires it, selectNeededDriverPorts still demands and fails on it.
    }
  }

  const loadedPacks = loadWorkspacePackManifests(wsDir, ws.packs, fallbackDirs);
  const selectedDrivers = selectNeededDriverPorts({
    profile,
    level: ws.level,
    levelPolicy: options.levelPolicy,
    kits: kitManifests,
    bindingOverrides: ws.bindingOverrides,
    ...(ws.observe ? { observe: ws.observe } : {}),
    ...(effectiveExtraPorts.length > 0 ? { extraPorts: effectiveExtraPorts } : {}),
    packPorts: workspacePackPorts(wsDir, loadedPacks, fallbackDirs),
    getDriverManifest: (_port, driverSpec) => loadDriverManifestByPackage(driverSpec, wsDir, fallbackDirs),
  });

  for (const portName of selectedDrivers.keys()) {
    const merged = mergeProfileBinding(profile.bindings[portName], ws.bindingOverrides?.[portName]);
    if (!merged.driver) continue;
    const manifestPath = resolvePackagePath(merged.driver, 'driver.json', wsDir, fallbackDirs);
    const manifest = readJsonFile<DriverManifest>(manifestPath);
    assertSpecVersion(merged.driver, manifest.version, 'Driver');
    const entry = resolvePackageEntry(merged.driver, wsDir, fallbackDirs, 'Driver');
    const pkgDir = dirname(manifestPath);
    entries.set(`${parsePackageSpec(merged.driver).name}@${manifest.version}`, computePackageDigest(pkgDir, entry));
    recordContractDeps(pkgDir);
    recordLibDeps(pkgDir);
  }

  for (const loadedPack of loadedPacks) {
    if (!loadedPack.isPath) {
      const packPkgName = loadedPack.packageName ?? loadedPack.manifest.id;
      entries.set(
        `${packPkgName}@${loadedPack.manifest.version}`,
        computePackageDigest(loadedPack.packDir, loadedPack.manifestPath)
      );
    }
    const searchFallback = [wsDir, ...fallbackDirs];
    for (const spec of Object.values(loadedPack.manifest.connectors ?? {})) {
      const located = locateConnectorManifestPath(spec, loadedPack.packDir, searchFallback);
      const manifest = readJsonFile<ConnectorManifest>(located.manifestPath);
      if (!located.isPath) assertSpecVersion(spec, manifest.version, 'Connector');
      const pkgName = located.isPath ? manifest.id : parsePackageSpec(spec).name;
      entries.set(`${pkgName}@${manifest.version}`, computePackageDigest(dirname(located.manifestPath), located.entry));
      recordContractDeps(dirname(located.manifestPath));
      recordLibDeps(dirname(located.manifestPath));
    }
  }

  const resolvedDomain = resolveWorkspaceDomain({
    workspaceDir: wsDir,
    workspace: ws,
    packs: loadedPacks,
    kits: kitManifests,
  });
  const localDomainFiles = computeLocalDomainFileDigests(
    wsDir,
    collectWorkspaceDomainLockFiles(wsDir, ws, loadedPacks, resolvedDomain.files)
  );

  const sorted: Record<string, string> = {};
  for (const key of [...entries.keys()].sort()) {
    sorted[key] = entries.get(key)!;
  }
  return {
    packages: sorted,
    ...(Object.keys(localDomainFiles).length > 0 ? { domainFiles: localDomainFiles } : {}),
  };
}

export interface VerifyWorkspacePlannedPackagesOptions {
  readonly kitSpecs: readonly string[];
  readonly driverSpecs: readonly string[];
  readonly packs?: readonly LoadedWorkspacePackManifest[];
  readonly fromDir: string;
  readonly fallbackDirs?: readonly string[];
  readonly verifyPackage?: VerifyPackageFn;
}

/**
 * Verifies every kit, selected driver, pack connector, and their transitive `@neusym/lib-*`
 * dependencies against `verifyPackage` (for example a `NEUSYM_PACKAGE_LOCK` digest verifier)
 * without importing any package code. Used by `planWorkspaceDir` so planning enforces the same
 * package integrity checks as booting.
 */
export async function verifyWorkspacePlannedPackages(
  options: VerifyWorkspacePlannedPackagesOptions
): Promise<void> {
  const { kitSpecs, driverSpecs, packs = [], fromDir, fallbackDirs = [], verifyPackage } = options;
  if (!verifyPackage) return;
  const verifiedLibs = new Set<string>();

  for (const spec of kitSpecs) {
    const manifestPath = resolvePackagePath(spec, 'kit.json', fromDir, fallbackDirs);
    const manifest = readJsonFile<KitManifest>(manifestPath);
    assertSpecVersion(spec, manifest.version, 'Kit');
    const entry = resolvePackageEntry(spec, fromDir, fallbackDirs, 'Kit');
    const pkgDir = dirname(manifestPath);
    await verifyLibDependencies(pkgDir, verifyPackage, verifiedLibs);
    await runPackageVerification(verifyPackage, {
      kind: 'kit',
      packageName: parsePackageSpec(spec).name,
      version: manifest.version,
      digest: computePackageDigest(pkgDir, entry),
      entryPath: entry,
    });
  }

  for (const spec of driverSpecs) {
    const manifestPath = resolvePackagePath(spec, 'driver.json', fromDir, fallbackDirs);
    const manifest = readJsonFile<DriverManifest>(manifestPath);
    assertSpecVersion(spec, manifest.version, 'Driver');
    const entry = resolvePackageEntry(spec, fromDir, fallbackDirs, 'Driver');
    const pkgDir = dirname(manifestPath);
    await verifyLibDependencies(pkgDir, verifyPackage, verifiedLibs);
    await runPackageVerification(verifyPackage, {
      kind: 'driver',
      packageName: parsePackageSpec(spec).name,
      version: manifest.version,
      digest: computePackageDigest(pkgDir, entry),
      entryPath: entry,
    });
  }

  const searchFallback = [fromDir, ...fallbackDirs];
  for (const loadedPack of packs) {
    for (const spec of Object.values(loadedPack.manifest.connectors ?? {})) {
      const located = locateConnectorManifestPath(spec, loadedPack.packDir, searchFallback);
      const manifest = readJsonFile<ConnectorManifest>(located.manifestPath);
      if (!located.isPath) assertSpecVersion(spec, manifest.version, 'Connector');
      const pkgDir = dirname(located.manifestPath);
      await verifyLibDependencies(pkgDir, verifyPackage, verifiedLibs);
      await runPackageVerification(verifyPackage, {
        kind: 'connector',
        packageName: located.isPath ? manifest.id : parsePackageSpec(spec).name,
        version: manifest.version,
        digest: computePackageDigest(pkgDir, located.entry),
        entryPath: located.entry,
      });
    }
  }
}
