import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, extname, resolve } from 'node:path';

// The files a package's code loads by a relative path from outside its own folder (a path connector
// that imports `../../shared/lib.js`): its digest has to cover them, or they change unseen.

/** The source files whose imports are followed: what Node loads as JavaScript. */
const SCRIPT_EXTENSIONS: ReadonlySet<string> = new Set(['.js', '.mjs', '.cjs']);

/**
 * Relative specifiers in static `import` / `export ... from` (named, default, namespace, side-effect,
 * JSON with `with { type: 'json' }`), `import()` and `require()` with a literal argument. A
 * specifier in a comment or a string may match too: it only adds a file that exists to the digest.
 */
const RELATIVE_SPECIFIER_RES: readonly RegExp[] = [
  /\b(?:import|export)\s*(?:[\w*${}\s,]+?\s*from\s*)?['"](\.{1,2}\/[^'"\n]+)['"]/g,
  /\bimport\s*\(\s*['"](\.{1,2}\/[^'"\n]+)['"]\s*[,)]/g,
  /\brequire\s*\(\s*['"](\.{1,2}\/[^'"\n]+)['"]\s*\)/g,
];

/** What a specifier may name without its extension (`require('./x')`, a folder's index). */
const RESOLVE_SUFFIXES: readonly string[] = ['', '.js', '.mjs', '.cjs', '.json', '/index.js'];

export function isScriptFile(path: string): boolean {
  return SCRIPT_EXTENSIONS.has(extname(path).toLowerCase());
}

/** The relative specifiers a script's source names. */
export function relativeSpecifiers(source: string): readonly string[] {
  const out = new Set<string>();
  for (const re of RELATIVE_SPECIFIER_RES) {
    for (const m of source.matchAll(re)) out.add(m[1]!.split(/[?#]/, 1)[0]!);
  }
  return [...out];
}

/** The regular file a relative specifier loads from `fromFile`, by its real path; undefined when none exists. */
function resolveRelative(fromFile: string, specifier: string): string | undefined {
  const base = resolve(dirname(fromFile), specifier);
  for (const suffix of RESOLVE_SUFFIXES) {
    const candidate = `${base}${suffix}`;
    if (existsSync(candidate) && statSync(candidate).isFile()) return realpathSync(candidate);
  }
  return undefined;
}

/**
 * The files outside `isInside` that the scripts in `scripts` load by a relative path, directly or
 * through each other, by real path and sorted. A file inside is not returned (the caller already
 * covers it), but its imports are followed when an outside file leads back in.
 *
 * `readSource` gives a file's text (the caller may already hold it).
 */
export function outsideRelativeImports(
  scripts: readonly string[],
  isInside: (realPath: string) => boolean,
  readSource: (realPath: string) => string = (p) => readFileSync(p, 'utf8')
): readonly string[] {
  const outside = new Set<string>();
  const visited = new Set<string>();
  const queue = scripts.map((s) => realpathSync(s));
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (visited.has(file)) continue;
    visited.add(file);
    if (!isScriptFile(file)) continue;
    for (const specifier of relativeSpecifiers(readSource(file))) {
      const target = resolveRelative(file, specifier);
      if (target === undefined) continue;
      if (!isInside(target)) outside.add(target);
      if (!visited.has(target)) queue.push(target);
    }
  }
  return [...outside].sort();
}
