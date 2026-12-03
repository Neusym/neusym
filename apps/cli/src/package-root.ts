import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Where the `neusym` bins resolve the packages a workspace does not install itself (`fallbackRoot`):
// @neusym/cli's own package folder, found by its package.json rather than by counting folders up from
// the built file, so it is right in a checkout (apps/cli), installed (node_modules/@neusym/cli, also
// nested under another package or in a pnpm store), and whatever depth the build puts the file at.
// Resolving from the package folder also reaches the CLI's own nested node_modules, where a package
// manager puts the CLI's dependencies when their versions clash with the project's.

/**
 * The folder of the package named `packageName` that holds the file `fromFile`: the nearest folder
 * above it whose package.json names that package. Throws when no folder above it does.
 */
export function findPackageRoot(fromFile: string, packageName: string): string {
  const start = resolve(fromFile);
  for (let dir = dirname(start); ; dir = dirname(dir)) {
    const pkgPath = join(dir, 'package.json');
    if (existsSync(pkgPath) && packageNameAt(pkgPath) === packageName) return dir;
    if (dirname(dir) === dir) {
      throw new Error(`"${start}" is in no package named "${packageName}".`);
    }
  }
}

/** The `name` a package.json declares, or undefined (a folder's own package.json, a `dist/package.json` with only `type`). */
function packageNameAt(pkgPath: string): string | undefined {
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { name?: unknown };
    return typeof pkg.name === 'string' ? pkg.name : undefined;
  } catch {
    // A package.json that does not parse names no package.
    return undefined;
  }
}

/**
 * The fallback root the `neusym` bins (@neusym/cli's and the unscoped `neusym` package's) pass to
 * `runCli`: @neusym/cli's package folder, wherever it is installed.
 */
export function defaultFallbackRoot(): string {
  return findPackageRoot(fileURLToPath(import.meta.url), '@neusym/cli');
}
