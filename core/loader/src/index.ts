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
import {
  readConfigFile,
  resolveDomainConfig,
  resolveSafeDomainAssetPath,
  resolveWorkspaceDomain,
  type DomainActorScopeSeed,
  type DomainAgentDefSeed,
  type DomainBudgetScopeSeed,
  type DomainDefectDefinitionSeed,
  type DomainGrantSeed,
  type DomainPolicyRuleSeed,
  type DomainStandingSealSeed,
  type DomainTrialCaseSeed,
  type DomainTrialSuiteSeed,
  type DomainVersionedModelRouteSeed,
  type DomainVersionedRuleTableSeed,
  type DomainVersionedSkillSeed,
  type ResolvedDomainBundle,
  type ResolvedDomainSeeds,
  type ResolvedWorkspaceDomain,
} from './domain-packs.js';
import {
  MAX_YAML_NODES,
  parseMarkdownFrontmatter,
  parseYaml,
  type ParsedMarkdownDocument,
  type ParseYamlOptions,
} from './yaml.js';
import {
  canonicalPackageDigestLockPayload,
  CODE_LOCK_SIGNATURE_INVALID,
  CODE_PACKAGE_UNTRUSTED,
  deriveEd25519KeyId,
  generateEd25519SigningKeyPair,
  parseTrustedPublicKeys,
  signPackageDigestLock,
  verifyPackageDigestLockSignature,
  type GeneratedSigningKeyPair,
  type PackageDigestLockSignature,
} from './signing.js';
import {
  KernelSupervisor,
  type KernelSupervisorOptions,
  type ReloadOutcome,
  type SupervisedWorkspaceHandle,
} from './supervisor.js';
import {
  CODE_ISOLATE_CRASHED,
  CODE_ISOLATE_TIMEOUT,
  createWorkerIsolatedKitDefinition,
  type WorkerKitIsolateOptions,
} from './worker-kit-host.js';
import {
  assertSpecVersion,
  isInsideDir,
  isPlainObject,
  loadDriverManifest,
  loadDriverManifestByPackage,
  loadKitManifest,
  loadKitManifestByPackage,
  loadProfileBySpec,
  loadProfileManifest,
  loadWorkspaceConfig,
  locateWorkspaceConfigFile,
  parsePackageName,
  parsePackageSpec,
  readJsonFile,
  resolvePackageEntry,
  resolvePackagePath,
  versionSatisfies,
  type PackageSpec,
} from './resolve.js';
import {
  CODE_PACKAGE_CONTRACT_MISMATCH,
  CODE_PACKAGE_DIGEST_MISMATCH,
  CODE_PACKAGE_ENTRY_OUTSIDE,
  CODE_PACKAGE_MANIFEST_MISMATCH,
  CODE_PACKAGE_NOT_IN_LOCK,
  CODE_PACKAGE_SYMLINK_FORBIDDEN,
  CODE_PACKAGE_UNSUPPORTED_FILE_TYPE,
  composePackageVerifiers,
  computePackageDigest,
  type LoadPackageOptions,
  type PackageVerificationInput,
  type PackageVerificationVerdict,
  type VerifyPackageFn,
} from './verify.js';
import {
  loadWorkspaceContracts,
  verifyContractDependencies,
  type LoadWorkspaceContractsOptions,
} from './contracts.js';
import {
  loadConnectorDefinition,
  loadConnectorManifestByPackage,
  loadPackManifest,
  loadWorkspacePackConnectors,
  loadWorkspacePackManifests,
  locateConnectorManifestPath,
  locatePackManifestPath,
  planWorkspacePacks,
  verifyWorkspacePackPackages,
  workspacePackPorts,
  type LoadedWorkspacePackManifest,
  type LoadWorkspacePackConnectorsOptions,
  type LocatedPackManifest,
  type PlannedWorkspaceConnector,
  type PlannedWorkspacePacks,
  type PlanWorkspacePacksOptions,
} from './packs.js';
import { loadKitDefinition } from './kits.js';
import {
  instantiateDriversFromProfile,
  loadDriverDefinition,
  loadDriversFromProfile,
  mergeProfileBinding,
  selectNeededDriverPorts,
  type InstantiateDriversOptions,
  type LoadDriversFromProfileOptions,
  type LoadedDrivers,
  type SecretRefreshSettings,
} from './drivers.js';

export {
  instantiateDriversFromProfile,
  loadDriverDefinition,
  loadDriversFromProfile,
  mergeProfileBinding,
  selectNeededDriverPorts,
  type InstantiateDriversOptions,
  type LoadDriversFromProfileOptions,
  type LoadedDrivers,
  type SecretRefreshSettings,
  loadKitDefinition,
  loadConnectorDefinition,
  loadConnectorManifestByPackage,
  loadPackManifest,
  loadWorkspacePackConnectors,
  loadWorkspacePackManifests,
  locatePackManifestPath,
  planWorkspacePacks,
  verifyWorkspacePackPackages,
  workspacePackPorts,
  type LoadedWorkspacePackManifest,
  type LoadWorkspacePackConnectorsOptions,
  type LocatedPackManifest,
  type PlannedWorkspaceConnector,
  type PlannedWorkspacePacks,
  type PlanWorkspacePacksOptions,
  loadWorkspaceContracts,
  verifyContractDependencies,
  type LoadWorkspaceContractsOptions,
  CODE_PACKAGE_CONTRACT_MISMATCH,
  CODE_PACKAGE_DIGEST_MISMATCH,
  CODE_PACKAGE_ENTRY_OUTSIDE,
  CODE_PACKAGE_MANIFEST_MISMATCH,
  CODE_PACKAGE_NOT_IN_LOCK,
  CODE_PACKAGE_SYMLINK_FORBIDDEN,
  CODE_PACKAGE_UNSUPPORTED_FILE_TYPE,
  composePackageVerifiers,
  computePackageDigest,
  type LoadPackageOptions,
  type PackageVerificationInput,
  type PackageVerificationVerdict,
  type VerifyPackageFn,
  assertSpecVersion,
  loadDriverManifest,
  loadDriverManifestByPackage,
  loadKitManifest,
  loadKitManifestByPackage,
  loadProfileBySpec,
  loadProfileManifest,
  loadWorkspaceConfig,
  locateWorkspaceConfigFile,
  parsePackageName,
  parsePackageSpec,
  readJsonFile,
  resolvePackageEntry,
  resolvePackagePath,
  versionSatisfies,
  type PackageSpec,
  canonicalPackageDigestLockPayload,
  CODE_ISOLATE_CRASHED,
  CODE_ISOLATE_TIMEOUT,
  CODE_LOCK_SIGNATURE_INVALID,
  CODE_PACKAGE_UNTRUSTED,
  deriveEd25519KeyId,
  generateEd25519SigningKeyPair,
  MAX_YAML_NODES,
  parseMarkdownFrontmatter,
  parseTrustedPublicKeys,
  parseYaml,
  readConfigFile,
  resolveDomainConfig,
  resolveSafeDomainAssetPath,
  resolveWorkspaceDomain,
  signPackageDigestLock,
  verifyPackageDigestLockSignature,
  createWorkerIsolatedKitDefinition,
  KernelSupervisor,
  type DomainActorScopeSeed,
  type DomainAgentDefSeed,
  type DomainBudgetScopeSeed,
  type DomainDefectDefinitionSeed,
  type DomainGrantSeed,
  type DomainPolicyRuleSeed,
  type DomainStandingSealSeed,
  type DomainTrialCaseSeed,
  type DomainTrialSuiteSeed,
  type DomainVersionedModelRouteSeed,
  type DomainVersionedRuleTableSeed,
  type DomainVersionedSkillSeed,
  type GeneratedSigningKeyPair,
  type KernelSupervisorOptions,
  type PackageDigestLockSignature,
  type ReloadOutcome,
  type SupervisedWorkspaceHandle,
  type WorkerKitIsolateOptions,
  type ParsedMarkdownDocument,
  type ParseYamlOptions,
  type ResolvedDomainBundle,
  type ResolvedDomainSeeds,
  type ResolvedWorkspaceDomain,
};

export const CODE_DOMAIN_FILE_NOT_IN_LOCK = 'DOMAIN_FILE_NOT_IN_LOCK' as const;
export const CODE_DOMAIN_FILE_DIGEST_MISMATCH = 'DOMAIN_FILE_DIGEST_MISMATCH' as const;

export interface PackageDigestLock {
  readonly packages: Readonly<Record<string, string>>;
  /** Optional SHA-256 digests of local declarative domain asset files (relative to workspaceDir). */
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
 * Computes deterministic `sha256:<64 hex>` digests for local declarative domain files residing
 * inside `workspaceDir` (files belonging to npm-installed packs are covered by `packages`).
 */
export function computeLocalDomainFileDigests(
  workspaceDir: string,
  files: readonly string[]
): Readonly<Record<string, string>> {
  const realWs = realpathSync(resolve(workspaceDir));
  const pairs: Array<[string, string]> = [];
  for (const fullPath of files) {
    const realFile = realpathSync(resolve(fullPath));
    if (!isInsideDir(realWs, realFile)) continue;
    const rel = relative(realWs, realFile).split('\\').join('/');
    if (rel === 'node_modules' || rel.startsWith('node_modules/')) continue;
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
 * but not the file that chooses among them would let that file change unnoticed.
 */
export function collectWorkspaceDomainLockFiles(
  workspaceDir: string,
  workspace: WorkspaceConfig,
  packs: readonly LoadedWorkspacePackManifest[],
  resolvedFiles: readonly string[]
): readonly string[] {
  const out = new Set<string>(resolvedFiles);
  const configFile = locateWorkspaceConfigFile(workspaceDir);
  if (workspace.domain || existsSync(configFile)) {
    out.add(configFile);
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
  /** Extra optional driver ports to include if bound in the profile (e.g. `['identity']`). */
  readonly extraPorts?: readonly string[];
}

/**
 * Computes the deterministic `PackageDigestLock` covering every kit, selected driver, contract
 * dependency, and pack connector of a workspace, without importing any code.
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

  const kitManifests: KitManifest[] = [];
  for (const spec of ws.kits) {
    const manifestPath = resolvePackagePath(spec, 'kit.json', wsDir, fallbackDirs);
    const manifest = readJsonFile<KitManifest>(manifestPath);
    assertSpecVersion(spec, manifest.version, 'Kit');
    const entry = resolvePackageEntry(spec, wsDir, fallbackDirs, 'Kit');
    const pkgDir = dirname(manifestPath);
    entries.set(`${parsePackageSpec(spec).name}@${manifest.version}`, computePackageDigest(pkgDir, entry));
    recordContractDeps(pkgDir);
    kitManifests.push(manifest);
  }

  const loadedPacks = loadWorkspacePackManifests(wsDir, ws.packs, fallbackDirs);
  const selectedDrivers = selectNeededDriverPorts({
    profile,
    level: ws.level,
    levelPolicy: options.levelPolicy,
    kits: kitManifests,
    bindingOverrides: ws.bindingOverrides,
    ...(ws.observe ? { observe: ws.observe } : {}),
    ...(options.extraPorts ? { extraPorts: options.extraPorts } : {}),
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
    }
  }

  const resolvedDomain = resolveWorkspaceDomain({
    workspaceDir: wsDir,
    workspace: ws,
    packs: loadedPacks,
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

