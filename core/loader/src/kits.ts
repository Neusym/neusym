import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { mergeContractBundles } from '@neusym/kernel';
import type { KitDefinition, KitManifest } from '@neusym/sdk';
import { assertCarriedContractsMatch, dependencyContractSources, verifyContractDependencies } from './contracts.js';
import { verifyLibDependencies } from './libs.js';
import { assertSpecVersion, parsePackageSpec, readJsonFile, resolvePackageEntry, resolvePackagePath } from './resolve.js';
import { assertManifestParity, computePackageDigest, runPackageVerification, type LoadPackageOptions } from './verify.js';
import { createWorkerIsolatedKitDefinition } from './worker-kit-host.js';

// Loading a kit by package name: verified before its code is imported, then run in process or in a
// worker isolate as the workspace chooses.

export async function loadKitDefinition(
  spec: string,
  fromDir: string,
  fallbackDirs: readonly string[] = [],
  options: LoadPackageOptions = {}
): Promise<KitDefinition> {
  // Always read the JSON manifest and verify before importing so untrusted or mismatched code never executes.
  const manifestPath = resolvePackagePath(spec, 'kit.json', fromDir, fallbackDirs);
  const manifest = readJsonFile<KitManifest>(manifestPath);
  assertSpecVersion(spec, manifest.version, 'Kit');
  const entry = resolvePackageEntry(spec, fromDir, fallbackDirs, 'Kit');
  const pkgDir = dirname(manifestPath);
  const verifiedContracts = options.verifiedContracts ?? new Set<string>();
  if (options.verifyPackage) {
    await verifyContractDependencies(pkgDir, options.verifyPackage, verifiedContracts);
    await verifyLibDependencies(pkgDir, options.verifyPackage, verifiedContracts);
    await runPackageVerification(options.verifyPackage, {
      kind: 'kit',
      packageName: parsePackageSpec(spec).name,
      version: manifest.version,
      digest: computePackageDigest(pkgDir, entry),
      entryPath: entry,
    });
  }
  const effectiveIsolation = options.isolationMode ?? options.isolation?.[manifest.id] ?? 'inproc';
  if (effectiveIsolation === 'worker') {
    const contractSources = await dependencyContractSources(pkgDir, options.verifyPackage, verifiedContracts);
    const merged = mergeContractBundles(contractSources);
    return createWorkerIsolatedKitDefinition(entry, manifest, {
      ...options.isolateOptions,
      contracts: {
        ports: [...merged.portContracts.values()],
        points: [...merged.points.values()],
        events: [...merged.events.values()],
      },
    });
  }
  const mod = (await import(pathToFileURL(entry).href)) as { default?: unknown };
  const def = mod.default as Partial<KitDefinition> | undefined;
  if (!def || typeof def !== 'object' || !def.manifest || typeof def.create !== 'function') {
    throw new Error(`Kit package "${spec}" must default-export a KitDefinition ({ manifest, create }).`);
  }
  assertSpecVersion(spec, def.manifest.version, 'Kit');
  assertManifestParity('Kit', spec, manifest, def.manifest);
  await assertCarriedContractsMatch('Kit', spec, pkgDir, def.contracts, { ...options, verifiedContracts });
  return def as KitDefinition;
}
