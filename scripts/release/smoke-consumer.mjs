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
if (typeof manifest.commit !== 'string' || !/^[0-9a-f]{40}$/.test(manifest.commit)) {
  console.error('release/manifest.json is missing a valid 40-hex "commit" provenance SHA. Re-run `npm run pack:release`.');
  process.exit(1);
}
/** `--require-all` (or NEUSYM_SMOKE_REQUIRE_ALL=1): fail instead of reporting a package that could not be installed. */
const requireAll = process.argv.includes('--require-all') || process.env.NEUSYM_SMOKE_REQUIRE_ALL === '1';
const workDir = mkdtempSync(join(tmpdir(), 'neusym-smoke-consumer-'));

try {
  // Install all pure-@neusym tarballs from release/tarballs in a clean-room project, offline.
  // Packages with external npm deps (pg, @ai-sdk/*) are installed in a second step that may use the
  // npm cache or the network; each is then digest-verified and imported like the rest. Map every
  // @neusym/* package via overrides so npm resolves internal deps strictly from local tarballs.
  // Which packages those are is read from the tarballs, through their @neusym dependencies: a
  // package that depends on one of them (the builder depends on model-ai-sdk) needs the network too,
  // and a fixed list missed it, so the offline step failed on a machine without those packages cached.
  const externalDepPackages = packagesReachingOutside(manifest.packages);
  console.log(`Installed in the second step (dependencies outside @neusym): ${[...externalDepPackages].sort().join(', ') || 'none'}`);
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
        name: 'neusym-smoke-consumer',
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
          '@neusym/kit-tenancy@0.1.0',
          '@neusym/kit-injection-guard@0.1.0',
          '@neusym/kit-tasks@0.1.0',
          '@neusym/kit-budget@0.1.0',
          '@neusym/kit-secrets@0.1.0',
          '@neusym/kit-harness@0.1.0',
          '@neusym/kit-tool-gateway@0.1.0',
        ],
        grants: { systemStore: ['tenancy'] },
      },
      null,
      2
    ) + '\n',
    'utf8'
  );

  // Consumer-supplied driver, connector, and pack (the path a consumer repository takes: its own packages merged into the lock).
  const consumerDriverDir = join(workDir, 'node_modules', '@consumer', 'driver-model-echo');
  mkdirSync(join(consumerDriverDir, 'dist', 'src'), { recursive: true });
  writeFileSync(
    join(consumerDriverDir, 'package.json'),
    JSON.stringify(
      {
        name: '@consumer/driver-model-echo',
        version: '1.0.0',
        type: 'module',
        main: './dist/src/index.js',
        exports: {
          '.': './dist/src/index.js',
          './driver.json': './driver.json',
        },
        dependencies: {
          '@neusym/contract-model': '^0.1.0',
          '@neusym/sdk': '^0.1.0',
        },
      },
      null,
      2
    ) + '\n',
    'utf8'
  );
  const consumerDriverManifest = {
    id: 'model-consumer-echo',
    version: '1.0.0',
    port: 'model@1',
    profile: 'test',
    network: false,
    capabilities: ['tool-calling'],
    requires: [],
    configSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        prefix: { type: 'string', default: 'consumer-driver' },
      },
    },
    description: 'Consumer-supplied model driver for clean-room smoke testing.',
  };
  writeFileSync(join(consumerDriverDir, 'driver.json'), JSON.stringify(consumerDriverManifest, null, 2) + '\n', 'utf8');
  writeFileSync(
    join(consumerDriverDir, 'dist', 'src', 'index.js'),
    `import { MODEL_CONTRACT } from '@neusym/contract-model';
import driverJson from '../../driver.json' with { type: 'json' };

export default {
  manifest: driverJson,
  contract: MODEL_CONTRACT,
  create(_env, config) {
    const prefix = typeof config.prefix === 'string' ? config.prefix : 'consumer-driver';
    return {
      id: driverJson.id,
      async propose(request) {
        const toolMsg = request.messages.find((m) => m.role === 'tool');
        if (!toolMsg) {
          return {
            modelId: 'consumer-echo-1',
            toolCalls: [{ id: 'tc-consumer-1', toolName: 'consumer.lookup', args: { key: 'alpha' } }],
            finishReason: 'tool_calls',
            usage: { inputTokens: 10, outputTokens: 5, costUsd: 0 },
          };
        }
        const parsed = typeof toolMsg.content === 'string' ? JSON.parse(toolMsg.content) : toolMsg.content;
        const data = parsed?.data ?? parsed;
        return {
          modelId: 'consumer-echo-1',
          text: prefix + ':' + String(data?.key) + ':' + String(data?.tag),
          toolCalls: [],
          finishReason: 'stop',
          usage: { inputTokens: 12, outputTokens: 8, costUsd: 0 },
        };
      },
    };
  },
};
`,
    'utf8'
  );

  const consumerConnectorDir = join(workDir, 'node_modules', '@consumer', 'connector-sample');
  mkdirSync(join(consumerConnectorDir, 'dist', 'src'), { recursive: true });
  writeFileSync(
    join(consumerConnectorDir, 'package.json'),
    JSON.stringify(
      {
        name: '@consumer/connector-sample',
        version: '1.0.0',
        type: 'module',
        main: './dist/src/index.js',
        exports: {
          '.': './dist/src/index.js',
          './manifest.json': './manifest.json',
        },
      },
      null,
      2
    ) + '\n',
    'utf8'
  );
  const consumerConnectorManifest = {
    id: 'connector-consumer-sample',
    version: '1.0.0',
    requires: ['tools@1'],
    optional: [],
    network: false,
    configSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        tag: { type: 'string', default: 'default-tag' },
      },
    },
  };
  writeFileSync(
    join(consumerConnectorDir, 'manifest.json'),
    JSON.stringify(consumerConnectorManifest, null, 2) + '\n',
    'utf8'
  );
  writeFileSync(
    join(consumerConnectorDir, 'dist', 'src', 'index.js'),
    `import manifestJson from '../../manifest.json' with { type: 'json' };

export default {
  manifest: manifestJson,
  create(config) {
    const tag = typeof config.tag === 'string' ? config.tag : 'default-tag';
    return [
      {
        name: 'consumer.lookup',
        description: 'Consumer sample read tool',
        effect: 'read',
        inputSchema: {
          type: 'object',
          required: ['key'],
          additionalProperties: false,
          properties: {
            key: { type: 'string', minLength: 1 },
          },
        },
        async execute(args) {
          return { data: { key: String(args.key), tag }, untrusted: false };
        },
      },
    ];
  },
};
`,
    'utf8'
  );

  const consumerWsDir = join(workDir, 'workspaces', 'consumer');
  mkdirSync(consumerWsDir, { recursive: true });
  writeFileSync(
    join(consumerWsDir, 'pack.json'),
    JSON.stringify(
      {
        id: 'consumer-pack',
        version: '1.0.0',
        minLevel: 'review',
        needsPorts: ['tools@1'],
        connectors: {
          sample: '@consumer/connector-sample@1.0.0',
        },
      },
      null,
      2
    ) + '\n',
    'utf8'
  );
  writeFileSync(
    join(consumerWsDir, 'workspace.json'),
    JSON.stringify(
      {
        level: 'review',
        profile: 'test',
        packs: ['./pack.json'],
        kits: [
          '@neusym/kit-tenancy@0.1.0',
          '@neusym/kit-injection-guard@0.1.0',
          '@neusym/kit-tasks@0.1.0',
          '@neusym/kit-budget@0.1.0',
          '@neusym/kit-secrets@0.1.0',
          '@neusym/kit-harness@0.1.0',
          '@neusym/kit-tool-gateway@0.1.0',
        ],
        grants: { systemStore: ['tenancy'] },
        connectorConfigs: {
          'connector-consumer-sample': { tag: 'verified-tag' },
        },
        bindingOverrides: {
          model: {
            driver: '@consumer/driver-model-echo@1.0.0',
            config: { prefix: 'consumer-ok' },
            secrets: {},
          },
        },
      },
      null,
      2
    ) + '\n',
    'utf8'
  );

  // Phase 3 fixture: external npm-packaged Domain Pack + pure-YAML workspace + packaged CLI binary.
  const consumerDomainPackDir = join(workDir, 'node_modules', '@consumer', 'pack-legal');
  mkdirSync(join(consumerDomainPackDir, 'rules'), { recursive: true });
  mkdirSync(join(consumerDomainPackDir, 'agents'), { recursive: true });
  writeFileSync(
    join(consumerDomainPackDir, 'package.json'),
    JSON.stringify(
      {
        name: '@consumer/pack-legal',
        version: '1.0.0',
        type: 'module',
        exports: { './pack.yaml': './pack.yaml' },
      },
      null,
      2
    ) + '\n',
    'utf8'
  );
  writeFileSync(
    join(consumerDomainPackDir, 'pack.yaml'),
    `id: consumer-legal-pack
version: 1.0.0
minLevel: review
needsPorts:
  - tools@1
  - executor@1
connectors: {}
domain:
  ruleFiles:
    - ./rules/controls.yaml
  seeds:
    agentDefFiles:
      - ./agents/counsel.md
`,
    'utf8'
  );
  writeFileSync(
    join(consumerDomainPackDir, 'rules', 'controls.yaml'),
    `id: legal-controls
domain: law
rules:
  - id: cap-review
    point: action.authorize
    decision: require_approval
    code: LEGAL_PARTNER_REQUIRED
    reason: Contracts >= $50,000 require partner sign-off.
    when:
      argGte:
        contract.valueUsd: 50000
`,
    'utf8'
  );
  writeFileSync(
    join(consumerDomainPackDir, 'agents', 'counsel.md'),
    `---
name: counsel
maxSteps: 4
activate: true
---
Review commercial agreements concisely and cite clauses.
`,
    'utf8'
  );

  const legalYamlWsDir = join(workDir, 'workspaces', 'legal-yaml');
  mkdirSync(join(legalYamlWsDir, 'skills'), { recursive: true });
  writeFileSync(
    join(legalYamlWsDir, 'skills', 'local-note.md'),
    `---
id: nda-local
triggers:
  - nda
---
Verify mutual confidentiality and governing law.
`,
    'utf8'
  );
  writeFileSync(
    join(legalYamlWsDir, 'turns.yaml'),
    `- text: "Clean-room YAML legal review passed."
`,
    'utf8'
  );
  writeFileSync(
    join(legalYamlWsDir, 'workspace.yaml'),
    `level: review
profile: test
packs:
  - "@consumer/pack-legal@1.0.0"
kits:
  - "@neusym/kit-tenancy@0.1.0"
  - "@neusym/kit-injection-guard@0.1.0"
  - "@neusym/kit-tasks@0.1.0"
  - "@neusym/kit-budget@0.1.0"
  - "@neusym/kit-secrets@0.1.0"
  - "@neusym/kit-harness@0.1.0"
  - "@neusym/kit-tool-gateway@0.1.0"
  - "@neusym/kit-rules@0.1.0"
  - "@neusym/kit-skills@0.1.0"
grants:
  systemStore:
    - tenancy
domain:
  skillFiles:
    - ./skills/local-note.md
`,
    'utf8'
  );

  const mergedLockPath = join(workDir, 'merged-digests.json');

  writeFileSync(
    join(workDir, 'run.mjs'),
    `import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PLATFORM_LEVEL_POLICY, PLATFORM_LEVEL_RULES } from '@neusym/contract-levels';
import { TASKS_PORT } from '@neusym/contract-tasks';
import { TOOLS_PORT } from '@neusym/contract-tools';
import { bootKernel } from '@neusym/kernel';
import {
  CODE_PACKAGE_NOT_IN_LOCK,
  computeWorkspaceDigestLock,
  createDigestLockVerifier,
  loadDriverDefinition,
  loadDriversFromProfile,
  loadKitDefinition,
  loadProfileBySpec,
  loadWorkspaceConfig,
  readPackageDigestLock,
} from '@neusym/loader';
import { openServerWorkspace } from '@neusym/server';

const wsDir = ${JSON.stringify(wsDir)};
const consumerWsDir = ${JSON.stringify(consumerWsDir)};
const legalYamlWsDir = ${JSON.stringify(legalYamlWsDir)};
const workRoot = ${JSON.stringify(workDir)};
const mergedLockPath = ${JSON.stringify(mergedLockPath)};
const externalDrivers = ${JSON.stringify(externalInstalled.filter((name) => name.startsWith('@neusym/driver-')))};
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

const loaded = await loadDriversFromProfile({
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
  drivers: loaded.drivers,
  driverOrder: loaded.orderedPorts,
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

// Phase 2: consumer-supplied driver, connector, and pack under a merged digest lock via openServerWorkspace.
// First confirm that this repository's lock alone refuses unmerged consumer packages with PACKAGE_NOT_IN_LOCK.
await assert.rejects(
  () => openServerWorkspace(consumerWsDir, { packageLockPath: ${JSON.stringify(digestsPath)}, clock, ids }),
  (err) => err?.code === CODE_PACKAGE_NOT_IN_LOCK
);

// Compute consumer workspace digests, confirm every @neusym/* entry matches release/digests.json, and merge.
const computed = computeWorkspaceDigestLock({
  workspaceDir: consumerWsDir,
  levelPolicy: PLATFORM_LEVEL_POLICY,
});
for (const [pkgKey, digest] of Object.entries(computed.packages)) {
  if (pkgKey.startsWith('@neusym/')) {
    assert.equal(
      digest,
      lock.packages[pkgKey],
      'Computed digest for ' + pkgKey + ' must match release/digests.json'
    );
  }
}
assert.ok(computed.packages['@consumer/driver-model-echo@1.0.0'], 'consumer driver missing from computed lock');
assert.ok(computed.packages['@consumer/connector-sample@1.0.0'], 'consumer connector missing from computed lock');

const mergedLock = {
  packages: {
    ...lock.packages,
    '@consumer/driver-model-echo@1.0.0': computed.packages['@consumer/driver-model-echo@1.0.0'],
    '@consumer/connector-sample@1.0.0': computed.packages['@consumer/connector-sample@1.0.0'],
  },
};
writeFileSync(mergedLockPath, JSON.stringify(mergedLock, null, 2) + '\\n', 'utf8');

const consumerWs = await openServerWorkspace(consumerWsDir, {
  packageLockPath: mergedLockPath,
  clock,
  ids,
});
try {
  const tools = consumerWs.kernel.requirePort(TOOLS_PORT);
  assert.ok(tools.getTool('consumer.lookup'), 'consumer pack connector tool must be registered');
  const tasks = consumerWs.kernel.requirePort(TASKS_PORT);
  const ctx = consumerWs.kernel.createContext({ tenantId: 'consumer-t2', actorId: 'consumer-user' });
  const created = await tasks.createTask(ctx, { prompt: 'Run consumer driver and pack connector' });
  const done = await tasks.runTask(ctx, created.id);
  assert.equal(done.status, 'completed');
  assert.equal(done.output, 'consumer-ok:alpha:verified-tag');
  console.log('PASS smoke-consumer: booted consumer driver, connector, and pack under merged digest lock (' + done.output + ')');
} finally {
  await consumerWs.close();
}

// Phase 3: pure-YAML workspace + npm-packaged Domain Pack + packaged CLI binary + domainFiles tamper check + real MCP drivers.
const neusymBin = join(workRoot, 'node_modules', '@neusym', 'cli', 'dist', 'src', 'index.js');
execFileSync(process.execPath, [neusymBin, 'plan', legalYamlWsDir], { cwd: workRoot, stdio: 'pipe' });
execFileSync(process.execPath, [neusymBin, 'lock', legalYamlWsDir, '--write'], { cwd: workRoot, stdio: 'pipe' });
const legalLockPath = join(legalYamlWsDir, 'neusym.lock.json');
const legalLock = JSON.parse(readFileSync(legalLockPath, 'utf8'));
assert.ok(legalLock.packages['@consumer/pack-legal@1.0.0'], 'npm Domain Pack missing from neusym.lock.json');
assert.ok(legalLock.domainFiles?.['skills/local-note.md'], 'local domain skill missing from neusym.lock.json domainFiles');

const cliRunOut = execFileSync(
  process.execPath,
  [
    neusymBin,
    'run',
    legalYamlWsDir,
    'Review this NDA',
    '--agent-def',
    'counsel@v1',
    '--model-turns',
    join(legalYamlWsDir, 'turns.yaml'),
    '--json',
  ],
  {
    cwd: workRoot,
    env: { ...process.env, NEUSYM_PACKAGE_LOCK: legalLockPath },
    encoding: 'utf8',
  }
);
const cliRunParsed = JSON.parse(cliRunOut);
assert.equal(cliRunParsed.task?.status, 'completed');
assert.equal(cliRunParsed.task?.agentDefId, 'counsel@v1');
assert.equal(cliRunParsed.task?.output, 'Clean-room YAML legal review passed.');

// Tampering with a locked local domain skill fails closed under NEUSYM_PACKAGE_LOCK.
writeFileSync(join(legalYamlWsDir, 'skills', 'local-note.md'), '---\\nid: nda-local\\n---\\nTAMPERED\\n', 'utf8');
assert.throws(
  () =>
    execFileSync(process.execPath, [neusymBin, 'plan', legalYamlWsDir], {
      cwd: workRoot,
      env: { ...process.env, NEUSYM_PACKAGE_LOCK: legalLockPath },
      stdio: 'pipe',
    }),
  /Digest mismatch for domain asset/i
);
console.log('PASS smoke-consumer: verified npm-packaged YAML Domain Pack, neusym CLI binary, and domainFiles digest lock');

for (const mcpDriver of ['@neusym/driver-mcp-transport-stdio', '@neusym/driver-mcp-transport-http']) {
  const def = await loadDriverDefinition(mcpDriver, wsDir, [], { verifyPackage, verifiedContracts });
  assert.equal(typeof def.create, 'function');
  console.log('PASS smoke-consumer: verified and imported ' + mcpDriver + ' (' + def.manifest.id + ')');
}

// Drivers with external npm dependencies need a database or an API key to start, so they are
// digest-verified, imported and checked against their manifest, not booted.
for (const name of externalDrivers) {
  const def = await loadDriverDefinition(name, wsDir, [], { verifyPackage, verifiedContracts });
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

/**
 * The names of the packages in `entries` whose dependencies (with optional and peer ones), followed through the
 * other packages here, reach a package that is not here: one from the registry, which the offline step cannot
 * install. Read from each tarball's own package.json.
 */
function packagesReachingOutside(entries) {
  const deps = new Map();
  for (const entry of entries) {
    const pkg = JSON.parse(
      execFileSync('tar', ['-xOzf', join(tarballsDir, entry.filename), 'package/package.json'], { encoding: 'utf8' })
    );
    deps.set(entry.name, Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies, ...pkg.peerDependencies }));
  }
  const memo = new Map();
  const reachesOutside = (name, onPath) => {
    if (!deps.has(name)) return true;
    if (memo.has(name)) return memo.get(name);
    // A cycle back to a package being checked adds nothing: its other dependencies decide.
    if (onPath.has(name)) return false;
    onPath.add(name);
    const result = deps.get(name).some((dep) => reachesOutside(dep, onPath));
    onPath.delete(name);
    memo.set(name, result);
    return result;
  };
  return new Set(entries.map((entry) => entry.name).filter((name) => reachesOutside(name, new Set())));
}
