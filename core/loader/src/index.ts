import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  mergeContractBundles,
  orderDriversByDependencies,
  type BoundDriverEntry,
  type ContractSource,
  type MergedContracts,
} from '@neusym/kernel';
import {
  compareWorkspaceLevel,
  sha256Hex,
  stableJson,
  validateConfig,
  validateConfigSchemaDefaults,
  type AuthorityLevel,
  type Clock,
  type CompositionRule,
  type ConnectorDefinition,
  type ContractBundle,
  type ConnectorManifest,
  type DriverCreateEnv,
  type DriverDefinition,
  type DriverInstance,
  type DriverManifest,
  type EventContract,
  type ExtensionPointContract,
  type IdGenerator,
  type KitDefinition,
  type KitManifest,
  type LevelPolicy,
  type ObserveSettings,
  type PackManifest,
  type PortContract,
  type ProfileBinding,
  type ProfileManifest,
  type WorkspaceConfig,
  type WorkspaceLevel,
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
  startSecretRefresh,
  type DriverSecretSet,
  type LeasedDriverSecret,
  type RefreshingVault,
} from './secret-refresh.js';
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

export {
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

export function readJsonFile<T>(filePath: string): T {
  return JSON.parse(readFileSync(filePath, 'utf8')) as T;
}

const WORKSPACE_CONFIG_FILENAMES = ['workspace.json', 'workspace.yaml', 'workspace.yml'] as const;

/**
 * Locates the workspace configuration file in `workspaceDir` (`workspace.json`, `workspace.yaml`,
 * or `workspace.yml`), refusing ambiguous directories that contain more than one.
 */
export function locateWorkspaceConfigFile(workspaceDir: string): string {
  const found = WORKSPACE_CONFIG_FILENAMES.map((name) => join(workspaceDir, name)).filter((p) =>
    existsSync(p)
  );
  if (found.length > 1) {
    throw new Error(
      `Workspace directory "${workspaceDir}" contains multiple workspace config files (${found.map((p) => basename(p)).join(', ')}); keep only one.`
    );
  }
  return found[0] ?? join(workspaceDir, 'workspace.json');
}

export function loadWorkspaceConfig(workspaceDir: string): WorkspaceConfig {
  return readConfigFile<WorkspaceConfig>(locateWorkspaceConfigFile(workspaceDir));
}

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

export function loadKitManifest(kitDir: string): KitManifest {
  return readJsonFile<KitManifest>(join(kitDir, 'kit.json'));
}

export function loadDriverManifest(driverDir: string): DriverManifest {
  return readJsonFile<DriverManifest>(join(driverDir, 'driver.json'));
}

export interface PackageSpec {
  readonly name: string;
  /** The requested version or range (`0.1.0`, `^1.2.0`, `~1.2.0`, `*`), when the spec carries one. */
  readonly version?: string;
}

/**
 * Splits a scoped or unscoped package specifier into name and requested version:
 * - `@neusym/kit-intake@0.1.0` -> `{ name: '@neusym/kit-intake', version: '0.1.0' }`
 * - `@acme/custom-kit@^1.0.0` -> `{ name: '@acme/custom-kit', version: '^1.0.0' }`
 * - `my-kit` -> `{ name: 'my-kit' }`
 */
export function parsePackageSpec(spec: string): PackageSpec {
  const trimmed = spec.trim();
  const searchFrom = trimmed.startsWith('@') ? trimmed.indexOf('/') + 1 : 0;
  const atVersion = searchFrom > 0 || !trimmed.startsWith('@') ? trimmed.indexOf('@', searchFrom) : -1;
  if (atVersion <= 0) return { name: trimmed };
  const version = trimmed.slice(atVersion + 1).trim();
  return version.length > 0 ? { name: trimmed.slice(0, atVersion), version } : { name: trimmed.slice(0, atVersion) };
}

/** Strips an optional `@version` suffix from a package specifier (see `parsePackageSpec`). */
export function parsePackageName(spec: string): string {
  return parsePackageSpec(spec).name;
}

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

interface ParsedVersion {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: boolean;
}

/** A version with its `+build` metadata removed, which SemVer says takes no part in precedence. */
function withoutBuildMetadata(version: string): string {
  return version.trim().replace(/\+[0-9A-Za-z.-]+$/, '');
}

function parseSemver(version: string): ParsedVersion | undefined {
  const m = SEMVER_RE.exec(version.trim());
  if (!m) return undefined;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), prerelease: m[4] !== undefined };
}

function compareVersions(a: ParsedVersion, b: ParsedVersion): number {
  return a.major - b.major || a.minor - b.minor || a.patch - b.patch;
}

/**
 * Whether `version` satisfies `range`. Supports what workspace specs use: an exact version,
 * `^x.y.z`, `~x.y.z` and `*` (pre-release versions match only exactly). Any other range syntax
 * throws instead of being guessed at.
 */
export function versionSatisfies(version: string, range: string): boolean {
  const r = range.trim();
  if (r === '*' || r === 'x' || r === 'latest') return true;
  const op = r.startsWith('^') || r.startsWith('~') ? r[0] : '';
  const baseText = op ? r.slice(1).trim() : r.replace(/^=/, '').trim();
  const base = parseSemver(baseText);
  if (!base) {
    throw new Error(`Unsupported version range "${range}" (use an exact version, ^x.y.z, ~x.y.z or *).`);
  }
  const actual = parseSemver(version);
  if (!actual) return false;
  // Exact matches ignore SemVer build metadata (`1.2.3+build.5` is 1.2.3, review #28).
  if (!op || base.prerelease || actual.prerelease) return withoutBuildMetadata(version) === withoutBuildMetadata(baseText);
  if (compareVersions(actual, base) < 0) return false;
  if (op === '~') return actual.major === base.major && actual.minor === base.minor;
  // Caret: the left-most non-zero part must not change.
  if (base.major > 0) return actual.major === base.major;
  if (base.minor > 0) return actual.major === 0 && actual.minor === base.minor;
  return actual.major === 0 && actual.minor === 0 && actual.patch === base.patch;
}

/**
 * Throws when a spec asks for a version the resolved package does not have. Without this check
 * `@neusym/kit-x@9.0.0` would silently load whatever version is installed.
 */
export function assertSpecVersion(spec: string, actualVersion: string | undefined, what: string): void {
  const { name, version } = parsePackageSpec(spec);
  if (version === undefined) return;
  if (actualVersion === undefined) {
    throw new Error(`${what} package "${name}" declares no version, but the workspace asks for "${version}".`);
  }
  if (!versionSatisfies(actualVersion, version)) {
    throw new Error(
      `${what} package "${name}" is version ${actualVersion}, but the workspace asks for "${version}".`
    );
  }
}

/**
 * Resolves a package (or package subpath such as `kit.json` / `driver.json`) by package name
 * using Node's module resolution, checking `fromDir` first and optional fallback roots second.
 */
export function resolvePackagePath(
  spec: string,
  subpath: string | undefined,
  fromDir: string,
  fallbackDirs: readonly string[] = []
): string {
  const pkgName = parsePackageName(spec);
  const request = subpath ? `${pkgName}/${subpath}` : pkgName;
  const searchDirs = [resolve(fromDir), ...fallbackDirs.map((d) => resolve(d))];
  let lastErr: unknown;

  for (const dir of searchDirs) {
    try {
      const req = createRequire(join(dir, '__neusym_resolve__.cjs'));
      return req.resolve(request);
    } catch (err) {
      lastErr = err;
    }
  }

  const detail = lastErr instanceof Error ? lastErr.message : String(lastErr);
  throw new Error(`Could not resolve package "${request}" from "${fromDir}": ${detail}`);
}

/**
 * Resolves a package's runnable entry point (its `"."` export). A manifest-only scaffold, or a
 * package whose build output is missing, has none: planning must refuse it rather than let boot
 * fail later.
 */
export function resolvePackageEntry(
  spec: string,
  fromDir: string,
  fallbackDirs: readonly string[] = [],
  what = 'Package'
): string {
  try {
    return resolvePackagePath(spec, undefined, fromDir, fallbackDirs);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `${what} package "${parsePackageName(spec)}" has no runnable entry point (no "." export, or it is not built), so it cannot be loaded. ${detail}`
    );
  }
}

export function loadKitManifestByPackage(
  spec: string,
  fromDir: string,
  fallbackDirs: readonly string[] = []
): KitManifest {
  const manifest = readJsonFile<KitManifest>(resolvePackagePath(spec, 'kit.json', fromDir, fallbackDirs));
  assertSpecVersion(spec, manifest.version, 'Kit');
  return manifest;
}

export function loadDriverManifestByPackage(
  spec: string,
  fromDir: string,
  fallbackDirs: readonly string[] = []
): DriverManifest {
  const manifest = readJsonFile<DriverManifest>(resolvePackagePath(spec, 'driver.json', fromDir, fallbackDirs));
  assertSpecVersion(spec, manifest.version, 'Driver');
  return manifest;
}

export function loadProfileBySpec(
  profileSpec: string,
  fromDir: string,
  fallbackDirs: readonly string[] = []
): ProfileManifest {
  if (profileSpec.startsWith('./') || profileSpec.startsWith('../') || profileSpec.startsWith('/')) {
    return readConfigFile<ProfileManifest>(resolve(fromDir, profileSpec));
  }
  if (profileSpec.startsWith('@') || profileSpec.includes('/')) {
    const manifest = readJsonFile<ProfileManifest>(
      resolvePackagePath(profileSpec, undefined, fromDir, fallbackDirs)
    );
    assertSpecVersion(profileSpec, manifest.version, 'Profile');
    return manifest;
  }
  try {
    return readJsonFile<ProfileManifest>(
      resolvePackagePath('@neusym/profiles', profileSpec, fromDir, fallbackDirs)
    );
  } catch (ossErr) {
    try {
      return readJsonFile<ProfileManifest>(
        resolvePackagePath('@neusym/profiles-ee', profileSpec, fromDir, fallbackDirs)
      );
    } catch {
      throw ossErr;
    }
  }
}

/** Backwards-compatible file-based profile loader when given a repo root directly. */
export function loadProfileManifest(repoRoot: string, profileId: string): ProfileManifest {
  const direct = join(repoRoot, 'profiles', `${profileId}.profile.json`);
  if (existsSync(direct)) return readJsonFile<ProfileManifest>(direct);
  const eeDirect = join(repoRoot, 'profiles-ee', `${profileId}.profile.json`);
  if (existsSync(eeDirect)) return readJsonFile<ProfileManifest>(eeDirect);
  return loadProfileBySpec(profileId, repoRoot);
}

interface ContractJsonFile {
  port?: string;
  kind: string;
  audience?: 'kits' | 'host';
  capabilities?: readonly string[];
  members?: readonly string[];
  readMembers?: readonly string[];
  hostMembers?: readonly string[];
  tenantBinding?: PortContract['tenantBinding'];
  rules?: readonly string[];
  description?: string;
  points?: readonly ExtensionPointContract[];
  events?: readonly EventContract[];
}

/**
 * The contract checks started under each shared verified set, keyed by `contract.json` path. Kits
 * load in parallel over one set: a second loader must wait for a check already running (and fail
 * with it), never take the path as verified while the check is still pending or after it failed.
 */
const contractChecks = new WeakMap<Set<string>, Map<string, Promise<void>>>();

async function verifyContractPackage(
  depName: string,
  fromPkgDir: string,
  verifyPackage: VerifyPackageFn | undefined,
  seen: Set<string>
): Promise<{ contractPath: string; contractDir: string } | undefined> {
  let contractPath: string;
  try {
    contractPath = resolvePackagePath(depName, 'contract.json', fromPkgDir);
  } catch {
    return undefined;
  }
  const contractDir = dirname(contractPath);
  if (verifyPackage && !seen.has(contractPath)) {
    let checks = contractChecks.get(seen);
    if (!checks) {
      checks = new Map();
      contractChecks.set(seen, checks);
    }
    let check = checks.get(contractPath);
    if (!check) {
      check = (async () => {
        const pkgPath = join(contractDir, 'package.json');
        const pkg = existsSync(pkgPath)
          ? readJsonFile<{ name?: string; version?: string }>(pkgPath)
          : {};
        let entryPath: string;
        try {
          entryPath = resolvePackageEntry(depName, fromPkgDir, [], 'Contract');
        } catch {
          entryPath = contractPath;
        }
        await runPackageVerification(verifyPackage, {
          kind: 'contract',
          packageName: pkg.name ?? depName,
          version: pkg.version ?? '0.0.0',
          digest: computePackageDigest(contractDir, entryPath),
          entryPath,
        });
        // Only a check that passed marks the contract verified. A failed one stays in `checks`, so
        // every later loader of this boot is refused the same way.
        seen.add(contractPath);
      })();
      checks.set(contractPath, check);
    }
    await check;
  }
  return { contractPath, contractDir };
}

/**
 * Verifies every direct dependency of `pkgDir` that exports `contract.json`, using `seen`
 * (resolved `contract.json` paths) so each contract package is checked once per boot.
 */
export async function verifyContractDependencies(
  pkgDir: string,
  verifyPackage: VerifyPackageFn | undefined,
  seen: Set<string> = new Set()
): Promise<void> {
  if (!verifyPackage) return;
  const pkgPath = join(pkgDir, 'package.json');
  if (!existsSync(pkgPath)) return;
  const pkg = readJsonFile<{ dependencies?: Record<string, string> }>(pkgPath);
  for (const dep of Object.keys(pkg.dependencies ?? {})) {
    await verifyContractPackage(dep, pkgDir, verifyPackage, seen);
  }
}

/**
 * The contract one package dependency names, or `undefined` when the dependency is not a contract
 * package (it exports no `contract.json`). A port contract that declares composition rules gets them
 * from its package's code (`CONTRACT_RULES`); a contract that declares rules it cannot supply is refused.
 */
async function readContractPackage(
  depName: string,
  fromPkgDir: string,
  verifyPackage?: VerifyPackageFn,
  verifiedContracts?: Set<string>
): Promise<{ path: string; source: ContractSource } | undefined> {
  const verified = await verifyContractPackage(
    depName,
    fromPkgDir,
    verifyPackage,
    verifiedContracts ?? new Set<string>()
  );
  if (!verified) return undefined;
  const { contractPath } = verified;
  const cj = readJsonFile<ContractJsonFile>(contractPath);
  const ports: PortContract[] = [];
  if (cj.port && (cj.kind === 'driver' || cj.kind === 'kit')) {
    const declared = [...(cj.rules ?? [])].sort();
    let rules: readonly CompositionRule[] = [];
    if (declared.length > 0) {
      const entry = resolvePackageEntry(depName, fromPkgDir, [], 'Contract');
      const mod = (await import(pathToFileURL(entry).href)) as { CONTRACT_RULES?: readonly CompositionRule[] };
      rules = mod.CONTRACT_RULES ?? [];
      const exported = rules.map((r) => r.id).sort();
      if (stableJson(exported) !== stableJson(declared)) {
        throw new Error(
          `Contract package "${depName}" declares rules [${declared.join(', ')}] but exports [${exported.join(', ')}] as CONTRACT_RULES.`
        );
      }
    }
    ports.push({
      port: cj.port,
      kind: cj.kind,
      ...(cj.audience !== undefined ? { audience: cj.audience } : {}),
      capabilities: cj.capabilities ?? [],
      ...(cj.members !== undefined ? { members: cj.members } : {}),
      ...(cj.readMembers !== undefined ? { readMembers: cj.readMembers } : {}),
      ...(cj.hostMembers !== undefined ? { hostMembers: cj.hostMembers } : {}),
      ...(cj.tenantBinding !== undefined ? { tenantBinding: cj.tenantBinding } : {}),
      ...(rules.length > 0 ? { rules } : {}),
      ...(cj.description !== undefined ? { description: cj.description } : {}),
    });
  }
  return {
    path: contractPath,
    source: { source: depName, bundle: { ports, points: cj.points ?? [], events: cj.events ?? [] } },
  };
}

/** The contracts the contract packages `pkgDir` depends on define, each package once. */
async function dependencyContractSources(
  pkgDir: string,
  verifyPackage: VerifyPackageFn | undefined,
  verifiedContracts: Set<string>
): Promise<ContractSource[]> {
  const pkgJsonPath = join(pkgDir, 'package.json');
  if (!existsSync(pkgJsonPath)) return [];
  const pkg = readJsonFile<{ dependencies?: Record<string, string> }>(pkgJsonPath);
  const sources: ContractSource[] = [];
  const seenPaths = new Set<string>();
  for (const dep of Object.keys(pkg.dependencies ?? {})) {
    const found = await readContractPackage(dep, pkgDir, verifyPackage, verifiedContracts);
    if (!found || seenPaths.has(found.path)) continue;
    seenPaths.add(found.path);
    sources.push(found.source);
  }
  return sources;
}

/**
 * Checks the contracts a kit or driver carries in its code (`contracts`, `contract`) against the
 * `contract.json` of the contract packages it depends on. `neusym plan` reads those files; boot merges
 * what the code carries. Every port, point and event the code carries must be one a contract package it
 * depends on defines, the same way (by the merge's own rules), or boot would enforce a contract plan
 * never showed: a port without its `hostMembers`, a point without `requiresAuthority`.
 */
async function assertCarriedContractsMatch(
  kind: 'Kit' | 'Driver',
  spec: string,
  pkgDir: string,
  carried: ContractBundle | undefined,
  options: LoadPackageOptions
): Promise<void> {
  const carriedCount = (carried?.ports?.length ?? 0) + (carried?.points?.length ?? 0) + (carried?.events?.length ?? 0);
  if (!carried || carriedCount === 0) return;
  const refuse = (detail: string): Error =>
    Object.assign(
      new Error(`${kind} package "${spec}" carries contracts its contract packages do not define that way: ${detail}`),
      { code: CODE_PACKAGE_CONTRACT_MISMATCH, spec }
    );
  const sources = await dependencyContractSources(pkgDir, options.verifyPackage, options.verifiedContracts ?? new Set());
  const onDisk = mergeContractBundles(sources);
  try {
    mergeContractBundles([...sources, { source: `${kind.toLowerCase()}:${spec}`, bundle: carried }]);
  } catch (err) {
    throw refuse(err instanceof Error ? err.message : String(err));
  }
  const undefinedOnDisk = [
    ...(carried.ports ?? []).filter((pc) => !onDisk.portContracts.has(pc.port)).map((pc) => `port "${pc.port}"`),
    ...(carried.points ?? []).filter((pt) => !onDisk.points.has(pt.point)).map((pt) => `point "${pt.point}"`),
    ...(carried.events ?? []).filter((ev) => !onDisk.events.has(ev.type)).map((ev) => `event "${ev.type}"`),
  ];
  if (undefinedOnDisk.length > 0) {
    throw refuse(`${undefinedOnDisk.join(', ')} ${undefinedOnDisk.length === 1 ? 'is' : 'are'} in no contract.json of a package it depends on.`);
  }
}

export interface LoadWorkspaceContractsOptions {
  /** Kit package specs, as `workspace.json` lists them. */
  kitSpecs: readonly string[];
  /** Driver package specs (the selected profile bindings). */
  driverSpecs: readonly string[];
  fromDir: string;
  fallbackDirs?: readonly string[];
  /** Optional pre-import verifier invoked on every contract package before any code runs. */
  verifyPackage?: VerifyPackageFn;
}

/**
 * The contracts (ports, extension points, events) of a workspace, read from the contract packages
 * its kits and drivers declare as dependencies: no central registry and no naming convention, so a
 * third-party kit brings its own points and events in its own contract package. Merged by the same
 * rules the kernel uses at boot (`mergeContractBundles`): two different definitions of one port,
 * point or event are refused.
 */
export async function loadWorkspaceContracts(options: LoadWorkspaceContractsOptions): Promise<MergedContracts> {
  const fallbackDirs = options.fallbackDirs ?? [];
  const sources: ContractSource[] = [];
  const seen = new Set<string>();
  const verifiedContracts = new Set<string>();
  const visit = async (spec: string, manifest: 'kit.json' | 'driver.json'): Promise<void> => {
    const pkgDir = dirname(resolvePackagePath(spec, manifest, options.fromDir, fallbackDirs));
    const pkg = readJsonFile<{ dependencies?: Record<string, string> }>(join(pkgDir, 'package.json'));
    for (const dep of Object.keys(pkg.dependencies ?? {})) {
      const found = await readContractPackage(dep, pkgDir, options.verifyPackage, verifiedContracts);
      if (!found || seen.has(found.path)) continue;
      seen.add(found.path);
      sources.push(found.source);
    }
  };
  for (const spec of options.kitSpecs) await visit(spec, 'kit.json');
  for (const spec of options.driverSpecs) await visit(spec, 'driver.json');
  return mergeContractBundles(sources);
}

export const CODE_PACKAGE_SYMLINK_FORBIDDEN = 'PACKAGE_SYMLINK_FORBIDDEN' as const;
export const CODE_PACKAGE_UNSUPPORTED_FILE_TYPE = 'PACKAGE_UNSUPPORTED_FILE_TYPE' as const;
export const CODE_PACKAGE_ENTRY_OUTSIDE = 'PACKAGE_ENTRY_OUTSIDE' as const;
export const CODE_PACKAGE_MANIFEST_MISMATCH = 'PACKAGE_MANIFEST_MISMATCH' as const;
export const CODE_PACKAGE_CONTRACT_MISMATCH = 'PACKAGE_CONTRACT_MISMATCH' as const;
export const CODE_PACKAGE_NOT_IN_LOCK = 'PACKAGE_NOT_IN_LOCK' as const;
export const CODE_PACKAGE_DIGEST_MISMATCH = 'PACKAGE_DIGEST_MISMATCH' as const;
export const CODE_DOMAIN_FILE_NOT_IN_LOCK = 'DOMAIN_FILE_NOT_IN_LOCK' as const;
export const CODE_DOMAIN_FILE_DIGEST_MISMATCH = 'DOMAIN_FILE_DIGEST_MISMATCH' as const;

export interface PackageVerificationInput {
  readonly kind: 'kit' | 'driver' | 'connector' | 'contract' | 'pack';
  readonly packageName: string;
  readonly version: string;
  /** Deterministic `sha256:<64 hex>` digest computed from package files BEFORE dynamic `import()`. */
  readonly digest: string;
  readonly entryPath: string;
}

export interface PackageVerificationVerdict {
  readonly allowed: boolean;
  readonly code?: string;
  readonly reason?: string;
}

export type VerifyPackageFn = (
  pkg: PackageVerificationInput
) => Promise<PackageVerificationVerdict> | PackageVerificationVerdict;

/** Every verifier must allow. Returns the first denial. `undefined` when none is given. */
export function composePackageVerifiers(
  ...verifiers: readonly (VerifyPackageFn | undefined)[]
): VerifyPackageFn | undefined {
  const active = verifiers.filter((v): v is VerifyPackageFn => typeof v === 'function');
  if (active.length === 0) return undefined;
  if (active.length === 1) return active[0];
  return async (pkg) => {
    for (const verify of active) {
      const verdict = await verify(pkg);
      if (!verdict.allowed) return verdict;
    }
    return { allowed: true };
  };
}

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

export interface LoadPackageOptions {
  /** Optional pre-import supply-chain/integrity verifier; rejecting blocks `import()` before code runs. */
  readonly verifyPackage?: VerifyPackageFn;
  /**
   * Shared set of verified `contract.json` paths so each contract is verified once per boot. A path
   * joins it only after its check passed; loaders sharing the set wait on a check in progress.
   */
  readonly verifiedContracts?: Set<string>;
  /** Explicit execution isolation mode for a kit (`'inproc'` default or `'worker'` thread isolate). */
  readonly isolationMode?: 'inproc' | 'worker';
  /** Per-kit isolation map from `workspace.json#isolation`, keyed by kit manifest `id`. */
  readonly isolation?: Readonly<Record<string, 'inproc' | 'worker'>>;
  /** Optional resource and RPC timeout limits forwarded when `worker` isolation is selected. */
  readonly isolateOptions?: Omit<WorkerKitIsolateOptions, 'contracts'>;
}

const PACKAGE_DIGEST_SKIP_DIRS = new Set(['node_modules', '.git']);

/**
 * Computes a deterministic `sha256:<64 hex>` digest over every regular file inside a resolved
 * package folder (skipping only `node_modules` and `.git`) BEFORE any code is imported.
 * Refuses any symlink (`PACKAGE_SYMLINK_FORBIDDEN`), special file (`PACKAGE_UNSUPPORTED_FILE_TYPE`),
 * or entry file outside the package directory (`PACKAGE_ENTRY_OUTSIDE`).
 */
export function computePackageDigest(packageDir: string, entryPath: string): string {
  const rawRoot = resolve(packageDir);
  if (!existsSync(rawRoot) || !statSync(rawRoot).isDirectory()) {
    throw Object.assign(
      new Error(`Package directory "${packageDir}" does not exist or is not a directory.`),
      { code: CODE_PACKAGE_ENTRY_OUTSIDE, path: rawRoot }
    );
  }
  const root = realpathSync(rawRoot);
  const resolvedEntry = resolve(entryPath);
  const files: Array<{ rel: string; full: string }> = [];
  const seen = new Set<string>();

  const walk = (dir: string): void => {
    for (const dirent of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, dirent.name);
      if (dirent.isSymbolicLink()) {
        throw Object.assign(
          new Error(`Symlink "${full}" is forbidden inside a verified package.`),
          { code: CODE_PACKAGE_SYMLINK_FORBIDDEN, path: full }
        );
      }
      if (dirent.isDirectory()) {
        if (PACKAGE_DIGEST_SKIP_DIRS.has(dirent.name)) continue;
        walk(full);
      } else if (dirent.isFile()) {
        if (seen.has(full)) continue;
        seen.add(full);
        const rel = relative(root, full).split('\\').join('/');
        files.push({ rel, full });
      } else {
        throw Object.assign(
          new Error(`Unsupported file type at "${full}" inside a verified package.`),
          { code: CODE_PACKAGE_UNSUPPORTED_FILE_TYPE, path: full }
        );
      }
    }
  };

  walk(root);

  let entryStat;
  try {
    entryStat = lstatSync(resolvedEntry);
  } catch {
    throw Object.assign(
      new Error(`Package entry "${entryPath}" does not exist.`),
      { code: CODE_PACKAGE_ENTRY_OUTSIDE, path: resolvedEntry }
    );
  }
  if (entryStat.isSymbolicLink() || !entryStat.isFile()) {
    throw Object.assign(
      new Error(`Package entry "${entryPath}" must be a regular file and must not be a symlink.`),
      { code: CODE_PACKAGE_ENTRY_OUTSIDE, path: resolvedEntry }
    );
  }
  const canonicalEntry = join(realpathSync(dirname(resolvedEntry)), basename(resolvedEntry));
  if (!seen.has(canonicalEntry)) {
    throw Object.assign(
      new Error(`Package entry "${entryPath}" is outside package directory "${packageDir}".`),
      { code: CODE_PACKAGE_ENTRY_OUTSIDE, path: resolvedEntry }
    );
  }

  files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  const lines = files.map((f) => `${f.rel}\u0000${sha256Hex(readFileSync(f.full).toString('base64'))}`);
  return `sha256:${sha256Hex(lines.join('\n'))}`;
}

async function runPackageVerification(
  verifyPackage: VerifyPackageFn | undefined,
  input: PackageVerificationInput
): Promise<void> {
  if (!verifyPackage) return;
  const verdict = await verifyPackage(input);
  if (!verdict.allowed) {
    throw Object.assign(
      new Error(
        verdict.reason ??
          `Package "${input.packageName}@${input.version}" (${input.kind}) refused by supply-chain verification.`
      ),
      { code: verdict.code ?? 'PACKAGE_INSTALL_DENIED', packageName: input.packageName, version: input.version }
    );
  }
}

function assertManifestParity(
  kind: 'Kit' | 'Driver' | 'Connector',
  spec: string,
  jsonManifest: unknown,
  exportedManifest: unknown
): void {
  if (stableJson(exportedManifest) !== stableJson(jsonManifest)) {
    throw Object.assign(
      new Error(
        `${kind} package "${spec}" exported manifest does not match its JSON manifest on disk.`
      ),
      { code: CODE_PACKAGE_MANIFEST_MISMATCH, spec }
    );
  }
}

export async function loadKitDefinition(
  spec: string,
  fromDir: string,
  fallbackDirs: readonly string[] = [],
  options: LoadPackageOptions = {}
): Promise<KitDefinition> {
  // Always read the JSON manifest and verify before importing so untrusted or mismatched code never executes.
  const manifestPath = resolvePackagePath(spec, 'kit.json', fromDir, fallbackDirs);
  const manifest = readJsonFile<KitManifest>(manifestPath);
  assertSpecVersion(spec, manifest.version, 'Kit');
  const entry = resolvePackageEntry(spec, fromDir, fallbackDirs, 'Kit');
  const pkgDir = dirname(manifestPath);
  const verifiedContracts = options.verifiedContracts ?? new Set<string>();
  if (options.verifyPackage) {
    await verifyContractDependencies(pkgDir, options.verifyPackage, verifiedContracts);
    await runPackageVerification(options.verifyPackage, {
      kind: 'kit',
      packageName: parsePackageSpec(spec).name,
      version: manifest.version,
      digest: computePackageDigest(pkgDir, entry),
      entryPath: entry,
    });
  }
  const effectiveIsolation = options.isolationMode ?? options.isolation?.[manifest.id] ?? 'inproc';
  if (effectiveIsolation === 'worker') {
    const contractSources = await dependencyContractSources(pkgDir, options.verifyPackage, verifiedContracts);
    const merged = mergeContractBundles(contractSources);
    return createWorkerIsolatedKitDefinition(entry, manifest, {
      ...options.isolateOptions,
      contracts: {
        ports: [...merged.portContracts.values()],
        points: [...merged.points.values()],
        events: [...merged.events.values()],
      },
    });
  }
  const mod = (await import(pathToFileURL(entry).href)) as { default?: unknown };
  const def = mod.default as Partial<KitDefinition> | undefined;
  if (!def || typeof def !== 'object' || !def.manifest || typeof def.create !== 'function') {
    throw new Error(`Kit package "${spec}" must default-export a KitDefinition ({ manifest, create }).`);
  }
  assertSpecVersion(spec, def.manifest.version, 'Kit');
  assertManifestParity('Kit', spec, manifest, def.manifest);
  await assertCarriedContractsMatch('Kit', spec, pkgDir, def.contracts, { ...options, verifiedContracts });
  return def as KitDefinition;
}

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
    await verifyContractDependencies(pkgDir, options.verifyPackage, options.verifiedContracts ?? new Set());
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

function isInsideDir(parentDir: string, childPath: string): boolean {
  const rel = relative(parentDir, childPath);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function locateConnectorManifestPath(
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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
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
    const runtime: Record<string, unknown> = {
      workspaceDir: wsDir,
      ...(options.connectorRuntimeOverrides?.[conn.manifest.id] ?? {}),
    };
    const created = await def.create(conn.config, runtime);
    items.push(...created);
  }

  return items;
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

/** Config keys in driver manifests that hold filesystem paths relative to the workspace directory. */
const DRIVER_PATH_CONFIG_KEYS: readonly string[] = ['path', 'file', 'rootDir', 'sessionRootDir'];

function resolveDriverConfigPaths(
  config: Record<string, unknown>,
  baseDir: string | undefined
): Record<string, unknown> {
  if (!baseDir) return config;
  let changed = false;
  const out: Record<string, unknown> = { ...config };
  for (const key of DRIVER_PATH_CONFIG_KEYS) {
    const val = out[key];
    if (typeof val === 'string' && val.length > 0 && val !== ':memory:' && !isAbsolute(val)) {
      out[key] = resolve(baseDir, val);
      changed = true;
    }
  }
  for (const arrayKey of ['allowedMountRoots', 'allowedRelaySocketDirs'] as const) {
    const rawArr = out[arrayKey];
    if (Array.isArray(rawArr)) {
      let arrChanged = false;
      const nextArr = rawArr.map((entry) => {
        if (typeof entry === 'string' && entry.length > 0 && !isAbsolute(entry)) {
          arrChanged = true;
          return resolve(baseDir, entry);
        }
        return entry;
      });
      if (arrChanged) {
        out[arrayKey] = nextArr;
        changed = true;
      }
    }
  }
  if (isPlainObject(out.workspaces)) {
    let workspacesChanged = false;
    const nextWorkspaces: Record<string, unknown> = {};
    for (const [wsName, rawSpec] of Object.entries(out.workspaces)) {
      if (!isPlainObject(rawSpec)) {
        nextWorkspaces[wsName] = rawSpec;
        continue;
      }
      let specChanged = false;
      const nextSpec: Record<string, unknown> = { ...rawSpec };
      if (typeof nextSpec.baseDir === 'string' && nextSpec.baseDir.length > 0 && !isAbsolute(nextSpec.baseDir)) {
        nextSpec.baseDir = resolve(baseDir, nextSpec.baseDir);
        specChanged = true;
      }
      if (Array.isArray(nextSpec.mounts)) {
        let mountsChanged = false;
        const nextMounts = nextSpec.mounts.map((rawMount) => {
          if (!isPlainObject(rawMount)) return rawMount;
          if (typeof rawMount.hostPath === 'string' && rawMount.hostPath.length > 0 && !isAbsolute(rawMount.hostPath)) {
            mountsChanged = true;
            return { ...rawMount, hostPath: resolve(baseDir, rawMount.hostPath) };
          }
          return rawMount;
        });
        if (mountsChanged) {
          nextSpec.mounts = nextMounts;
          specChanged = true;
        }
      }
      nextWorkspaces[wsName] = specChanged ? nextSpec : rawSpec;
      if (specChanged) workspacesChanged = true;
    }
    if (workspacesChanged) {
      out.workspaces = nextWorkspaces;
      changed = true;
    }
  }
  return changed ? out : config;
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

/**
 * Selects only the driver ports needed by a workspace (demand-driven):
 * - Always `store` and `bus` (kernel slots)
 * - Driver ports referenced by any loaded kit's `requires`, or `optional` (if bound in profile)
 * - Driver ports the workspace's packs and their connectors ask for (`packPorts`, see `workspacePackPorts`)
 * - Driver ports required by the workspace's authority level (from the level policy)
 * - `telemetry` when explicitly requested via `bindingOverrides.telemetry` or `observe.spans` (other than `'off'`)
 * - Transitive driver dependencies (`manifest.requires`)
 * - `vault` whenever any selected non-vault binding references a `vault:*` or `vault?:*` secret
 */
export function selectNeededDriverPorts(options: {
  profile: ProfileManifest;
  level: WorkspaceLevel;
  /** The level policy whose ports the workspace's level requires (for example `PLATFORM_LEVEL_POLICY`). */
  levelPolicy: LevelPolicy;
  kits: readonly KitManifest[];
  getDriverManifest: (port: string, driverSpec: string) => DriverManifest;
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
  const enqueueIfBound = (portName: string, required: boolean): void => {
    if (boundPorts.has(portName)) {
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
      enqueueIfBound(portSpec.split('@')[0]!, false);
    }
  }

  for (const kit of kits) {
    for (const portSpec of [...kit.requires, ...kit.optional, ...Object.keys(kit.needs.capabilities ?? {})]) {
      enqueueIfBound(portSpec.split('@')[0]!, false);
    }
  }

  for (const portSpec of [...(packPorts ?? []), ...(extraPorts ?? [])]) {
    enqueueIfBound(portSpec.split('@')[0]!, false);
  }

  const selected = new Map<string, DriverManifest>();
  while (queue.length > 0) {
    const port = queue.shift()!;
    if (selected.has(port)) continue;
    const merged = mergeProfileBinding(profile.bindings[port], bindingOverrides?.[port]);
    const driver = merged.driver;
    if (!driver) continue;

    const manifest = getDriverManifest(port, driver);
    selected.set(port, manifest);

    // Transitive driver dependencies
    for (const reqPortSpec of manifest.requires) {
      const reqPort = reqPortSpec.split('@')[0]!;
      if (!selected.has(reqPort) && boundPorts.has(reqPort)) {
        queue.push(reqPort);
      }
    }

    // Secret references like `vault:KEY` or `vault?:KEY` pull in `vault`
    if (port !== 'vault' && Object.values(merged.secrets).some((v) => v.startsWith('vault:') || v.startsWith('vault?:'))) {
      if (!selected.has('vault') && boundPorts.has('vault')) {
        queue.push('vault');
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
  /** Workspace root used to resolve relative filesystem paths (`path`, `file`, `rootDir`) in driver configs. */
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
      const resolvedConfig = resolveDriverConfigPaths(cfgResult.value, options.baseDir);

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

/**
 * Whether a vault lease failed only because the key is absent: the vault@1 contract's
 * VAULT_KEY_NOT_FOUND code, never a message that merely mentions "not found" or "missing" (a
 * "token missing" auth failure or an HTTP 404 from the vault endpoint still fails boot, review #23).
 */
function isVaultKeyMissing(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === 'VAULT_KEY_NOT_FOUND';
}
