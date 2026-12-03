import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  constants as fsConstants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import {
  isExcludedSecretFileName,
  matchesSimplePattern,
  type RunnerSnapshotStrategy,
  type RunnerTreeEntry,
} from '@neusym/contract-runner';
import { computeTreeDigest } from '@neusym/contract-runner';
import { snapshotTree } from './session-tree.js';

export const CODE_COW_UNSUPPORTED = 'RUNNER_COW_UNSUPPORTED' as const;

export interface SnapshotPoolOptions {
  readonly strategy: RunnerSnapshotStrategy;
  readonly poolDir: string;
  readonly maxEntries: number;
  readonly excludeDirs: ReadonlySet<string>;
  readonly excludePatterns: readonly string[];
  readonly relativeMountTargets?: ReadonlySet<string>;
  readonly maxFiles?: number;
}

const COW_FALLBACK_CODES = new Set(['EXDEV', 'ENOTSUP', 'EOPNOTSUPP', 'EINVAL', 'ENOSYS', 'EPERM']);

/**
 * Computes a lightweight deterministic fingerprint of a host base directory + snapshot filter options
 * so any host file modification, addition, deletion, or mode change invalidates the pool entry immediately.
 */
export function computeBaseTreeFingerprint(
  baseDir: string,
  excludeDirs: ReadonlySet<string>,
  excludePatterns: readonly string[],
  relativeMountTargets: ReadonlySet<string> = new Set()
): string {
  const hash = createHash('sha256');
  hash.update(`baseDir:${baseDir}\n`);
  hash.update(`excludeDirs:${[...excludeDirs].sort().join(',')}\n`);
  hash.update(`excludePatterns:${[...excludePatterns].sort().join(',')}\n`);
  hash.update(`mounts:${[...relativeMountTargets].sort().join(',')}\n`);

  const walk = (dir: string, prefix = ''): void => {
    const names = readdirSync(dir).sort();
    for (const entry of names) {
      const rel = prefix ? `${prefix}/${entry}` : entry;
      if (relativeMountTargets.has(rel)) continue;
      const full = join(dir, entry);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) {
        if (isExcludedSecretFileName(rel)) continue;
        if (excludePatterns.some((pat) => matchesSimplePattern(rel, pat))) continue;
        const target = readlinkSync(full);
        hash.update(`L\0${rel}\0${target}\n`);
      } else if (st.isDirectory()) {
        if (excludeDirs.has(entry)) continue;
        if (excludePatterns.some((pat) => matchesSimplePattern(rel, pat))) continue;
        walk(full, rel);
      } else if (st.isFile()) {
        if (isExcludedSecretFileName(rel)) continue;
        if (excludePatterns.some((pat) => matchesSimplePattern(rel, pat))) continue;
        hash.update(`F\0${rel}\0${st.size}\0${st.mtimeMs}\0${st.mode & 0o777}\n`);
      }
    }
  };

  if (existsSync(baseDir)) {
    walk(baseDir);
  }
  return hash.digest('hex').slice(0, 32);
}

function cloneTreeWithStrategy(srcRoot: string, destRoot: string, strategy: RunnerSnapshotStrategy): void {
  const useFiclone = strategy === 'cow' || strategy === 'auto';
  const walk = (srcDir: string, dstDir: string): void => {
    mkdirSync(dstDir, { recursive: true });
    for (const entry of readdirSync(srcDir).sort()) {
      const srcFull = join(srcDir, entry);
      const dstFull = join(dstDir, entry);
      const st = lstatSync(srcFull);
      if (st.isSymbolicLink()) {
        const target = readlinkSync(srcFull);
        symlinkSync(target, dstFull);
      } else if (st.isDirectory()) {
        walk(srcFull, dstFull);
      } else if (st.isFile()) {
        const mode = st.mode & 0o777;
        if (useFiclone) {
          try {
            copyFileSync(srcFull, dstFull, fsConstants.COPYFILE_FICLONE);
          } catch (err) {
            const code = (err as { code?: unknown } | null)?.code;
            if (strategy === 'auto' && typeof code === 'string' && COW_FALLBACK_CODES.has(code)) {
              copyFileSync(srcFull, dstFull);
            } else if (strategy === 'cow' && typeof code === 'string' && COW_FALLBACK_CODES.has(code)) {
              throw Object.assign(
                new Error(`Copy-on-write reflink failed for "${srcFull}" (${code}); use snapshotStrategy "auto" or "copy".`),
                { code: CODE_COW_UNSUPPORTED }
              );
            } else {
              throw err;
            }
          }
        } else {
          copyFileSync(srcFull, dstFull);
        }
        chmodSync(dstFull, mode);
      }
    }
  };
  walk(srcRoot, destRoot);
}

/** An evicted entry is renamed to `<prefix><pid>-<random>` in the pool, then deleted. */
const EVICTING_PREFIX = '.evicting-';

/**
 * Removes a pool entry without ever pulling files out from under a clone in another process: the
 * entry is renamed away in one step and only then deleted. A clone running from it meanwhile
 * either finished before the rename, from the whole tree, or fails with ENOENT on its next file
 * (and starts over from the base folder); deleting in place could instead let it copy a tree with
 * files already missing and no error.
 */
function removePoolEntry(poolDir: string, name: string): void {
  const away = join(poolDir, `${EVICTING_PREFIX}${process.pid}-${randomBytes(6).toString('hex')}`);
  try {
    renameSync(join(poolDir, name), away);
  } catch {
    return; // evicted by another process first
  }
  try {
    rmSync(away, { recursive: true, force: true });
  } catch {
    // another process's sweep is deleting it too; whatever is left goes in a later sweep
  }
}

function evictLruEntries(poolDir: string, keepKey: string, maxEntries: number): void {
  if (!existsSync(poolDir)) return;
  const entries: Array<{ readonly name: string; readonly mtimeMs: number }> = [];
  for (const name of readdirSync(poolDir)) {
    if (name.startsWith(EVICTING_PREFIX)) {
      // Left by an eviction that stopped between its rename and its delete.
      try {
        rmSync(join(poolDir, name), { recursive: true, force: true });
      } catch {
        // being deleted by its evictor right now
      }
      continue;
    }
    if (name === keepKey || name.startsWith('.tmp-')) continue;
    const entryDir = join(poolDir, name);
    try {
      const marker = join(entryDir, 'digest.txt');
      const st = existsSync(marker) ? statSync(marker) : statSync(entryDir);
      entries.push({ name, mtimeMs: st.mtimeMs });
    } catch {
      // ignore concurrent eviction
    }
  }
  const limit = Math.max(1, maxEntries) - 1;
  if (entries.length <= limit) return;
  entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
  const toDrop = entries.length - limit;
  for (let i = 0; i < toDrop; i++) {
    removePoolEntry(poolDir, entries[i]!.name);
  }
}

/**
 * Ensures a pre-warmed base snapshot exists in `options.poolDir` for `baseDir` and clones it
 * into `destDir` via kernel CoW reflinks (`COPYFILE_FICLONE`) with configurable fallback.
 */
export function materializeFromSnapshotPool(
  baseDir: string,
  destDir: string,
  options: SnapshotPoolOptions
): {
  readonly cacheKey: string;
  readonly poolHit: boolean;
  readonly entries: readonly RunnerTreeEntry[];
  readonly digestSha256: string;
} {
  mkdirSync(options.poolDir, { recursive: true });
  const cacheKey = computeBaseTreeFingerprint(
    baseDir,
    options.excludeDirs,
    options.excludePatterns,
    options.relativeMountTargets
  );
  const entryDir = join(options.poolDir, cacheKey);
  const treeDir = join(entryDir, 'tree');
  const entriesPath = join(entryDir, 'base-entries.json');
  const digestPath = join(entryDir, 'digest.txt');

  let poolHit = false;
  let entries: readonly RunnerTreeEntry[];
  let digestSha256: string;

  /** Copies the base folder itself into an emptied `destDir`, bypassing the pool. */
  const snapshotWithoutPool = (): {
    readonly cacheKey: string;
    readonly poolHit: boolean;
    readonly entries: readonly RunnerTreeEntry[];
    readonly digestSha256: string;
  } => {
    rmSync(destDir, { recursive: true, force: true });
    mkdirSync(destDir, { recursive: true });
    const fallbackEntries = snapshotTree(baseDir, destDir, {
      excludeDirs: options.excludeDirs,
      excludePatterns: options.excludePatterns,
      ...(options.relativeMountTargets !== undefined ? { relativeMountTargets: options.relativeMountTargets } : {}),
      ...(options.maxFiles !== undefined ? { maxFiles: options.maxFiles } : {}),
    });
    return {
      cacheKey,
      poolHit: false,
      entries: fallbackEntries,
      digestSha256: computeTreeDigest(fallbackEntries),
    };
  };

  try {
    if (existsSync(treeDir) && existsSync(entriesPath) && existsSync(digestPath)) {
      poolHit = true;
      entries = JSON.parse(readFileSync(entriesPath, 'utf8')) as RunnerTreeEntry[];
      digestSha256 = readFileSync(digestPath, 'utf8').trim();
      try {
        const now = new Date();
        utimesSync(digestPath, now, now);
      } catch {
        // best-effort LRU touch
      }
    } else {
      const tmpDir = join(options.poolDir, `.tmp-${process.pid}-${randomBytes(6).toString('hex')}`);
      const tmpTree = join(tmpDir, 'tree');
      mkdirSync(tmpTree, { recursive: true });
      try {
        entries = snapshotTree(baseDir, tmpTree, {
          excludeDirs: options.excludeDirs,
          excludePatterns: options.excludePatterns,
          ...(options.relativeMountTargets !== undefined ? { relativeMountTargets: options.relativeMountTargets } : {}),
          ...(options.maxFiles !== undefined ? { maxFiles: options.maxFiles } : {}),
        });
        digestSha256 = computeTreeDigest(entries);
        writeFileSync(join(tmpDir, 'base-entries.json'), JSON.stringify(entries), 'utf8');
        writeFileSync(join(tmpDir, 'digest.txt'), `${digestSha256}\n`, 'utf8');
        try {
          renameSync(tmpDir, entryDir);
        } catch {
          // Another concurrent caller populated `entryDir` first; drop our temp dir and reuse theirs.
          rmSync(tmpDir, { recursive: true, force: true });
          if (!existsSync(treeDir)) {
            // Retry once if previous winner was evicted
            mkdirSync(dirname(entryDir), { recursive: true });
            return snapshotWithoutPool();
          }
          poolHit = true;
        }
      } catch (err) {
        rmSync(tmpDir, { recursive: true, force: true });
        throw err;
      }
      evictLruEntries(options.poolDir, cacheKey, options.maxEntries);
    }

    cloneTreeWithStrategy(treeDir, destDir, options.strategy);
  } catch (err) {
    // Another process evicted the entry while it was read or cloned (an eviction renames the entry
    // away first, so this shows up as ENOENT, never as a tree with files missing): start over from
    // the base folder. A base folder that is itself gone fails again, from snapshotTree.
    if ((err as { code?: unknown } | null)?.code !== 'ENOENT') throw err;
    return snapshotWithoutPool();
  }
  return { cacheKey, poolHit, entries, digestSha256 };
}
