import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  KIT_SECTIONS,
  sha256Hex,
  stableJson,
  validateConfigSchemaDefaults,
  verifyEd25519Signature,
  type KitManifest,
  type KitSection,
  type WorkspaceConfig,
} from '@neusym/sdk';
import { parseTrustedPublicKeys } from '@neusym/loader';

export interface RegistryKitEntry {
  readonly name: string;
  readonly version: string;
  readonly section: KitSection;
  readonly description: string;
  readonly provides: readonly string[];
  readonly minLevel: 'review' | 'draft' | 'execute' | 'commit';
  readonly digestSha256: string;
}

export interface SignedKitRegistryIndex {
  readonly format: 'neusym-kit-registry-v1';
  readonly entries: readonly RegistryKitEntry[];
  readonly signature?: {
    readonly keyId: string;
    readonly algorithm: 'ed25519';
    readonly valueBase64: string;
  };
}

export function canonicalKitRegistryPayload(index: Omit<SignedKitRegistryIndex, 'signature'>): string {
  return stableJson({
    format: index.format,
    entries: index.entries,
  });
}

export async function verifyKitRegistrySignature(
  registry: SignedKitRegistryIndex,
  trustedKeys: Readonly<Record<string, string>> | undefined
): Promise<void> {
  if (!trustedKeys || Object.keys(trustedKeys).length === 0) {
    if (!registry.signature) return;
    throw Object.assign(
      new Error(`Registry index carries signature (keyId="${registry.signature.keyId}"), but no trusted public keys are configured.`),
      { code: 'REGISTRY_SIGNATURE_INVALID' }
    );
  }
  if (!registry.signature || registry.signature.algorithm !== 'ed25519') {
    throw Object.assign(new Error('Trusted public keys are configured, but registry-index.json is unsigned.'), {
      code: 'REGISTRY_SIGNATURE_INVALID',
    });
  }
  const pubKey = trustedKeys[registry.signature.keyId];
  if (!pubKey) {
    throw Object.assign(
      new Error(`Registry index signed by untrusted keyId "${registry.signature.keyId}".`),
      { code: 'REGISTRY_SIGNATURE_INVALID' }
    );
  }
  const ok = await verifyEd25519Signature(
    pubKey,
    canonicalKitRegistryPayload({ format: registry.format, entries: registry.entries }),
    registry.signature.valueBase64
  );
  if (!ok) {
    throw Object.assign(new Error('Ed25519 signature verification failed on registry-index.json.'), {
      code: 'REGISTRY_SIGNATURE_INVALID',
    });
  }
}

export function scaffoldKitPackage(spec: string, targetRootDir: string): {
  readonly kitDir: string;
  readonly packageName: string;
  readonly id: string;
  readonly section: KitSection;
} {
  const parts = spec.split('/').filter(Boolean);
  if (parts.length !== 2) {
    throw new Error(`Expected "<section>/<kit-id>", got "${spec}".`);
  }
  const [sectionRaw, id] = parts as [string, string];
  if (!(KIT_SECTIONS as readonly string[]).includes(sectionRaw)) {
    throw new Error(`Unknown kit section "${sectionRaw}" (expected one of: ${KIT_SECTIONS.join(', ')}).`);
  }
  // The id also names the generated code's exports (`<id>Kit` in camelCase, `<ID>_KIT`), so it is
  // kebab-case words that start with a letter: `2fa`, `-x`, `x-` or `a--b` would make no identifier.
  if (id.length > 63 || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(id)) {
    throw new Error(
      `Invalid kit id "${id}" (expected lowercase kebab-case words, starting with a letter, at most 63 characters).`
    );
  }
  const section = sectionRaw as KitSection;
  const kitDir = join(resolve(targetRootDir), 'kits', section, id);
  if (existsSync(kitDir)) {
    throw new Error(`Kit directory "${kitDir}" already exists.`);
  }

  mkdirSync(join(kitDir, 'src'), { recursive: true });
  mkdirSync(join(kitDir, 'test'), { recursive: true });

  const packageName = `@neusym/kit-${id}`;
  const manifest: KitManifest = {
    id,
    version: '0.1.0',
    needs: { minLevel: 'review' },
    provides: [],
    requires: [],
    optional: [],
    owns: [],
    collections: [],
    runs: [],
    contributes: [],
    events: { publishes: [], listens: [] },
    configSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {},
    },
  };

  writeFileSync(join(kitDir, 'kit.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  writeFileSync(
    join(kitDir, 'package.json'),
    JSON.stringify(
      {
        name: packageName,
        version: '0.1.0',
        type: 'module',
        main: './dist/src/index.js',
        types: './dist/src/index.d.ts',
        exports: {
          '.': {
            types: './dist/src/index.d.ts',
            default: './dist/src/index.js',
          },
          './kit.json': './kit.json',
        },
        dependencies: {
          '@neusym/sdk': '^0.1.0',
        },
        devDependencies: {
          '@neusym/driver-bus-inproc': '^0.1.0',
          '@neusym/driver-store-memory': '^0.1.0',
          '@neusym/testkit': '^0.1.0',
        },
        license: 'Apache-2.0',
        files: ['dist/src', 'dist/kit.json', 'kit.json'],
        // Scoped packages publish as restricted unless told otherwise; `npm run check:licensing`
        // requires this on every Apache-2.0 package in the repository.
        publishConfig: { access: 'public' },
      },
      null,
      2
    ) + '\n',
    'utf8'
  );
  writeFileSync(
    join(kitDir, 'tsconfig.json'),
    JSON.stringify(
      {
        extends: '../../../tsconfig.base.json',
        compilerOptions: { rootDir: '.', outDir: './dist' },
        references: [{ path: '../../../core/sdk' }],
        include: ['src/**/*.ts', 'test/**/*.ts', 'kit.json'],
      },
      null,
      2
    ) + '\n',
    'utf8'
  );

  const camel = id.replace(/-([a-z0-9])/g, (_, ch: string) => ch.toUpperCase());
  writeFileSync(
    join(kitDir, 'src', 'index.ts'),
    [
      `import type { KitDefinition, KitManifest } from '@neusym/sdk';`,
      `import kitJson from '../kit.json' with { type: 'json' };`,
      ``,
      `export const ${id.toUpperCase().replace(/-/g, '_')}_KIT: KitManifest = kitJson as KitManifest;`,
      ``,
      `export const ${camel}Kit: KitDefinition = {`,
      `  manifest: ${id.toUpperCase().replace(/-/g, '_')}_KIT,`,
      `  create() {`,
      `    return {};`,
      `  },`,
      `};`,
      ``,
      `export default ${camel}Kit;`,
      ``,
    ].join('\n'),
    'utf8'
  );

  writeFileSync(
    join(kitDir, 'test', `${id}.test.ts`),
    [
      `import assert from 'node:assert/strict';`,
      `import { describe, it } from 'node:test';`,
      `import inprocBusDriver from '@neusym/driver-bus-inproc';`,
      `import memoryStoreDriver from '@neusym/driver-store-memory';`,
      `import type { DriverDefinition } from '@neusym/sdk';`,
      `import { bootKitInIsolation } from '@neusym/testkit';`,
      `import ${camel}Kit from '../src/index.js';`,
      ``,
      `describe('${packageName} (standalone isolation)', () => {`,
      `  it('boots cleanly in isolation', async () => {`,
      `    const h = await bootKitInIsolation(${camel}Kit, {`,
      `      driverDefinitions: new Map<string, DriverDefinition>([`,
      `        ['store', memoryStoreDriver],`,
      `        ['bus', inprocBusDriver],`,
      `      ]),`,
      `    });`,
      `    assert.ok(h.kernel);`,
      `    await h.stop();`,
      `  });`,
      `});`,
      ``,
    ].join('\n'),
    'utf8'
  );

  return { kitDir, packageName, id, section };
}

export function verifyKitDirectory(kitDir: string): {
  readonly valid: boolean;
  readonly id?: string;
  readonly errors: readonly string[];
} {
  const dir = resolve(kitDir);
  const errors: string[] = [];
  const manifestPath = join(dir, 'kit.json');
  const pkgPath = join(dir, 'package.json');
  const indexPath = join(dir, 'src', 'index.ts');

  if (!existsSync(manifestPath)) errors.push('Missing kit.json');
  if (!existsSync(pkgPath)) errors.push('Missing package.json');
  if (!existsSync(indexPath)) errors.push('Missing src/index.ts');
  if (errors.length > 0) return { valid: false, errors };

  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as KitManifest;
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
    name?: string;
    exports?: Record<string, unknown>;
    dependencies?: Record<string, string>;
  };
  const indexSrc = readFileSync(indexPath, 'utf8');

  if (!/^[a-z0-9-]+$/.test(manifest.id)) {
    errors.push(`Invalid manifest.id "${String(manifest.id)}"`);
  }
  if (pkg.name !== `@neusym/kit-${manifest.id}` && !pkg.name?.endsWith(`/kit-${manifest.id}`)) {
    errors.push(`package.json name "${String(pkg.name)}" must end with "kit-${manifest.id}"`);
  }
  if (!pkg.exports || !('./kit.json' in pkg.exports)) {
    errors.push('package.json must export "./kit.json"');
  }
  if (!/\bexport\s+default\b/.test(indexSrc)) {
    errors.push('src/index.ts must default-export a KitDefinition');
  }
  if (indexSrc.split(/\r?\n/).length > 500) {
    errors.push('src/index.ts exceeds 500-line ceiling');
  }
  const defaultErrs = validateConfigSchemaDefaults(manifest.configSchema, 'kit.json#configSchema');
  errors.push(...defaultErrs);

  for (const dep of Object.keys(pkg.dependencies ?? {})) {
    if (dep !== '@neusym/sdk' && !dep.startsWith('@neusym/contract-')) {
      errors.push(`Forbidden direct dependency "${dep}" in kit package.json`);
    }
  }

  return {
    valid: errors.length === 0,
    id: manifest.id,
    errors,
  };
}

export async function runKitCliSubcommand(
  sub: string | undefined,
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>
): Promise<{ exitCode: number; stdout: string }> {
  if (sub === 'init') {
    let dir = '.';
    const positional: string[] = [];
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '--dir') dir = args[++i] ?? '.';
      else positional.push(args[i]!);
    }
    const spec = positional[0];
    if (!spec) throw new Error('Usage: neusym kit init <section>/<kit-id> [--dir <rootDir>]');
    const created = scaffoldKitPackage(spec, dir);
    return { exitCode: 0, stdout: JSON.stringify(created, null, 2) };
  }

  if (sub === 'verify') {
    const kitDir = args[0];
    if (!kitDir) throw new Error('Usage: neusym kit verify <kitDir>');
    const res = verifyKitDirectory(kitDir);
    return { exitCode: res.valid ? 0 : 1, stdout: JSON.stringify(res, null, 2) };
  }

  if (sub === 'search') {
    let registryPath: string | undefined;
    const positional: string[] = [];
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '--registry') registryPath = args[++i];
      else positional.push(args[i]!);
    }
    if (!registryPath) throw new Error('Usage: neusym kit search <query> --registry <registry-index.json>');
    const query = (positional[0] ?? '').toLowerCase();
    const reg = JSON.parse(readFileSync(resolve(registryPath), 'utf8')) as SignedKitRegistryIndex;
    await verifyKitRegistrySignature(reg, parseTrustedPublicKeys(env.NEUSYM_TRUSTED_PUBKEYS));
    const matches = reg.entries.filter(
      (e) =>
        e.name.toLowerCase().includes(query) ||
        e.description.toLowerCase().includes(query) ||
        e.provides.some((p) => p.toLowerCase().includes(query))
    );
    return { exitCode: 0, stdout: JSON.stringify({ count: matches.length, entries: matches }, null, 2) };
  }

  if (sub === 'add') {
    let registryPath: string | undefined;
    let isolate = false;
    const positional: string[] = [];
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '--registry') registryPath = args[++i];
      else if (args[i] === '--isolate') isolate = true;
      else positional.push(args[i]!);
    }
    const pkgSpec = positional[0];
    const wsDir = resolve(positional[1] ?? '.');
    if (!pkgSpec) throw new Error('Usage: neusym kit add <pkg[@version]> [workspaceDir] [--registry <file>] [--isolate]');

    let resolvedSpec = pkgSpec;
    let kitShortId = pkgSpec.replace(/^@[^/]+\/kit-/, '').split('@')[0]!;
    if (registryPath) {
      const reg = JSON.parse(readFileSync(resolve(registryPath), 'utf8')) as SignedKitRegistryIndex;
      await verifyKitRegistrySignature(reg, parseTrustedPublicKeys(env.NEUSYM_TRUSTED_PUBKEYS));
      const baseName = pkgSpec.startsWith('@')
        ? pkgSpec.slice(0, pkgSpec.indexOf('@', 1) > 0 ? pkgSpec.indexOf('@', 1) : pkgSpec.length)
        : pkgSpec.split('@')[0]!;
      const entry = reg.entries.find((e) => e.name === baseName || e.name === pkgSpec);
      if (!entry) {
        throw Object.assign(new Error(`Package "${pkgSpec}" not found in verified registry index.`), {
          code: 'KIT_NOT_IN_REGISTRY',
        });
      }
      resolvedSpec = `${entry.name}@${entry.version}`;
      kitShortId = entry.name.replace(/^@[^/]+\/kit-/, '');
    }

    const wsFile = join(wsDir, 'workspace.json');
    const ws = JSON.parse(readFileSync(wsFile, 'utf8')) as WorkspaceConfig;
    const nextKits = ws.kits.includes(resolvedSpec) ? [...ws.kits] : [...ws.kits, resolvedSpec];
    const nextWs: WorkspaceConfig = {
      ...ws,
      kits: nextKits,
      ...(isolate
        ? {
            isolation: {
              ...(ws.isolation ?? {}),
              [kitShortId]: 'worker',
            },
          }
        : {}),
    };
    writeFileSync(wsFile, JSON.stringify(nextWs, null, 2) + '\n', 'utf8');
    return {
      exitCode: 0,
      stdout: JSON.stringify(
        {
          added: resolvedSpec,
          workspaceFile: wsFile,
          isolated: isolate,
          configSha256: sha256Hex(stableJson(nextWs)),
        },
        null,
        2
      ),
    };
  }

  throw new Error(`Unknown kit subcommand "${String(sub)}" (expected init, verify, search, or add).`);
}

export function resolveKitParentDir(kitManifestPath: string): string {
  return dirname(resolve(kitManifestPath));
}
