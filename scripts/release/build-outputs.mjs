#!/usr/bin/env node
// What `tsc -b` writes, for the release scripts.
//
// `tsc -b --clean` deletes only the outputs the current sources would produce, so a file built from a
// source that was since deleted or renamed (a stale dist/src/seeds.js) stays in dist/ and ships in
// the next tarball. Two guards here:
//   - `node scripts/release/build-outputs.mjs --clean` (root `npm run clean`) deletes the output
//     directory of every project the root tsconfig.json builds, so the next build starts empty;
//   - orphanedBuildOutputs() names the packed dist/ files no source produces, and pack-workspace.mjs
//     refuses to ship them.
import { existsSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));

/** The output directory of every project the root tsconfig.json references (absolute paths). */
export function buildOutDirs(root = ROOT) {
  const { references = [] } = JSON.parse(readFileSync(join(root, 'tsconfig.json'), 'utf8'));
  const dirs = [];
  for (const { path } of references) {
    const projectDir = resolve(root, path);
    const tsconfig = JSON.parse(readFileSync(join(projectDir, 'tsconfig.json'), 'utf8'));
    const outDir = tsconfig.compilerOptions?.outDir;
    if (typeof outDir !== 'string') continue;
    const abs = resolve(projectDir, outDir);
    // Only a folder strictly inside the project, never the project or its sources.
    if (!abs.startsWith(projectDir + sep) || ['src', 'test'].includes(relative(projectDir, abs))) {
      throw new Error(`${relative(root, projectDir)}/tsconfig.json: outDir "${outDir}" is not a build folder inside the project`);
    }
    dirs.push(abs);
  }
  return dirs;
}

// Source extensions tsc compiles into each output extension (the .d.ts and .map files share them).
const OUTPUT_SOURCES = [
  [/\.d\.ts\.map$|\.d\.ts$|\.js\.map$|\.js$/, ['.ts', '.tsx', '.js', '.jsx']],
  [/\.d\.mts\.map$|\.d\.mts$|\.mjs\.map$|\.mjs$/, ['.mts', '.mjs']],
  [/\.d\.cts\.map$|\.d\.cts$|\.cjs\.map$|\.cjs$/, ['.cts', '.cjs']],
  [/\.json$/, ['.json']],
];

/**
 * The packed paths under dist/ that no source of the package produces: `dist/src/a.js` needs
 * `src/a.ts` (or .tsx, .js, .jsx), its .d.ts and maps the same, an emitted `dist/kit.json` needs
 * `kit.json`. `hasSource(rel)` says whether the package has the file at `rel`. A file under dist/
 * that tsc never writes counts as orphaned too.
 */
export function orphanedBuildOutputs(packedPaths, hasSource) {
  const orphans = [];
  for (const path of packedPaths) {
    if (!path.startsWith('dist/')) continue;
    const rel = path.slice('dist/'.length);
    const rule = OUTPUT_SOURCES.find(([suffix]) => suffix.test(rel));
    const base = rule ? rel.replace(rule[0], '') : undefined;
    if (!rule || !rule[1].some((ext) => hasSource(`${base}${ext}`))) orphans.push(path);
  }
  return orphans.sort();
}

function main() {
  if (!process.argv.includes('--clean')) {
    console.error('usage: node scripts/release/build-outputs.mjs --clean');
    process.exit(2);
  }
  let removed = 0;
  for (const dir of buildOutDirs()) {
    if (!existsSync(dir)) continue;
    rmSync(dir, { recursive: true, force: true });
    removed++;
  }
  console.log(`build-outputs --clean: removed ${removed} build folder(s).`);
}

// Run as a script (npm run clean); pack-workspace.mjs and check-self-test.mjs import it.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
