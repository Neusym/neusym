#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const releaseDir = join(ROOT, 'release');
const tarballsDir = join(releaseDir, 'tarballs');
const manifestPath = join(releaseDir, 'manifest.json');
const digestsPath = join(releaseDir, 'digests.json');

if (!existsSync(manifestPath) || !existsSync(digestsPath)) {
  console.error('Missing release/manifest.json or release/digests.json. Run `npm run pack:release` first.');
  process.exit(1);
}

const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
/** `--require-all` (or NSYM_SMOKE_REQUIRE_ALL=1): fail instead of reporting a package that could not be installed. */
const requireAll = process.argv.includes('--require-all') || process.env.NSYM_SMOKE_REQUIRE_ALL === '1';
const workDir = mkdtempSync(join(tmpdir(), 'nsym-smoke-consumer-'));

try {
  // Install all pure-@nsym tarballs from release/tarballs in a clean-room project, offline.
  // Packages with external npm deps (pg, @ai-sdk/*) are installed in a second step that may use the
  // npm cache or the network; each is then digest-verified and imported like the rest. Map every
  // @nsym/* package via overrides so npm resolves internal deps strictly from local tarballs.
  const externalDepPackages = new Set(['@nsym/engine-model-ai-sdk', '@nsym/engine-store-postgres']);
  const dependencies = {};
  const overrides = {};
  for (const entry of manifest.packages) {
    const ref = `file:${join(tarballsDir, entry.filename)}`;
    overrides[entry.name] = ref;
    if (!externalDepPackages.has(entry.name)) {
      dependencies[entry.name] = ref;
    }
  }

  writeFileSync(
    join(workDir, 'package.json'),
    JSON.stringify(
      {
        name: 'nsym-smoke-consumer',
        version: '0.0.1',
        private: true,
        type: 'module',
        dependencies,
        overrides,
      },
      null,
      2
    ) + '\n',
    'utf8'
  );

  execFileSync('npm', ['install', '--no-audit', '--no-fund', '--offline'], {
    cwd: workDir,
    stdio: 'inherit',
  });

  // A second install adds them with the same `file:` reference as their override (a different
  // spelling of the same path makes npm refuse with EOVERRIDE). On failure, put package.json back.
  const externalInstalled = [];
  const externalMissing = [];
  const externalEntries = manifest.packages.filter((entry) => externalDepPackages.has(entry.name));
  if (externalEntries.length > 0) {
    const pkgPath = join(workDir, 'package.json');
    const pureManifest = readFileSync(pkgPath, 'utf8');
    const withExternal = JSON.parse(pureManifest);
    for (const entry of externalEntries) withExternal.dependencies[entry.name] = overrides[entry.name];
    writeFileSync(pkgPath, JSON.stringify(withExternal, null, 2) + '\n', 'utf8');
    try {
      execFileSync('npm', ['install', '--no-audit', '--no-fund', '--prefer-offline'], { cwd: workDir, stdio: 'pipe' });
      externalInstalled.push(...externalEntries.map((entry) => entry.name));
    } catch (err) {
      writeFileSync(pkgPath, pureManifest, 'utf8');
      const detail = String(err?.stderr ?? err?.message ?? err).trim().split('\n').slice(-3).join(' | ');
      for (const entry of externalEntries) externalMissing.push({ name: entry.name, detail });
    }
  }
  for (const { name, detail } of externalMissing) {
    console.error(`NOT INSTALLED ${name}: npm could not install it with its external dependencies (${detail})`);
  }
  if (externalMissing.length > 0 && requireAll) {
    throw new Error(`--require-all: ${externalMissing.length} package(s) could not be installed.`);
  }

  const wsDir = join(workDir, 'workspace');
  mkdirSync(wsDir, { recursive: true });
  writeFileSync(
    join(wsDir, 'workspace.json'),
    JSON.stringify(
      {
        level: 'review',
        profile: 'test',
        kits: [
          '@nsym/kit-tenancy@0.1.0',
          '@nsym/kit-injection-guard@0.1.0',
          '@nsym/kit-tasks@0.1.0',
          '@nsym/kit-budget@0.1.0',
          '@nsym/kit-secrets@0.1.0',
          '@nsym/kit-harness@0.1.0',
          '@nsym/kit-tool-gateway@0.1.0',
        ],
        grants: { systemStore: ['tenancy'] },
      },
      null,
      2
    ) + '\n',
    'utf8'
  );

  writeFileSync(
    join(workDir, 'run.mjs'),
    `import assert from 'node:assert/strict';
import { PLATFORM_LEVEL_POLICY, PLATFORM_LEVEL_RULES } from '@nsym/contract-levels';
import { TASKS_PORT } from '@nsym/contract-tasks';
import { bootKernel } from '@nsym/kernel';
import {
  createDigestLockVerifier,
  loadEngineDefinition,
  loadEnginesFromProfile,
  loadKitDefinition,
  loadProfileBySpec,
  loadWorkspaceConfig,
  readPackageDigestLock,
} from '@nsym/loader';

const wsDir = ${JSON.stringify(wsDir)};
const externalEngines = ${JSON.stringify(externalInstalled)};
const lock = readPackageDigestLock(${JSON.stringify(digestsPath)});
const verifyPackage = createDigestLockVerifier(lock);
const verifiedContracts = new Set();

const ws = loadWorkspaceConfig(wsDir);
const profile = loadProfileBySpec(ws.profile, wsDir);
const kits = await Promise.all(
  ws.kits.map((spec) => loadKitDefinition(spec, wsDir, [], { verifyPackage, verifiedContracts }))
);

let now = 1_767_225_600_000;
let seq = 0;
const clock = { nowMs: () => now, nowIso: () => new Date(now).toISOString() };
const ids = { next: (p = 'id') => p + '_' + (++seq) };

const loaded = await loadEnginesFromProfile({
  profile,
  level: ws.level,
  levelPolicy: PLATFORM_LEVEL_POLICY,
  kits: kits.map((k) => k.manifest),
  fromDir: wsDir,
  verifyPackage,
  verifiedContracts,
  clock,
  ids,
  runtimeOverrides: {
    model: {
      turns: [{ text: 'Clean-room tarball consumer succeeded.', finishReason: 'stop' }],
    },
  },
});

const kernel = await bootKernel({
  level: ws.level,
  profile,
  kits,
  engines: loaded.engines,
  engineOrder: loaded.orderedPorts,
  levelRules: PLATFORM_LEVEL_RULES,
  grants: ws.grants,
  clock,
  ids,
  eventDelivery: 'auto',
});

try {
  const tasks = kernel.requirePort(TASKS_PORT);
  const ctx = kernel.createContext({ tenantId: 'consumer-t1', actorId: 'consumer-user' });
  const created = await tasks.createTask(ctx, { prompt: 'Run clean-room smoke check' });
  const done = await tasks.runTask(ctx, created.id);
  assert.equal(done.status, 'completed');
  assert.equal(done.output, 'Clean-room tarball consumer succeeded.');
  console.log('PASS smoke-consumer: booted ' + kits.length + ' kits with digest-lock verification and completed task ' + done.id);
} finally {
  await kernel.stop();
}

// Engines with external npm dependencies need a database or an API key to start, so they are
// digest-verified, imported and checked against their manifest, not booted.
for (const name of externalEngines) {
  const def = await loadEngineDefinition(name, wsDir, [], { verifyPackage, verifiedContracts });
  assert.equal(typeof def.create, 'function');
  console.log('PASS smoke-consumer: verified and imported ' + name + ' (' + def.manifest.id + ')');
}
`,
    'utf8'
  );

  execFileSync(process.execPath, [join(workDir, 'run.mjs')], {
    cwd: workDir,
    stdio: 'inherit',
  });
  if (externalMissing.length > 0) {
    console.error(
      `smoke-consumer: ${externalMissing.length} package(s) not installed (see above); run online or with --require-all to make that fail.`
    );
  }
} finally {
  rmSync(workDir, { recursive: true, force: true });
}
