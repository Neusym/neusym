import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The folder of package `name` that holds the module at `moduleUrl`: the nearest folder above the
 * module whose package.json is that package's. In a checkout that is `apps/builder`; installed,
 * it is `node_modules/@neusym/builder`, however deep that sits (a project's node_modules, a global
 * prefix, the npx cache).
 *
 * As a fallback root for package resolution it reaches what this package's own imports reach:
 * Node walks up from it through `node_modules/@neusym/builder/node_modules` (dependencies npm
 * nested under the package, as a global install does) and every `node_modules` folder above
 * (hoisted ones; in a checkout, the repository's). A fixed `../../../..` from `dist/src` reaches
 * the checkout's root but, installed, lands on the node_modules folder that holds `@neusym`, which
 * misses the nested dependencies.
 */
export function packageRoot(moduleUrl: string, name: string): string {
  const start = dirname(fileURLToPath(moduleUrl));
  for (let dir = start; ; dir = dirname(dir)) {
    const manifest = join(dir, 'package.json');
    if (existsSync(manifest)) {
      try {
        if ((JSON.parse(readFileSync(manifest, 'utf8')) as { name?: unknown }).name === name) return dir;
      } catch {
        // An unreadable package.json is not the one we look for; keep walking up.
      }
    }
    if (dirname(dir) === dir) throw new Error(`No package.json of ${name} in ${start} or a folder above it.`);
  }
}
