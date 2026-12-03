import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { mergeContractBundles, type ContractSource, type MergedContracts } from '@neusym/kernel';
import {
  stableJson,
  type CompositionRule,
  type ContractBundle,
  type EventContract,
  type ExtensionPointContract,
  type PortContract,
} from '@neusym/sdk';
import { readJsonFile, resolvePackageEntry, resolvePackagePath } from './resolve.js';
import {
  CODE_PACKAGE_CONTRACT_MISMATCH,
  computePackageDigest,
  runPackageVerification,
  type LoadPackageOptions,
  type VerifyPackageFn,
} from './verify.js';

// Contract packages (found by their `contract.json`): verifying them, reading the ports, points and
// events they define, and checking what a kit or driver carries in its code against them.

interface ContractJsonFile {
  port?: string;
  kind: string;
  audience?: 'kits' | 'host';
  capabilities?: readonly string[];
  members?: readonly string[];
  readMembers?: readonly string[];
  hostMembers?: readonly string[];
  tenantBinding?: PortContract['tenantBinding'];
  rules?: readonly string[];
  description?: string;
  points?: readonly ExtensionPointContract[];
  events?: readonly EventContract[];
}

/**
 * The contract checks started under each shared verified set, keyed by `contract.json` path. Kits
 * load in parallel over one set: a second loader must wait for a check already running (and fail
 * with it), never take the path as verified while the check is still pending or after it failed.
 */
const contractChecks = new WeakMap<Set<string>, Map<string, Promise<void>>>();

async function verifyContractPackage(
  depName: string,
  fromPkgDir: string,
  verifyPackage: VerifyPackageFn | undefined,
  seen: Set<string>
): Promise<{ contractPath: string; contractDir: string } | undefined> {
  let contractPath: string;
  try {
    contractPath = resolvePackagePath(depName, 'contract.json', fromPkgDir);
  } catch {
    return undefined;
  }
  const contractDir = dirname(contractPath);
  if (verifyPackage && !seen.has(contractPath)) {
    let checks = contractChecks.get(seen);
    if (!checks) {
      checks = new Map();
      contractChecks.set(seen, checks);
    }
    let check = checks.get(contractPath);
    if (!check) {
      check = (async () => {
        const pkgPath = join(contractDir, 'package.json');
        const pkg = existsSync(pkgPath)
          ? readJsonFile<{ name?: string; version?: string }>(pkgPath)
          : {};
        let entryPath: string;
        try {
          entryPath = resolvePackageEntry(depName, fromPkgDir, [], 'Contract');
        } catch {
          entryPath = contractPath;
        }
        await runPackageVerification(verifyPackage, {
          kind: 'contract',
          packageName: pkg.name ?? depName,
          version: pkg.version ?? '0.0.0',
          digest: computePackageDigest(contractDir, entryPath),
          entryPath,
        });
        // Only a check that passed marks the contract verified. A failed one stays in `checks`, so
        // every later loader of this boot is refused the same way.
        seen.add(contractPath);
      })();
      checks.set(contractPath, check);
    }
    await check;
  }
  return { contractPath, contractDir };
}

/**
 * Verifies every direct dependency of `pkgDir` that exports `contract.json`, using `seen`
 * (resolved `contract.json` paths) so each contract package is checked once per boot.
 */
export async function verifyContractDependencies(
  pkgDir: string,
  verifyPackage: VerifyPackageFn | undefined,
  seen: Set<string> = new Set()
): Promise<void> {
  if (!verifyPackage) return;
  const pkgPath = join(pkgDir, 'package.json');
  if (!existsSync(pkgPath)) return;
  const pkg = readJsonFile<{ dependencies?: Record<string, string> }>(pkgPath);
  for (const dep of Object.keys(pkg.dependencies ?? {})) {
    await verifyContractPackage(dep, pkgDir, verifyPackage, seen);
  }
}

/**
 * The contract one package dependency names, or `undefined` when the dependency is not a contract
 * package (it exports no `contract.json`). A port contract that declares composition rules gets them
 * from its package's code (`CONTRACT_RULES`); a contract that declares rules it cannot supply is refused.
 */
async function readContractPackage(
  depName: string,
  fromPkgDir: string,
  verifyPackage?: VerifyPackageFn,
  verifiedContracts?: Set<string>
): Promise<{ path: string; source: ContractSource } | undefined> {
  const verified = await verifyContractPackage(
    depName,
    fromPkgDir,
    verifyPackage,
    verifiedContracts ?? new Set<string>()
  );
  if (!verified) return undefined;
  const { contractPath } = verified;
  const cj = readJsonFile<ContractJsonFile>(contractPath);
  const ports: PortContract[] = [];
  if (cj.port && (cj.kind === 'driver' || cj.kind === 'kit')) {
    const declared = [...(cj.rules ?? [])].sort();
    let rules: readonly CompositionRule[] = [];
    if (declared.length > 0) {
      const entry = resolvePackageEntry(depName, fromPkgDir, [], 'Contract');
      const mod = (await import(pathToFileURL(entry).href)) as { CONTRACT_RULES?: readonly CompositionRule[] };
      rules = mod.CONTRACT_RULES ?? [];
      const exported = rules.map((r) => r.id).sort();
      if (stableJson(exported) !== stableJson(declared)) {
        throw new Error(
          `Contract package "${depName}" declares rules [${declared.join(', ')}] but exports [${exported.join(', ')}] as CONTRACT_RULES.`
        );
      }
    }
    ports.push({
      port: cj.port,
      kind: cj.kind,
      ...(cj.audience !== undefined ? { audience: cj.audience } : {}),
      capabilities: cj.capabilities ?? [],
      ...(cj.members !== undefined ? { members: cj.members } : {}),
      ...(cj.readMembers !== undefined ? { readMembers: cj.readMembers } : {}),
      ...(cj.hostMembers !== undefined ? { hostMembers: cj.hostMembers } : {}),
      ...(cj.tenantBinding !== undefined ? { tenantBinding: cj.tenantBinding } : {}),
      ...(rules.length > 0 ? { rules } : {}),
      ...(cj.description !== undefined ? { description: cj.description } : {}),
    });
  }
  return {
    path: contractPath,
    source: { source: depName, bundle: { ports, points: cj.points ?? [], events: cj.events ?? [] } },
  };
}

/** The contracts the contract packages `pkgDir` depends on define, each package once. */
export async function dependencyContractSources(
  pkgDir: string,
  verifyPackage: VerifyPackageFn | undefined,
  verifiedContracts: Set<string>
): Promise<ContractSource[]> {
  const pkgJsonPath = join(pkgDir, 'package.json');
  if (!existsSync(pkgJsonPath)) return [];
  const pkg = readJsonFile<{ dependencies?: Record<string, string> }>(pkgJsonPath);
  const sources: ContractSource[] = [];
  const seenPaths = new Set<string>();
  for (const dep of Object.keys(pkg.dependencies ?? {})) {
    const found = await readContractPackage(dep, pkgDir, verifyPackage, verifiedContracts);
    if (!found || seenPaths.has(found.path)) continue;
    seenPaths.add(found.path);
    sources.push(found.source);
  }
  return sources;
}

/**
 * Checks the contracts a kit or driver carries in its code (`contracts`, `contract`) against the
 * `contract.json` of the contract packages it depends on. `neusym plan` reads those files; boot merges
 * what the code carries. Every port, point and event the code carries must be one a contract package it
 * depends on defines, the same way (by the merge's own rules), or boot would enforce a contract plan
 * never showed: a port without its `hostMembers`, a point without `requiresAuthority`.
 */
export async function assertCarriedContractsMatch(
  kind: 'Kit' | 'Driver',
  spec: string,
  pkgDir: string,
  carried: ContractBundle | undefined,
  options: LoadPackageOptions
): Promise<void> {
  const carriedCount = (carried?.ports?.length ?? 0) + (carried?.points?.length ?? 0) + (carried?.events?.length ?? 0);
  if (!carried || carriedCount === 0) return;
  const refuse = (detail: string): Error =>
    Object.assign(
      new Error(`${kind} package "${spec}" carries contracts its contract packages do not define that way: ${detail}`),
      { code: CODE_PACKAGE_CONTRACT_MISMATCH, spec }
    );
  const sources = await dependencyContractSources(pkgDir, options.verifyPackage, options.verifiedContracts ?? new Set());
  const onDisk = mergeContractBundles(sources);
  try {
    mergeContractBundles([...sources, { source: `${kind.toLowerCase()}:${spec}`, bundle: carried }]);
  } catch (err) {
    throw refuse(err instanceof Error ? err.message : String(err));
  }
  const undefinedOnDisk = [
    ...(carried.ports ?? []).filter((pc) => !onDisk.portContracts.has(pc.port)).map((pc) => `port "${pc.port}"`),
    ...(carried.points ?? []).filter((pt) => !onDisk.points.has(pt.point)).map((pt) => `point "${pt.point}"`),
    ...(carried.events ?? []).filter((ev) => !onDisk.events.has(ev.type)).map((ev) => `event "${ev.type}"`),
  ];
  if (undefinedOnDisk.length > 0) {
    throw refuse(`${undefinedOnDisk.join(', ')} ${undefinedOnDisk.length === 1 ? 'is' : 'are'} in no contract.json of a package it depends on.`);
  }
}

export interface LoadWorkspaceContractsOptions {
  /** Kit package specs, as `workspace.json` lists them. */
  kitSpecs: readonly string[];
  /** Driver package specs (the selected profile bindings). */
  driverSpecs: readonly string[];
  fromDir: string;
  fallbackDirs?: readonly string[];
  /** Optional pre-import verifier invoked on every contract package before any code runs. */
  verifyPackage?: VerifyPackageFn;
}

/**
 * The contracts (ports, extension points, events) of a workspace, read from the contract packages
 * its kits and drivers declare as dependencies: no central registry and no naming convention, so a
 * third-party kit brings its own points and events in its own contract package. Merged by the same
 * rules the kernel uses at boot (`mergeContractBundles`): two different definitions of one port,
 * point or event are refused.
 */
export async function loadWorkspaceContracts(options: LoadWorkspaceContractsOptions): Promise<MergedContracts> {
  const fallbackDirs = options.fallbackDirs ?? [];
  const sources: ContractSource[] = [];
  const seen = new Set<string>();
  const verifiedContracts = new Set<string>();
  const visit = async (spec: string, manifest: 'kit.json' | 'driver.json'): Promise<void> => {
    const pkgDir = dirname(resolvePackagePath(spec, manifest, options.fromDir, fallbackDirs));
    const pkg = readJsonFile<{ dependencies?: Record<string, string> }>(join(pkgDir, 'package.json'));
    for (const dep of Object.keys(pkg.dependencies ?? {})) {
      const found = await readContractPackage(dep, pkgDir, options.verifyPackage, verifiedContracts);
      if (!found || seen.has(found.path)) continue;
      seen.add(found.path);
      sources.push(found.source);
    }
  };
  for (const spec of options.kitSpecs) await visit(spec, 'kit.json');
  for (const spec of options.driverSpecs) await visit(spec, 'driver.json');
  return mergeContractBundles(sources);
}
