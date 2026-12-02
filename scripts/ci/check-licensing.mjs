#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const editionsPath = join(ROOT, 'scripts/release/editions.json');
const errors = [];

function fail(msg) {
  errors.push(msg);
}

function readJson(rel) {
  return JSON.parse(readFileSync(join(ROOT, rel), 'utf8'));
}

function expandWorkspacePattern(pat) {
  const segs = pat.split('/');
  let curr = [ROOT];
  for (const seg of segs) {
    const next = [];
    for (const c of curr) {
      if (seg === '*') {
        if (!existsSync(c)) continue;
        for (const n of readdirSync(c)) {
          const f = join(c, n);
          if (statSync(f).isDirectory()) next.push(f);
        }
      } else {
        const f = join(c, seg);
        if (existsSync(f) && statSync(f).isDirectory()) next.push(f);
      }
    }
    curr = next;
  }
  return curr;
}

const editions = existsSync(editionsPath)
  ? JSON.parse(readFileSync(editionsPath, 'utf8'))
  : { licenses: { oss: 'Apache-2.0', ee: 'SEE LICENSE IN LICENSE-EE' }, eePackages: [] };
const OSS_LICENSE = editions.licenses?.oss ?? 'Apache-2.0';
const EE_LICENSE = editions.licenses?.ee ?? 'SEE LICENSE IN LICENSE-EE';
const eeDirSet = new Set(editions.eePackages ?? []);

// 1. Root license files
const licensePath = join(ROOT, 'LICENSE');
if (!existsSync(licensePath)) {
  fail('Missing root LICENSE file (Apache-2.0).');
} else {
  const txt = readFileSync(licensePath, 'utf8');
  if (!txt.includes('Apache License') || !txt.includes('Version 2.0')) {
    fail('Root LICENSE file does not contain Apache License Version 2.0 text.');
  }
}

const rootPkg = readJson('package.json');
// The public repository every open-source package links to; the root package.json names it once.
const PUBLIC_REPO_GIT = rootPkg.repository?.url;
const PUBLIC_REPO = /^git\+(https:\/\/github\.com\/[^/]+\/[^/]+)\.git$/.exec(PUBLIC_REPO_GIT ?? '')?.[1];
if (!PUBLIC_REPO) {
  fail(`package.json must declare "repository": { "type": "git", "url": "git+https://github.com/<org>/<repo>.git" }, got ${JSON.stringify(PUBLIC_REPO_GIT)}.`);
}
const workspacePackages = [];
for (const pat of rootPkg.workspaces ?? []) {
  for (const dir of expandWorkspacePattern(pat)) {
    const pkgFile = join(dir, 'package.json');
    if (!existsSync(pkgFile)) continue;
    const rel = relative(ROOT, dir).split('\\').join('/');
    const pkg = JSON.parse(readFileSync(pkgFile, 'utf8'));
    workspacePackages.push({ dir, rel, pkg });
  }
}

const presentEeDirs = new Set();
const eePkgNames = new Set();
const ossPackages = [];
const eePackages = [];

for (const entry of workspacePackages) {
  const isEe = eeDirSet.has(entry.rel);
  if (isEe) {
    presentEeDirs.add(entry.rel);
    eePkgNames.add(entry.pkg.name);
    eePackages.push(entry);
  } else {
    ossPackages.push(entry);
  }
}

const hasEe = eePackages.length > 0;
if (hasEe) {
  if (!existsSync(join(ROOT, 'LICENSE-EE'))) {
    fail('Enterprise Edition packages are present in workspace, but root LICENSE-EE file is missing.');
  }
  // Ensure editions.json has no stale eePackages paths in the combined repo
  for (const eeRel of eeDirSet) {
    if (!presentEeDirs.has(eeRel)) {
      fail(`scripts/release/editions.json lists EE package "${eeRel}" which is not in workspace packages.`);
    }
  }
}

// 2. Verify every publishable package carries the exact license for its edition
for (const { rel, pkg } of ossPackages) {
  if (pkg.private === true) continue;
  if (pkg.license !== OSS_LICENSE) {
    fail(`${rel}/package.json (OSS) must declare "license": "${OSS_LICENSE}", got ${JSON.stringify(pkg.license)}.`);
  }
  // Scoped packages default to restricted access on npm, so `npm publish` of an @neusym/* package
  // without this fails (or would need a paid private org).
  if (pkg.publishConfig?.access !== 'public') {
    fail(`${rel}/package.json (OSS) must declare "publishConfig": { "access": "public" }.`);
  }
  // npm links the package page to its source folder, issues and README through these fields.
  if (pkg.repository?.url !== PUBLIC_REPO_GIT || pkg.repository?.directory !== rel) {
    fail(`${rel}/package.json (OSS) must declare "repository": { "type": "git", "url": "${PUBLIC_REPO_GIT}", "directory": "${rel}" }.`);
  }
  if (pkg.homepage !== `${PUBLIC_REPO}/tree/main/${rel}#readme`) {
    fail(`${rel}/package.json (OSS) must declare "homepage": "${PUBLIC_REPO}/tree/main/${rel}#readme".`);
  }
  if (pkg.bugs?.url !== `${PUBLIC_REPO}/issues`) {
    fail(`${rel}/package.json (OSS) must declare "bugs": { "url": "${PUBLIC_REPO}/issues" }.`);
  }
}
for (const { rel, pkg } of eePackages) {
  if (pkg.private === true) continue;
  if (pkg.license !== EE_LICENSE) {
    fail(`${rel}/package.json (EE) must declare "license": "${EE_LICENSE}", got ${JSON.stringify(pkg.license)}.`);
  }
  // EE source is not in the public repository, so a link there would lead to a missing folder.
  if (JSON.stringify([pkg.repository, pkg.homepage, pkg.bugs]).includes(PUBLIC_REPO)) {
    fail(`${rel}/package.json (EE) must not point repository/homepage/bugs at ${PUBLIC_REPO}; its source is not published there.`);
  }
}
// A publishable package without a description has a blank npm page and search entry.
for (const { rel, pkg } of [...ossPackages, ...eePackages]) {
  if (pkg.private === true) continue;
  if (typeof pkg.description !== 'string' || pkg.description.trim().length === 0) {
    fail(`${rel}/package.json must declare a non-empty "description" (shown on npm).`);
  }
}

// 3. Enforce zero OSS -> EE package dependencies
for (const { rel, pkg } of ossPackages) {
  if (pkg.private === true) continue;
  for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
    for (const dep of Object.keys(pkg[field] ?? {})) {
      if (eePkgNames.has(dep)) {
        fail(`OSS package ${rel} (${pkg.name}) must not depend on EE package "${dep}" in "${field}".`);
      }
    }
  }
}

// 4. Enforce zero OSS kit -> EE-only required port coupling
const ossProvidedPorts = new Set();
const eeProvidedPorts = new Set();
for (const { dir, pkg } of ossPackages) {
  if (pkg.private === true) continue;
  const kitJson = join(dir, 'kit.json');
  const engJson = join(dir, 'driver.json');
  if (existsSync(kitJson)) {
    const m = JSON.parse(readFileSync(kitJson, 'utf8'));
    if (!m.status) for (const p of m.provides ?? []) ossProvidedPorts.add(p);
  } else if (existsSync(engJson)) {
    const m = JSON.parse(readFileSync(engJson, 'utf8'));
    if (m.port) ossProvidedPorts.add(m.port);
  }
}
for (const { dir } of eePackages) {
  const kitJson = join(dir, 'kit.json');
  const engJson = join(dir, 'driver.json');
  if (existsSync(kitJson)) {
    const m = JSON.parse(readFileSync(kitJson, 'utf8'));
    if (!m.status) for (const p of m.provides ?? []) eeProvidedPorts.add(p);
  } else if (existsSync(engJson)) {
    const m = JSON.parse(readFileSync(engJson, 'utf8'));
    if (m.port) eeProvidedPorts.add(m.port);
  }
}
for (const { dir, rel } of ossPackages) {
  const kitJson = join(dir, 'kit.json');
  if (!existsSync(kitJson)) continue;
  const m = JSON.parse(readFileSync(kitJson, 'utf8'));
  for (const reqPort of m.requires ?? []) {
    if (eeProvidedPorts.has(reqPort) && !ossProvidedPorts.has(reqPort)) {
      fail(`OSS kit ${rel} requires EE-only port "${reqPort}".`);
    }
  }
}

// 5. Enforce OSS profiles bind ONLY OSS drivers
const profilesDir = join(ROOT, 'profiles');
if (existsSync(profilesDir)) {
  for (const f of readdirSync(profilesDir).filter((n) => n.endsWith('.profile.json'))) {
    const prof = JSON.parse(readFileSync(join(profilesDir, f), 'utf8'));
    for (const [port, binding] of Object.entries(prof.bindings ?? {})) {
      if (eePkgNames.has(binding.driver)) {
        fail(`OSS profile profiles/${f} binds "${port}" to EE driver "${binding.driver}".`);
      }
    }
  }
}

// 6. Enforce that code the open-source export publishes imports no EE package. The export leaves
// EE packages out, so such an import breaks the open-source build. That covers every OSS package
// (private ones too: examples and scenarios are exported) except the scenario tests editions.json
// lists as Enterprise. Section 3 checks declared dependencies; this catches devDependencies and
// test files, where a new scenario test can import an EE package without anything declaring it.
const eeScenarioTests = new Set(editions.eeScenarioTests ?? []);
const SOURCE_FILE_RE = /\.(?:[cm]?[jt]s|tsx)$/;
const IMPORT_RE = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)['"](@[^'"/\s]+\/[^'"/\s]+)(?:\/[^'"\s]*)?['"]/g;
function forEachSourceFile(dir, visit) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist') continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) forEachSourceFile(path, visit);
    else if (SOURCE_FILE_RE.test(entry.name) && !entry.name.endsWith('.d.ts')) visit(path);
  }
}
if (hasEe) {
  for (const { dir } of ossPackages) {
    forEachSourceFile(dir, (file) => {
      const rel = relative(ROOT, file).split('\\').join('/');
      if (rel.startsWith('scenarios/test/') && eeScenarioTests.has(rel.slice('scenarios/test/'.length))) return;
      const imported = new Set([...readFileSync(file, 'utf8').matchAll(IMPORT_RE)].map((m) => m[1]));
      for (const name of imported) {
        if (eePkgNames.has(name)) {
          fail(
            `${rel} imports EE package "${name}" but ships in the open-source export` +
              (rel.startsWith('scenarios/test/') ? '; list it in editions.json "eeScenarioTests" if it is an Enterprise scenario.' : '.')
          );
        }
      }
    });
  }
}

if (errors.length > 0) {
  console.error(`FAIL check-licensing (${errors.length} error(s)):`);
  for (const e of errors) console.error(`  - ${e}`);
  process.exit(1);
}

console.log(
  `PASS licensing & edition boundaries (${ossPackages.filter((p) => !p.pkg.private).length} OSS Apache-2.0 packages, ${eePackages.filter((p) => !p.pkg.private).length} EE commercial packages, 0 OSS->EE leaks).`
);
