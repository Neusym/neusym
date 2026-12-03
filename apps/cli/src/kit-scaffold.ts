import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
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
import {
  assertSpecVersion,
  computePackageDigest,
  isLibPackageName,
  parsePackageSpec,
  parseTrustedPublicKeys,
  readJsonFile,
  resolvePackageEntry,
  resolvePackagePath,
  versionSatisfies,
} from '@neusym/loader';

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
  // Own keys only: a keyId of `constructor` or `__proto__` must not find something inherited.
  const keyId = registry.signature.keyId;
  const pubKey = Object.hasOwn(trustedKeys, keyId) ? trustedKeys[keyId] : undefined;
  if (typeof pubKey !== 'string' || pubKey.length === 0) {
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

/**
 * Where a package's source, home page and issues are, from the repository's root package.json
 * (`repository.url`, as `git+https://<host>/<org>/<repo>.git`): the fields `npm run check:licensing`
 * requires of every open-source package, and npm shows. Nothing without a root package.json naming
 * its repository.
 */
function repositoryFields(rootDir: string, packageDir: string): Record<string, unknown> {
  const rootPkgPath = join(rootDir, 'package.json');
  if (!existsSync(rootPkgPath)) return {};
  let repository: unknown;
  try {
    repository = (JSON.parse(readFileSync(rootPkgPath, 'utf8')) as { repository?: unknown }).repository;
  } catch {
    return {};
  }
  const url = typeof repository === 'string' ? repository : (repository as { url?: unknown } | undefined)?.url;
  if (typeof url !== 'string' || url.trim().length === 0) return {};
  const directory = relative(rootDir, packageDir).split(sep).join('/');
  const web = /^git\+(https:\/\/[^\s]+?)(?:\.git)?$/.exec(url.trim())?.[1];
  return {
    repository: { type: 'git', url, directory },
    ...(web ? { homepage: `${web}/tree/main/${directory}#readme`, bugs: { url: `${web}/issues` } } : {}),
  };
}

/** The packages a scaffolded kit and its test build against, where a repository holds them as projects. */
const SCAFFOLD_PROJECT_REFERENCES = ['core/sdk', 'core/testkit', 'drivers/store/memory', 'drivers/bus/inproc'];

/** A repository's shared compiler options, which a kit scaffolded inside it extends. */
const BASE_TSCONFIG = 'tsconfig.base.json';

/**
 * The Node type definitions a kit scaffolded outside such a repository declares, for its test's
 * `node:` imports: those of the oldest Node the platform runs on (`engines`).
 */
const STANDALONE_TYPES_NODE = '^22.14.0';

/**
 * The kit's tsconfig.json. In a repository with a shared `tsconfig.base.json` at its root (this one),
 * it extends that and references the projects the kit builds against that the repository has; anywhere
 * else it stands alone, with the base's compiler options inline, so no path leads out of the kit.
 */
function kitTsconfig(rootDir: string, kitDir: string): Record<string, unknown> {
  const include = ['src/**/*.ts', 'test/**/*.ts', 'kit.json'];
  const fromKit = (path: string): string => relative(kitDir, path).split(sep).join('/');
  const base = join(rootDir, BASE_TSCONFIG);
  if (existsSync(base)) {
    const references = SCAFFOLD_PROJECT_REFERENCES.filter((p) => existsSync(join(rootDir, p, 'tsconfig.json'))).map((p) => ({
      path: fromKit(join(rootDir, p)),
    }));
    return {
      extends: fromKit(base),
      compilerOptions: { rootDir: '.', outDir: './dist' },
      ...(references.length > 0 ? { references } : {}),
      include,
    };
  }
  return {
    compilerOptions: {
      target: 'ES2022',
      module: 'NodeNext',
      moduleResolution: 'NodeNext',
      lib: ['ES2022'],
      types: ['node'],
      strict: true,
      noUncheckedIndexedAccess: true,
      verbatimModuleSyntax: true,
      isolatedModules: true,
      resolveJsonModule: true,
      declaration: true,
      sourceMap: true,
      skipLibCheck: true,
      forceConsistentCasingInFileNames: true,
      rootDir: '.',
      outDir: './dist',
    },
    include,
  };
}

export function scaffoldKitPackage(
  spec: string,
  targetRootDir: string,
  options: {
    /** The package's npm description (default: one naming the kit and its section). */
    readonly description?: string;
  } = {}
): {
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
  const rootDir = resolve(targetRootDir);
  const kitDir = join(rootDir, 'kits', section, id);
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
        // npm shows it, and `npm run check:licensing` requires one of every package.
        description: options.description?.trim() || `The ${id} kit (${section}) for Neusym environments.`,
        dependencies: {
          '@neusym/sdk': '^0.1.0',
        },
        devDependencies: {
          '@neusym/driver-bus-inproc': '^0.1.0',
          '@neusym/driver-store-memory': '^0.1.0',
          '@neusym/testkit': '^0.1.0',
          // A repository with a base config has its own; a kit standing alone brings them.
          ...(existsSync(join(rootDir, BASE_TSCONFIG)) ? {} : { '@types/node': STANDALONE_TYPES_NODE }),
        },
        license: 'Apache-2.0',
        ...repositoryFields(rootDir, kitDir),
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
  writeFileSync(join(kitDir, 'tsconfig.json'), JSON.stringify(kitTsconfig(rootDir, kitDir), null, 2) + '\n', 'utf8');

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

  // What a kit may import (scripts/boundaries/rules.json, kits/*/*): the SDK, contract packages, and
  // lib packages (`@neusym/lib-*`, shared code the loader checks with the kit before it loads).
  for (const dep of Object.keys(pkg.dependencies ?? {})) {
    if (dep !== '@neusym/sdk' && !dep.startsWith('@neusym/contract-') && !isLibPackageName(dep)) {
      errors.push(
        `Forbidden direct dependency "${dep}" in kit package.json (a kit depends only on @neusym/sdk, @neusym/contract-* and @neusym/lib-* packages)`
      );
    }
  }

  return {
    valid: errors.length === 0,
    id: manifest.id,
    errors,
  };
}

/**
 * The workspace with `spec` in its kits: in place of a spec of the same package (one package is
 * listed once), else at the end; and, given the kit's id, run in a worker isolate.
 */
function withKitAdded(ws: WorkspaceConfig, spec: string, isolateKitId: string | undefined): WorkspaceConfig {
  const name = parsePackageSpec(spec).name;
  const at = ws.kits.findIndex((k) => parsePackageSpec(k).name === name);
  const kits = at < 0 ? [...ws.kits, spec] : ws.kits.map((k, i) => (i === at ? spec : k));
  return {
    ...ws,
    kits,
    ...(isolateKitId !== undefined ? { isolation: { ...(ws.isolation ?? {}), [isolateKitId]: 'worker' } } : {}),
  };
}

/**
 * Runs `neusym kit <sub>`. `fallbackRoot` is where packages a workspace does not install itself are
 * resolved from (`kit add` reads the installed kit's kit.json and digest), as for the other commands.
 */
export async function runKitCliSubcommand(
  sub: string | undefined,
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  fallbackRoot?: string
): Promise<{ exitCode: number; stdout: string }> {
  if (sub === 'init') {
    let dir = '.';
    let description: string | undefined;
    const positional: string[] = [];
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '--dir') dir = args[++i] ?? '.';
      else if (args[i] === '--description') description = args[++i];
      else positional.push(args[i]!);
    }
    const spec = positional[0];
    if (!spec) throw new Error('Usage: neusym kit init <section>/<kit-id> [--dir <rootDir>] [--description <text>]');
    const created = scaffoldKitPackage(spec, dir, description !== undefined ? { description } : {});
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
    const fallbackDirs = fallbackRoot !== undefined ? [resolve(fallbackRoot)] : [];

    let resolvedSpec = pkgSpec;
    let listed: RegistryKitEntry | undefined;
    if (registryPath) {
      const reg = JSON.parse(readFileSync(resolve(registryPath), 'utf8')) as SignedKitRegistryIndex;
      await verifyKitRegistrySignature(reg, parseTrustedPublicKeys(env.NEUSYM_TRUSTED_PUBKEYS));
      const requested = parsePackageSpec(pkgSpec);
      listed = reg.entries.find((e) => e.name === requested.name);
      if (!listed) {
        throw Object.assign(new Error(`Package "${pkgSpec}" not found in verified registry index.`), {
          code: 'KIT_NOT_IN_REGISTRY',
        });
      }
      // The index pins one version: a spec asking for another is refused, not silently replaced.
      if (requested.version !== undefined && !versionSatisfies(listed.version, requested.version)) {
        throw Object.assign(
          new Error(`The verified registry index lists "${listed.name}" at ${listed.version}, not "${requested.version}".`),
          { code: 'KIT_NOT_IN_REGISTRY' }
        );
      }
      resolvedSpec = `${listed.name}@${listed.version}`;
    }

    // The installed package, where the workspace loads it from: its kit.json names the kit (the key
    // `isolation` uses), and with --registry its files must have the digest the signed index lists.
    let kitId: string | undefined;
    if (listed !== undefined || isolate) {
      let manifestPath: string;
      try {
        manifestPath = resolvePackagePath(resolvedSpec, 'kit.json', wsDir, fallbackDirs);
      } catch (err) {
        throw Object.assign(
          new Error(
            `Kit package "${parsePackageSpec(resolvedSpec).name}" is not installed where ${wsDir} loads it from; install it first ` +
              `(${listed !== undefined ? 'its digest is checked against the registry index' : '--isolate needs the kit id its kit.json declares'}). ` +
              (err instanceof Error ? err.message : String(err))
          ),
          { code: 'KIT_NOT_INSTALLED' }
        );
      }
      const manifest = readJsonFile<KitManifest>(manifestPath);
      assertSpecVersion(resolvedSpec, manifest.version, 'Kit');
      kitId = manifest.id;
      if (listed !== undefined) {
        const digest = computePackageDigest(dirname(manifestPath), resolvePackageEntry(resolvedSpec, wsDir, fallbackDirs, 'Kit'));
        const expected = (listed.digestSha256 ?? '').trim().toLowerCase().replace(/^sha256:/, '');
        if (!/^[0-9a-f]{64}$/.test(expected) || digest !== `sha256:${expected}`) {
          throw Object.assign(
            new Error(
              `Kit package "${listed.name}@${listed.version}" as installed has digest ${digest}, but the verified registry index lists ` +
                `${listed.digestSha256 ? `sha256:${expected}` : 'none'}: the installed files are not the ones the registry signed.`
            ),
            { code: 'KIT_DIGEST_MISMATCH' }
          );
        }
      }
    }

    const wsFile = join(wsDir, 'workspace.json');
    const ws = JSON.parse(readFileSync(wsFile, 'utf8')) as WorkspaceConfig;
    const nextWs = withKitAdded(ws, resolvedSpec, isolate ? kitId : undefined);
    writeFileSync(wsFile, JSON.stringify(nextWs, null, 2) + '\n', 'utf8');
    return {
      exitCode: 0,
      stdout: JSON.stringify(
        {
          added: resolvedSpec,
          ...(kitId !== undefined ? { kitId } : {}),
          workspaceFile: wsFile,
          isolated: isolate,
          ...(listed !== undefined ? { digestVerified: true } : {}),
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
