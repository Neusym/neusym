#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { computePackageDigest, versionSatisfies } from '../../core/loader/dist/src/index.js';
import { orphanedBuildOutputs } from './build-outputs.mjs';

const execFileAsync = promisify(execFile);
const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const dryRun = process.argv.includes('--dry-run');
const editionArg = process.argv.find((a) => a.startsWith('--edition='))?.slice('--edition='.length) ?? 'all';
if (!['all', 'oss', 'ee'].includes(editionArg)) {
  console.error(`FAIL pack-workspace: invalid --edition="${editionArg}" (expected all, oss, or ee).`);
  process.exit(1);
}
const editionsPath = join(ROOT, 'scripts', 'release', 'editions.json');
const editions = existsSync(editionsPath)
  ? JSON.parse(readFileSync(editionsPath, 'utf8'))
  : { licenses: { oss: 'Apache-2.0', ee: 'SEE LICENSE IN LICENSE-EE' }, eePackages: [] };
const eeDirSet = new Set(editions.eePackages ?? []);
const CONCURRENCY = 8;

function fail(msg) {
  console.error(`FAIL pack-workspace: ${msg}`);
  process.exit(1);
}

function expandWorkspacePattern(pattern) {
  const parts = pattern.split('/');
  let dirs = [ROOT];
  for (const part of parts) {
    const next = [];
    for (const dir of dirs) {
      if (part === '*') {
        if (!existsSync(dir)) continue;
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          if (entry.isDirectory()) next.push(join(dir, entry.name));
        }
      } else {
        const candidate = join(dir, part);
        if (existsSync(candidate) && statSync(candidate).isDirectory()) {
          next.push(candidate);
        }
      }
    }
    dirs = next;
  }
  return dirs.filter((d) => existsSync(join(d, 'package.json'))).sort();
}

/** Collects every file path target referenced by exports, main, types, and bin in package.json. */
function collectDeclaredTargets(pkg) {
  const targets = new Set();
  const addTarget = (val) => {
    if (typeof val !== 'string') return;
    const norm = val.replace(/^\.\//, '');
    if (norm.length > 0 && !norm.includes('*')) targets.add(norm);
  };
  addTarget(pkg.main);
  addTarget(pkg.types);
  if (typeof pkg.bin === 'string') {
    addTarget(pkg.bin);
  } else if (pkg.bin && typeof pkg.bin === 'object') {
    for (const v of Object.values(pkg.bin)) addTarget(v);
  }
  const walkExports = (node) => {
    if (typeof node === 'string') {
      addTarget(node);
    } else if (node && typeof node === 'object') {
      for (const v of Object.values(node)) walkExports(v);
    }
  };
  walkExports(pkg.exports);
  return [...targets];
}

const rootPkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
const workspaceDirs = [...new Set((rootPkg.workspaces ?? []).flatMap(expandWorkspacePattern))].sort();

const publishable = [];
const versionByName = new Map();

for (const dir of workspaceDirs) {
  const pkgPath = join(dir, 'package.json');
  const raw = readFileSync(pkgPath, 'utf8');
  const pkg = JSON.parse(raw);
  if (pkg.name && pkg.version) versionByName.set(pkg.name, pkg.version);
  if (pkg.private === true) continue;
  const rel = relative(ROOT, dir).split('\\').join('/');
  const isEe = eeDirSet.has(rel);
  if (editionArg === 'oss' && isEe) continue;
  if (editionArg === 'ee' && !isEe) continue;
  publishable.push({ dir, rel, raw, pkg, edition: isEe ? 'ee' : 'oss' });
}

if (publishable.length === 0) {
  fail(`No publishable packages matched --edition=${editionArg}.`);
}

// Step 2: static metadata, license & dependency validation
for (const { dir, rel, raw, pkg, edition } of publishable) {
  if (!pkg.name) fail(`${rel}/package.json is missing "name".`);
  if (!pkg.version) fail(`${rel}/package.json is missing "version".`);
  if (!pkg.license) fail(`${rel}/package.json is missing "license".`);
  const expectedLicense = edition === 'ee' ? editions.licenses.ee : editions.licenses.oss;
  if (pkg.license !== expectedLicense) {
    fail(`${rel}/package.json (${edition}) must declare "license": "${expectedLicense}", got ${JSON.stringify(pkg.license)}.`);
  }
  if (!Array.isArray(pkg.files) || pkg.files.length === 0) fail(`${rel}/package.json is missing non-empty "files".`);
  if (raw.includes('workspace:')) fail(`${rel}/package.json contains forbidden "workspace:" protocol.`);

  const expectsDistSrc = existsSync(join(dir, 'src')) || (typeof pkg.main === 'string' && pkg.main.startsWith('./dist/src/'));
  if (expectsDistSrc && !existsSync(join(dir, 'dist', 'src'))) {
    fail(`${rel} is missing built dist/src (run npm run build first).`);
  }

  for (const section of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
    for (const [dep, range] of Object.entries(pkg[section] ?? {})) {
      if (!dep.startsWith('@neusym/')) continue;
      const inTree = versionByName.get(dep);
      if (!inTree) fail(`${rel} depends on "${dep}", which is not in the workspace tree.`);
      if (!versionSatisfies(inTree, String(range))) {
        fail(`${rel} depends on "${dep}@${range}", which is not satisfied by in-tree version ${inTree}.`);
      }
    }
  }
}

const releaseDir = editionArg === 'all' ? join(ROOT, 'release') : join(ROOT, 'release', editionArg);
const tarballsDir = join(releaseDir, 'tarballs');
if (!dryRun) {
  rmSync(releaseDir, { recursive: true, force: true });
  mkdirSync(tarballsDir, { recursive: true });
}

// npm packs a LICENSE file only when the package folder has one, and the license text lives once at
// the root. Each package gets the root license file for its edition while it is packed (Apache-2.0
// section 4(a): give every recipient a copy), and the copies are removed afterwards.
const LICENSE_FILE = { oss: 'LICENSE', ee: 'LICENSE-EE' };
const placedLicenses = [];
function removePlacedLicenses() {
  for (const path of placedLicenses.splice(0)) rmSync(path, { force: true });
}
process.on('exit', removePlacedLicenses);
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    removePlacedLicenses();
    process.exit(130);
  });
}
for (const { dir, rel, edition } of publishable) {
  const name = LICENSE_FILE[edition];
  const source = join(ROOT, name);
  if (!existsSync(source)) fail(`root ${name} is missing; ${rel} cannot ship its license.`);
  const target = join(dir, name);
  if (existsSync(target)) continue;
  copyFileSync(source, target);
  placedLicenses.push(target);
}

async function packOne(entry) {
  const { dir, rel, pkg } = entry;
  const packArgs = dryRun
    ? ['pack', '--json', '--dry-run']
    : ['pack', '--json', '--pack-destination', tarballsDir];
  const { stdout } = await execFileAsync('npm', packArgs, {
    cwd: dir,
    maxBuffer: 16 * 1024 * 1024,
  });
  const parsed = JSON.parse(stdout);
  const info = Array.isArray(parsed) ? parsed[0] : parsed;
  if (!info || !Array.isArray(info.files)) {
    throw new Error(`${rel}: unexpected npm pack --json output.`);
  }

  const packedPaths = new Set(info.files.map((f) => String(f.path).replace(/^\.\//, '')));
  for (const p of packedPaths) {
    if (p === 'src' || p.startsWith('src/') || p === 'dist/test' || p.startsWith('dist/test/')) {
      throw new Error(`${rel}: packed tarball includes forbidden path "${p}".`);
    }
  }
  // A dist/ file no source produces (built from a source since deleted or renamed) is stale and
  // must not ship. `npm run pack:*` builds into empty build folders; this also catches a pack run
  // by hand over an old build.
  const orphans = orphanedBuildOutputs(packedPaths, (file) => existsSync(join(dir, file)));
  if (orphans.length > 0) {
    throw new Error(
      `${rel}: packed tarball includes build output no source produces: ${orphans.join(', ')} (run npm run clean && npm run build, as npm run pack:* does).`
    );
  }
  if (!packedPaths.has(LICENSE_FILE[entry.edition])) {
    throw new Error(`${rel}: packed tarball is missing its ${LICENSE_FILE[entry.edition]} file.`);
  }
  for (const target of collectDeclaredTargets(pkg)) {
    if (!packedPaths.has(target)) {
      throw new Error(`${rel}: declared target "${target}" is missing from packed tarball.`);
    }
  }

  let digest;
  if (!dryRun) {
    const tarballPath = join(tarballsDir, info.filename);
    const extractBase = mkdtempSync(join(tmpdir(), 'neusym-pack-digest-'));
    try {
      await execFileAsync('tar', ['-xzf', tarballPath, '-C', extractBase]);
      const unpackedDir = join(extractBase, 'package');
      const mainRel = typeof pkg.main === 'string' ? pkg.main.replace(/^\.\//, '') : 'package.json';
      const entryPath = existsSync(join(unpackedDir, mainRel))
        ? join(unpackedDir, mainRel)
        : join(unpackedDir, 'package.json');
      digest = computePackageDigest(unpackedDir, entryPath);
    } finally {
      rmSync(extractBase, { recursive: true, force: true });
    }
  }

  return {
    name: pkg.name,
    version: pkg.version,
    license: pkg.license,
    edition: entry.edition,
    filename: info.filename,
    integrity: info.integrity,
    digest,
  };
}

const results = new Array(publishable.length);
let cursor = 0;
async function worker() {
  while (true) {
    const idx = cursor++;
    if (idx >= publishable.length) return;
    results[idx] = await packOne(publishable[idx]);
  }
}

try {
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, publishable.length) }, () => worker()));
} finally {
  removePlacedLicenses();
}

results.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

if (dryRun) {
  console.log(`PASS pack-workspace --dry-run (${results.length} packages verified, nothing written).`);
  process.exit(0);
}

async function readGitProvenance() {
  try {
    const { stdout: commitOut } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: ROOT });
    const commit = commitOut.trim();
    if (!/^[0-9a-f]{40}$/.test(commit)) return undefined;
    const { stdout: statusOut } = await execFileAsync('git', ['status', '--porcelain', '--untracked-files=no'], {
      cwd: ROOT,
    });
    const dirty = statusOut.trim().length > 0;
    return { commit, ...(dirty ? { dirty: true } : {}) };
  } catch {
    return undefined;
  }
}

const provenance = await readGitProvenance();

const digests = {};
const manifest = [];
for (const r of results) {
  digests[`${r.name}@${r.version}`] = r.digest;
  manifest.push({
    name: r.name,
    version: r.version,
    license: r.license,
    edition: r.edition,
    filename: r.filename,
    integrity: r.integrity,
  });
}

writeFileSync(join(releaseDir, 'digests.json'), JSON.stringify({ packages: digests }, null, 2) + '\n', 'utf8');
writeFileSync(
  join(releaseDir, 'manifest.json'),
  JSON.stringify({ edition: editionArg, ...(provenance ?? {}), packages: manifest }, null, 2) + '\n',
  'utf8'
);

console.log(
  `PASS pack-workspace [${editionArg}] (${results.length} tarballs in ${relative(ROOT, tarballsDir)}, digests.json and manifest.json written${provenance ? `, commit ${provenance.commit.slice(0, 12)}${provenance.dirty ? ' [dirty]' : ''}` : ''}).`
);
