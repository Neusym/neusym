import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { sha256Hex, stableJson } from '@neusym/sdk';
import { isScriptFile, outsideRelativeImports } from './package-imports.js';
import type { WorkerKitIsolateOptions } from './worker-kit-host.js';

// Checking a package before its code is imported: the digest of its files, the verifiers a host
// composes (a digest lock, supply-chain@1), and the parity of its exported manifest with the one on disk.

export const CODE_PACKAGE_SYMLINK_FORBIDDEN = 'PACKAGE_SYMLINK_FORBIDDEN' as const;
export const CODE_PACKAGE_UNSUPPORTED_FILE_TYPE = 'PACKAGE_UNSUPPORTED_FILE_TYPE' as const;
export const CODE_PACKAGE_ENTRY_OUTSIDE = 'PACKAGE_ENTRY_OUTSIDE' as const;
export const CODE_PACKAGE_MANIFEST_MISMATCH = 'PACKAGE_MANIFEST_MISMATCH' as const;
export const CODE_PACKAGE_CONTRACT_MISMATCH = 'PACKAGE_CONTRACT_MISMATCH' as const;
export const CODE_PACKAGE_NOT_IN_LOCK = 'PACKAGE_NOT_IN_LOCK' as const;
export const CODE_PACKAGE_DIGEST_MISMATCH = 'PACKAGE_DIGEST_MISMATCH' as const;

export interface PackageVerificationInput {
  readonly kind: 'kit' | 'driver' | 'connector' | 'contract' | 'lib' | 'pack';
  readonly packageName: string;
  readonly version: string;
  /** Deterministic `sha256:<64 hex>` digest computed from package files BEFORE dynamic `import()`. */
  readonly digest: string;
  readonly entryPath: string;
}

export interface PackageVerificationVerdict {
  readonly allowed: boolean;
  readonly code?: string;
  readonly reason?: string;
}

export type VerifyPackageFn = (
  pkg: PackageVerificationInput
) => Promise<PackageVerificationVerdict> | PackageVerificationVerdict;

/** Every verifier must allow. Returns the first denial. `undefined` when none is given. */
export function composePackageVerifiers(
  ...verifiers: readonly (VerifyPackageFn | undefined)[]
): VerifyPackageFn | undefined {
  const active = verifiers.filter((v): v is VerifyPackageFn => typeof v === 'function');
  if (active.length === 0) return undefined;
  if (active.length === 1) return active[0];
  return async (pkg) => {
    for (const verify of active) {
      const verdict = await verify(pkg);
      if (!verdict.allowed) return verdict;
    }
    return { allowed: true };
  };
}

export interface LoadPackageOptions {
  /** Optional pre-import supply-chain/integrity verifier; rejecting blocks `import()` before code runs. */
  readonly verifyPackage?: VerifyPackageFn;
  /**
   * Shared set of verified `contract.json` paths so each contract is verified once per boot. A path
   * joins it only after its check passed; loaders sharing the set wait on a check in progress. The
   * lib packages the kits, drivers and connectors depend on are recorded in it too (`lib:<folder>`).
   */
  readonly verifiedContracts?: Set<string>;
  /** Explicit execution isolation mode for a kit (`'inproc'` default or `'worker'` thread isolate). */
  readonly isolationMode?: 'inproc' | 'worker';
  /** Per-kit isolation map from `workspace.json#isolation`, keyed by kit manifest `id`. */
  readonly isolation?: Readonly<Record<string, 'inproc' | 'worker'>>;
  /** Optional resource and RPC timeout limits forwarded when `worker` isolation is selected. */
  readonly isolateOptions?: Omit<WorkerKitIsolateOptions, 'contracts'>;
}

const PACKAGE_DIGEST_SKIP_DIRS = new Set(['node_modules', '.git']);

/**
 * Computes a deterministic `sha256:<64 hex>` digest over every regular file inside a resolved
 * package folder (skipping only `node_modules` and `.git`) BEFORE any code is imported, and over
 * every file its scripts load by a relative path from outside that folder (a path connector that
 * imports `../../shared/lib.js`), keyed by its path from the folder (`../../shared/lib.js`). A
 * package that loads nothing from outside keeps the digest it had before those were counted.
 * Refuses any symlink (`PACKAGE_SYMLINK_FORBIDDEN`), special file (`PACKAGE_UNSUPPORTED_FILE_TYPE`),
 * or entry file outside the package directory (`PACKAGE_ENTRY_OUTSIDE`).
 */
export function computePackageDigest(packageDir: string, entryPath: string): string {
  const rawRoot = resolve(packageDir);
  if (!existsSync(rawRoot) || !statSync(rawRoot).isDirectory()) {
    throw Object.assign(
      new Error(`Package directory "${packageDir}" does not exist or is not a directory.`),
      { code: CODE_PACKAGE_ENTRY_OUTSIDE, path: rawRoot }
    );
  }
  const root = realpathSync(rawRoot);
  const resolvedEntry = resolve(entryPath);
  const files: Array<{ rel: string; full: string }> = [];
  const seen = new Set<string>();

  const walk = (dir: string): void => {
    for (const dirent of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, dirent.name);
      if (dirent.isSymbolicLink()) {
        throw Object.assign(
          new Error(`Symlink "${full}" is forbidden inside a verified package.`),
          { code: CODE_PACKAGE_SYMLINK_FORBIDDEN, path: full }
        );
      }
      if (dirent.isDirectory()) {
        if (PACKAGE_DIGEST_SKIP_DIRS.has(dirent.name)) continue;
        walk(full);
      } else if (dirent.isFile()) {
        if (seen.has(full)) continue;
        seen.add(full);
        const rel = relative(root, full).split('\\').join('/');
        files.push({ rel, full });
      } else {
        throw Object.assign(
          new Error(`Unsupported file type at "${full}" inside a verified package.`),
          { code: CODE_PACKAGE_UNSUPPORTED_FILE_TYPE, path: full }
        );
      }
    }
  };

  walk(root);

  let entryStat;
  try {
    entryStat = lstatSync(resolvedEntry);
  } catch {
    throw Object.assign(
      new Error(`Package entry "${entryPath}" does not exist.`),
      { code: CODE_PACKAGE_ENTRY_OUTSIDE, path: resolvedEntry }
    );
  }
  if (entryStat.isSymbolicLink() || !entryStat.isFile()) {
    throw Object.assign(
      new Error(`Package entry "${entryPath}" must be a regular file and must not be a symlink.`),
      { code: CODE_PACKAGE_ENTRY_OUTSIDE, path: resolvedEntry }
    );
  }
  const canonicalEntry = join(realpathSync(dirname(resolvedEntry)), basename(resolvedEntry));
  if (!seen.has(canonicalEntry)) {
    throw Object.assign(
      new Error(`Package entry "${entryPath}" is outside package directory "${packageDir}".`),
      { code: CODE_PACKAGE_ENTRY_OUTSIDE, path: resolvedEntry }
    );
  }

  // Scripts are read twice (scanned for imports, then hashed): kept from the first read.
  const scripts = new Map<string, Buffer>();
  const read = (full: string): Buffer => {
    let data = scripts.get(full);
    if (data === undefined) {
      data = readFileSync(full);
      if (isScriptFile(full)) scripts.set(full, data);
    }
    return data;
  };
  for (const full of outsideRelativeImports(
    files.filter((f) => isScriptFile(f.full)).map((f) => f.full),
    (realPath) => seen.has(realPath),
    (realPath) => read(realPath).toString('utf8')
  )) {
    files.push({ rel: relative(root, full).split('\\').join('/'), full });
  }

  files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  const lines = files.map((f) => `${f.rel}\u0000${sha256Hex(read(f.full).toString('base64'))}`);
  return `sha256:${sha256Hex(lines.join('\n'))}`;
}

/**
 * The checks started under each shared verified set, by key. Kits load in parallel over one set: a
 * second loader must wait for a check already running (and fail with it), never take the key as
 * verified while the check is still pending or after it failed.
 */
const sharedChecks = new WeakMap<Set<string>, Map<string, Promise<void>>>();

/**
 * Runs `check` for `key` once per shared verified set `seen` (a boot's): only a check that passed
 * adds `key` to `seen`; a failed one stays recorded, so every later loader of the boot is refused the
 * same way. Not exported from the package.
 */
export async function verifyOncePerSet(seen: Set<string>, key: string, check: () => Promise<void>): Promise<void> {
  if (seen.has(key)) return;
  let checks = sharedChecks.get(seen);
  if (!checks) {
    checks = new Map();
    sharedChecks.set(seen, checks);
  }
  let running = checks.get(key);
  if (!running) {
    running = (async () => {
      await check();
      seen.add(key);
    })();
    checks.set(key, running);
  }
  await running;
}

/** Refuses the package unless `verifyPackage` allows it (not exported from the package, like `assertManifestParity`). */
export async function runPackageVerification(
  verifyPackage: VerifyPackageFn | undefined,
  input: PackageVerificationInput
): Promise<void> {
  if (!verifyPackage) return;
  const verdict = await verifyPackage(input);
  if (!verdict.allowed) {
    throw Object.assign(
      new Error(
        verdict.reason ??
          `Package "${input.packageName}@${input.version}" (${input.kind}) refused by supply-chain verification.`
      ),
      { code: verdict.code ?? 'PACKAGE_INSTALL_DENIED', packageName: input.packageName, version: input.version }
    );
  }
}

export function assertManifestParity(
  kind: 'Kit' | 'Driver' | 'Connector',
  spec: string,
  jsonManifest: unknown,
  exportedManifest: unknown
): void {
  if (stableJson(exportedManifest) !== stableJson(jsonManifest)) {
    throw Object.assign(
      new Error(
        `${kind} package "${spec}" exported manifest does not match its JSON manifest on disk.`
      ),
      { code: CODE_PACKAGE_MANIFEST_MISMATCH, spec }
    );
  }
}
