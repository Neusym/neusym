import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The folder of package `name` that holds the module at `moduleUrl` (a host passes its
 * `import.meta.url`): the nearest folder above the module whose package.json names that package. A
 * package.json naming no package or another one (a build's `dist/package.json` with only `type`), or
 * one that does not parse, is passed by. In a checkout that is `apps/<app>`; installed, it is
 * `node_modules/@neusym/<app>`, however deep that sits (a project's node_modules, nested under the
 * package that depends on it, a global prefix, the npx cache, a pnpm store).
 *
 * As a host's fallback root for package resolution it reaches what the host's own imports reach:
 * Node walks up from it through the package's own `node_modules` (dependencies a package manager
 * nested under it, as a global install does, or when their versions clash with the project's) and
 * every `node_modules` folder above (hoisted ones; in a checkout, the repository's). A fixed
 * `../../../..` from `dist/src` reaches the checkout's root but, installed, lands on the
 * node_modules folder that holds `@neusym`, which misses the nested dependencies.
 *
 * Throws when no folder above the module is that package's.
 */
export function packageRoot(moduleUrl: string | URL, name: string): string {
  const modulePath = fileURLToPath(moduleUrl);
  for (let dir = dirname(modulePath); ; dir = dirname(dir)) {
    if (packageNameAt(join(dir, 'package.json')) === name) return dir;
    if (dirname(dir) === dir) throw new Error(`No package.json named "${name}" in ${modulePath} or a folder above it.`);
  }
}

/** The `name` the package.json at `path` declares, or undefined when it is missing, names none, or does not parse. */
function packageNameAt(path: string): string | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const pkg = JSON.parse(readFileSync(path, 'utf8')) as { name?: unknown };
    return typeof pkg.name === 'string' ? pkg.name : undefined;
  } catch {
    // A package.json that does not parse names no package; keep walking up.
    return undefined;
  }
}
