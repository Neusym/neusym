import { existsSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { readJsonFile, resolvePackageEntry } from './resolve.js';
import { computePackageDigest, runPackageVerification, verifyOncePerSet, type VerifyPackageFn } from './verify.js';

// Lib packages: the plain code (`libs/<name>`, published as `@neusym/lib-<name>`) that kits, drivers
// and connectors import. A lib is no kit, driver or contract and has no manifest; its code runs inside
// the package that imports it, so it is checked with that package, before any of their code is imported.

/** The name every lib package has: `@neusym/lib-<folder under libs/>` (the rule run-check holds libs to). */
const LIB_PACKAGE_PREFIX = '@neusym/lib-';

/** Whether a dependency name is a lib package's. */
export function isLibPackageName(name: string): boolean {
  return name.startsWith(LIB_PACKAGE_PREFIX) && name.length > LIB_PACKAGE_PREFIX.length;
}

export interface LibPackage {
  readonly name: string;
  readonly version: string;
  /** The lib's package folder (its real path), which its digest covers. */
  readonly dir: string;
  /** Its runnable entry (the `"."` export), inside `dir`. */
  readonly entryPath: string;
}

interface PackageJsonDeps {
  readonly name?: string;
  readonly version?: string;
  readonly dependencies?: Readonly<Record<string, string>>;
}

/** The lib names `pkgDir`'s `package.json` lists in `dependencies` (none without a `package.json`). */
function declaredLibs(pkgDir: string): readonly string[] {
  const pkgPath = join(pkgDir, 'package.json');
  if (!existsSync(pkgPath)) return [];
  const pkg = readJsonFile<PackageJsonDeps>(pkgPath);
  return Object.keys(pkg.dependencies ?? {}).filter(isLibPackageName).sort();
}

/**
 * Finds lib `name` as the package in `fromDir` that declares it would load it: its entry by Node's
 * resolution, and its folder, the nearest one above the entry whose `package.json` names the lib.
 * A lib that cannot be found, or has no built entry, is refused: the package that imports it could
 * not run, and an unchecked stand-in must not either.
 */
function locateLib(name: string, fromDir: string): LibPackage {
  const entryPath = realpathSync(resolvePackageEntry(name, fromDir, [], 'Lib'));
  for (let dir = dirname(entryPath); ; dir = dirname(dir)) {
    const pkgPath = join(dir, 'package.json');
    if (existsSync(pkgPath)) {
      const pkg = readJsonFile<PackageJsonDeps>(pkgPath);
      if (pkg.name === name) return { name, version: pkg.version ?? '0.0.0', dir, entryPath };
    }
    if (dirname(dir) === dir) {
      throw new Error(`Lib package "${name}" (from "${fromDir}") resolves to "${entryPath}", which is in no package named "${name}".`);
    }
  }
}

/**
 * The lib packages `pkgDir` depends on, transitively (the libs a lib depends on, found from that lib),
 * each package folder once, in the order they are first reached. The same walk makes a workspace's
 * digest lock (`computeWorkspaceDigestLock`) and checks a package before its code loads
 * (`verifyLibDependencies`), so the two never disagree on which libs a package brings.
 */
export function libDependencies(pkgDir: string): readonly LibPackage[] {
  const found: LibPackage[] = [];
  const seen = new Set<string>();
  const visit = (fromDir: string): void => {
    for (const name of declaredLibs(fromDir)) {
      const lib = locateLib(name, fromDir);
      if (seen.has(lib.dir)) continue;
      seen.add(lib.dir);
      found.push(lib);
      visit(lib.dir);
    }
  };
  visit(pkgDir);
  return found;
}

/**
 * Runs `verifyPackage` (`kind: 'lib'`) on every lib package `pkgDir` depends on, transitively, before
 * the package's code is imported. `seen` is the boot's shared verified set (`verifiedContracts`), so
 * each lib is checked once however many packages use it.
 */
export async function verifyLibDependencies(
  pkgDir: string,
  verifyPackage: VerifyPackageFn | undefined,
  seen: Set<string> = new Set()
): Promise<void> {
  if (!verifyPackage) return;
  for (const lib of libDependencies(pkgDir)) {
    await verifyOncePerSet(seen, `lib:${lib.dir}`, () =>
      runPackageVerification(verifyPackage, {
        kind: 'lib',
        packageName: lib.name,
        version: lib.version,
        digest: computePackageDigest(lib.dir, lib.entryPath),
        entryPath: lib.entryPath,
      })
    );
  }
}
