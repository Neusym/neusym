import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import type { DriverManifest, KitManifest, ProfileManifest, WorkspaceConfig } from '@neusym/sdk';
import { readConfigFile } from './domain-packs.js';

// Finding packages by name, checking their versions, and reading the manifests a host plans from
// (workspace, kit, driver, profile) without running any package code.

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

/** Shared by the loader's modules (like `isPlainObject` below); not exported from the package. */
export function isInsideDir(parentDir: string, childPath: string): boolean {
  const rel = relative(parentDir, childPath);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
