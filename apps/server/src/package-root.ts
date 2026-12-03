import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The folder of the package `name` that holds the module at `moduleUrl`: the nearest folder above
 * it whose `package.json` is named `name`. That is `apps/server` in a checkout and
 * `node_modules/@neusym/server` when installed, so a package lookup from there finds the package's
 * own dependencies wherever npm put them: in the checkout's root `node_modules`, hoisted beside it
 * in a project, or nested under it in a global install (which a fixed `../../../..` from the
 * module missed).
 */
export function packageRoot(moduleUrl: string | URL, name: string): string {
  const modulePath = fileURLToPath(moduleUrl);
  let dir = dirname(modulePath);
  for (;;) {
    const manifestPath = join(dir, 'package.json');
    if (existsSync(manifestPath)) {
      let manifestName: unknown;
      try {
        manifestName = (JSON.parse(readFileSync(manifestPath, 'utf8')) as { name?: unknown }).name;
      } catch {
        // An unreadable package.json names no package; keep walking up.
      }
      if (manifestName === name) return dir;
    }
    const parent = dirname(dir);
    if (parent === dir) throw new Error(`No package.json named "${name}" was found above ${modulePath}.`);
    dir = parent;
  }
}
