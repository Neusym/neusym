import { createHash } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
  type Stats,
} from 'node:fs';
import { dirname, join } from 'node:path';
import {
  applyArchivesToTree,
  assertSafeRelativePath,
  CODE_SESSION_ARCHIVE_TOO_LARGE,
  CODE_SESSION_BASE_CHANGED,
  CODE_SESSION_UNREPRESENTABLE_ENTRY,
  CODE_SESSION_UNSAFE_SYMLINK,
  computeTreeDigest,
  DEFAULT_PATCH_IGNORE_DIRS,
  isExcludedSecretFileName,
  matchesSimplePattern,
  validateSessionArchive,
  type RunnerArchiveEntry,
  type RunnerSessionArchive,
  type RunnerTreeEntry,
} from '@nsym/contract-runner';

const HASH_CHUNK_BYTES = 1_048_576;

function sha256Buffer(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function sha256Utf8(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * True when `target` is a relative symlink target from `relPath` that stays inside the root
 * directory whatever the other links in the tree are: never absolute, no NUL or `\`, and `..` only
 * as leading segments, never more of them than `relPath` has parent directories.
 *
 * Normalizing the text is not enough: the kernel resolves `a/b/..` by following `a/b` first, so with
 * `a/b -> ..` the link `c -> a/b/..` lands above the root although its text normalizes to `a`. A `..`
 * that only ever follows other `..` segments climbs real directories from the link's own folder, and
 * the names after it only descend; if every link in a tree passes this check, each one, followed in
 * turn, ends inside the root.
 */
export function isRelativeSymlinkWithinTree(relPath: string, target: string): boolean {
  if (
    typeof target !== 'string' ||
    target.length === 0 ||
    target.startsWith('/') ||
    target.includes('\0') ||
    target.includes('\\')
  ) {
    return false;
  }
  let depth = relPath.split('/').length - 1;
  let sawName = false;
  for (const seg of target.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (sawName || depth === 0) return false;
      depth--;
    } else {
      sawName = true;
    }
  }
  return true;
}

/** One path in a tree as a resolver sees it. */
type TreeNode =
  | { readonly kind: 'dir' | 'file' | 'missing' }
  | { readonly kind: 'symlink'; readonly target: string };

/** Links followed before a path counts as a loop (Linux's MAXSYMLINKS). */
const MAX_SYMLINK_HOPS = 40;

/**
 * Follows `target` from the folder `fromDir` (segments under the root) the way the kernel does,
 * looking each component up with `lookup` and following every link on the way, including the last.
 * Returns the segments where it ends, or `undefined` when it leaves the root: an absolute target, a
 * `..` above the root, or a loop. A missing component is taken as a folder that may appear later.
 */
function resolveInsideRoot(
  lookup: (relPath: string) => TreeNode,
  fromDir: readonly string[],
  target: string,
  hops: { count: number } = { count: 0 }
): readonly string[] | undefined {
  if (target.startsWith('/')) return undefined;
  let at: readonly string[] = fromDir;
  for (const seg of target.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (at.length === 0) return undefined;
      at = at.slice(0, -1);
      continue;
    }
    const next = [...at, seg];
    const node = lookup(next.join('/'));
    if (node.kind === 'symlink') {
      if (++hops.count > MAX_SYMLINK_HOPS) return undefined;
      const landed = resolveInsideRoot(lookup, at, node.target, hops);
      if (landed === undefined) return undefined;
      at = landed;
    } else {
      at = next;
    }
  }
  return at;
}

function lstatOrUndefined(full: string): Stats | undefined {
  try {
    return lstatSync(full);
  } catch {
    return undefined;
  }
}

/** Looks a path up on disk without following links; a path under anything but a real folder is missing. */
function diskTreeNode(rootDir: string, relPath: string): TreeNode {
  const parts = relPath.split('/');
  let cur = rootDir;
  for (let i = 0; i < parts.length; i++) {
    cur = join(cur, parts[i]!);
    const st = lstatOrUndefined(cur);
    if (!st) return { kind: 'missing' };
    if (i < parts.length - 1) {
      if (!st.isDirectory()) return { kind: 'missing' };
    } else if (st.isSymbolicLink()) {
      return { kind: 'symlink', target: readlinkSync(cur) };
    } else {
      return { kind: st.isDirectory() ? 'dir' : 'file' };
    }
  }
  return { kind: 'dir' };
}

/** Relative paths of the symlinks under `rootDir`, not descending into `ignoreDirs`. */
function listSymlinks(rootDir: string, ignoreDirs: ReadonlySet<string>): readonly string[] {
  const out: string[] = [];
  const walk = (dir: string, prefix: string): void => {
    for (const name of readdirSync(dir)) {
      const rel = prefix ? `${prefix}/${name}` : name;
      const st = lstatSync(join(dir, name));
      if (st.isSymbolicLink()) out.push(rel);
      else if (st.isDirectory() && !ignoreDirs.has(name)) walk(join(dir, name), rel);
    }
  };
  if (existsSync(rootDir)) walk(rootDir, '');
  return out;
}

export interface SnapshotTreeOptions {
  readonly excludeDirs: ReadonlySet<string>;
  readonly excludePatterns: readonly string[];
  readonly relativeMountTargets?: ReadonlySet<string>;
  readonly maxFiles?: number;
}

/**
 * Copies a base host directory into `destRoot` preserving file permission bits (`mode & 0o777`)
 * and recreating in-tree relative symlinks while skipping escaping/absolute symlinks and excluded
 * secret files or directories.
 */
export function snapshotTree(
  srcRoot: string,
  destRoot: string,
  options: SnapshotTreeOptions
): readonly RunnerTreeEntry[] {
  const { excludeDirs, excludePatterns, relativeMountTargets = new Set<string>(), maxFiles } = options;
  const entries: RunnerTreeEntry[] = [];

  const walk = (srcDir: string, prefix = ''): void => {
    const names = readdirSync(srcDir).sort();
    for (const entry of names) {
      const rel = prefix ? `${prefix}/${entry}` : entry;
      if (relativeMountTargets.has(rel)) continue;
      const srcFull = join(srcDir, entry);
      const st = lstatSync(srcFull);
      if (st.isSymbolicLink()) {
        if (isExcludedSecretFileName(rel)) continue;
        if (excludePatterns.some((pat) => matchesSimplePattern(rel, pat))) continue;
        const target = readlinkSync(srcFull);
        if (!isRelativeSymlinkWithinTree(rel, target)) continue;
        if (maxFiles !== undefined && entries.length >= maxFiles) {
          throw Object.assign(new Error(`Session tree exceeds maxSessionFiles (${maxFiles}).`), {
            code: CODE_SESSION_ARCHIVE_TOO_LARGE,
          });
        }
        const destFull = join(destRoot, rel);
        mkdirSync(dirname(destFull), { recursive: true });
        symlinkSync(target, destFull);
        entries.push({
          path: rel,
          kind: 'symlink',
          sha256: sha256Utf8(target),
          symlinkTarget: target,
        });
      } else if (st.isDirectory()) {
        if (excludeDirs.has(entry)) continue;
        if (excludePatterns.some((pat) => matchesSimplePattern(rel, pat))) continue;
        walk(srcFull, rel);
      } else if (st.isFile()) {
        if (isExcludedSecretFileName(rel)) continue;
        if (excludePatterns.some((pat) => matchesSimplePattern(rel, pat))) continue;
        if (maxFiles !== undefined && entries.length >= maxFiles) {
          throw Object.assign(new Error(`Session tree exceeds maxSessionFiles (${maxFiles}).`), {
            code: CODE_SESSION_ARCHIVE_TOO_LARGE,
          });
        }
        const buf = readFileSync(srcFull);
        const mode = st.mode & 0o777;
        const destFull = join(destRoot, rel);
        mkdirSync(dirname(destFull), { recursive: true });
        writeFileSync(destFull, buf);
        chmodSync(destFull, mode);
        entries.push({
          path: rel,
          kind: 'file',
          mode,
          sha256: sha256Buffer(buf),
        });
      }
    }
  };

  if (existsSync(srcRoot)) {
    walk(srcRoot);
  }
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return entries;
}

/**
 * Safely hashes a regular file without following symlinks (`O_NOFOLLOW` + matching `dev`/`ino`).
 */
function hashRegularFileNoFollow(full: string, st: Stats): { readonly sha256: string; readonly mode: number } {
  const fd = openSync(full, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  try {
    const fst = fstatSync(fd);
    if (!fst.isFile() || fst.ino !== st.ino || fst.dev !== st.dev) {
      throw Object.assign(new Error(`Session file "${full}" changed type during scan.`), {
        code: CODE_SESSION_UNREPRESENTABLE_ENTRY,
      });
    }
    const hash = createHash('sha256');
    const chunk = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
    for (let n = readSync(fd, chunk, 0, chunk.length, null); n > 0; n = readSync(fd, chunk, 0, chunk.length, null)) {
      hash.update(chunk.subarray(0, n));
    }
    return { sha256: hash.digest('hex'), mode: fst.mode & 0o777 };
  } finally {
    closeSync(fd);
  }
}

/** Reads a regular file safely (`O_NOFOLLOW`), refusing files larger than `maxBytes`. */
export function readSessionFileNoFollow(full: string, maxBytes: number): Buffer {
  const st = lstatSync(full);
  if (!st.isFile()) {
    throw Object.assign(new Error(`Session entry "${full}" is not a regular file.`), {
      code: CODE_SESSION_UNREPRESENTABLE_ENTRY,
    });
  }
  const fd = openSync(full, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  try {
    const fst = fstatSync(fd);
    if (!fst.isFile() || fst.ino !== st.ino || fst.dev !== st.dev) {
      throw Object.assign(new Error(`Session file "${full}" changed during read.`), {
        code: CODE_SESSION_UNREPRESENTABLE_ENTRY,
      });
    }
    if (fst.size > maxBytes) {
      throw Object.assign(
        new Error(`Session archive exceeds byte limit (${fst.size} > ${maxBytes} remaining bytes).`),
        { code: CODE_SESSION_ARCHIVE_TOO_LARGE }
      );
    }
    const buf = readFileSync(fd);
    if (buf.byteLength > maxBytes) {
      throw Object.assign(
        new Error(`Session archive exceeds byte limit (${buf.byteLength} > ${maxBytes} remaining bytes).`),
        { code: CODE_SESSION_ARCHIVE_TOO_LARGE }
      );
    }
    return buf;
  } finally {
    closeSync(fd);
  }
}

export interface ScanTreeOptions {
  readonly ignoreDirs?: ReadonlySet<string>;
  readonly relativeMountTargets?: ReadonlySet<string>;
  readonly maxFiles?: number;
}

/**
 * Scans a session working tree using `lstat`, hashing files without following symlinks and
 * refusing unrepresentable special files (FIFOs, sockets, devices).
 */
export function scanTree(root: string, options: ScanTreeOptions = {}): readonly RunnerTreeEntry[] {
  const ignoreDirs = options.ignoreDirs ?? new Set<string>(DEFAULT_PATCH_IGNORE_DIRS);
  const relativeMountTargets = options.relativeMountTargets ?? new Set<string>();
  const maxFiles = options.maxFiles;
  const entries: RunnerTreeEntry[] = [];

  const walk = (dir: string, prefix = ''): void => {
    const names = readdirSync(dir).sort();
    for (const entry of names) {
      const rel = prefix ? `${prefix}/${entry}` : entry;
      if (relativeMountTargets.has(rel)) continue;
      const full = join(dir, entry);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) {
        if (maxFiles !== undefined && entries.length >= maxFiles) {
          throw Object.assign(new Error(`Session tree exceeds maxSessionFiles (${maxFiles}).`), {
            code: CODE_SESSION_ARCHIVE_TOO_LARGE,
          });
        }
        const target = readlinkSync(full);
        entries.push({
          path: rel,
          kind: 'symlink',
          sha256: sha256Utf8(target),
          symlinkTarget: target,
        });
      } else if (st.isDirectory()) {
        if (ignoreDirs.has(entry)) continue;
        walk(full, rel);
      } else if (st.isFile()) {
        if (maxFiles !== undefined && entries.length >= maxFiles) {
          throw Object.assign(new Error(`Session tree exceeds maxSessionFiles (${maxFiles}).`), {
            code: CODE_SESSION_ARCHIVE_TOO_LARGE,
          });
        }
        const { sha256, mode } = hashRegularFileNoFollow(full, st);
        entries.push({
          path: rel,
          kind: 'file',
          mode,
          sha256,
        });
      } else {
        throw Object.assign(
          new Error(`Unrepresentable filesystem entry "${rel}" in runner session.`),
          { code: CODE_SESSION_UNREPRESENTABLE_ENTRY, path: rel }
        );
      }
    }
  };

  if (existsSync(root)) {
    walk(root);
  }
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return entries;
}

/**
 * Produces lossless delta entries from `base` to `current`. Throws `SESSION_ARCHIVE_TOO_LARGE`
 * if total changed file bytes exceed `maxArchiveBytes` (no partial archive is ever returned).
 */
export function diffTrees(
  base: readonly RunnerTreeEntry[],
  current: readonly RunnerTreeEntry[],
  readContent: (relPath: string, maxBytesRemaining: number) => Buffer,
  maxArchiveBytes: number
): readonly RunnerArchiveEntry[] {
  const baseMap = new Map<string, RunnerTreeEntry>();
  for (const entry of base) baseMap.set(entry.path, entry);

  const curMap = new Map<string, RunnerTreeEntry>();
  for (const entry of current) curMap.set(entry.path, entry);

  const entries: RunnerArchiveEntry[] = [];
  let totalBytes = 0;

  for (const cur of current) {
    const prev = baseMap.get(cur.path);
    if (cur.kind === 'symlink') {
      if (!prev || prev.kind !== 'symlink' || prev.symlinkTarget !== cur.symlinkTarget) {
        entries.push({
          path: cur.path,
          kind: 'symlink',
          sha256: cur.sha256,
          symlinkTarget: cur.symlinkTarget!,
        });
      }
      continue;
    }

    const mode = (cur.mode ?? 0o644) & 0o777;
    if (prev && prev.kind === 'file' && prev.sha256 === cur.sha256) {
      if (((prev.mode ?? 0o644) & 0o777) !== mode) {
        entries.push({
          path: cur.path,
          kind: 'file',
          mode,
          sha256: cur.sha256,
        });
      }
      continue;
    }

    const remaining = maxArchiveBytes - totalBytes;
    if (remaining < 0) {
      throw Object.assign(new Error(`Session archive exceeds maxSessionArchiveBytes (${maxArchiveBytes}).`), {
        code: CODE_SESSION_ARCHIVE_TOO_LARGE,
      });
    }
    const buf = readContent(cur.path, remaining);
    if (buf.byteLength > remaining) {
      throw Object.assign(new Error(`Session archive exceeds maxSessionArchiveBytes (${maxArchiveBytes}).`), {
        code: CODE_SESSION_ARCHIVE_TOO_LARGE,
      });
    }
    totalBytes += buf.byteLength;
    const actualHash = sha256Buffer(buf);
    if (actualHash !== cur.sha256) {
      throw new Error(`Session file "${cur.path}" changed while exporting archive.`);
    }
    entries.push({
      path: cur.path,
      kind: 'file',
      mode,
      sha256: cur.sha256,
      contentBase64: buf.toString('base64'),
    });
  }

  for (const prev of base) {
    if (!curMap.has(prev.path)) {
      entries.push({ path: prev.path, kind: 'deleted' });
    }
  }

  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return entries;
}

function unsafeSymlinkError(message: string, relPath: string): Error {
  return Object.assign(new Error(message), { code: CODE_SESSION_UNSAFE_SYMLINK, path: relPath });
}

/** Ensures every parent directory component of `relPath` under `rootDir` is a real directory, never a symlink. */
function ensureRealParentDirs(rootDir: string, relPath: string, createMissing: boolean): void {
  const parts = relPath.split('/').slice(0, -1);
  let cur = rootDir;
  for (const seg of parts) {
    cur = join(cur, seg);
    if (existsSync(cur)) {
      const st = lstatSync(cur);
      if (st.isSymbolicLink()) {
        throw unsafeSymlinkError(
          `Refusing to traverse symlink parent directory "${cur}" while applying session archive.`,
          relPath
        );
      }
      if (!st.isDirectory()) {
        throw unsafeSymlinkError(`Parent path "${cur}" is not a directory while applying session archive.`, relPath);
      }
    } else if (createMissing) {
      mkdirSync(cur);
    }
  }
}

/**
 * Checks, before anything is written, that every parent of `entry` is a real directory when the
 * entry is applied. A parent the archive deletes is fine for a written entry: it was a file or a
 * link that becomes a directory, and everything below it is created fresh. A parent the archive
 * writes as a file or link is fine for a deleted entry, which goes first (a directory that becomes
 * a file or link).
 */
function assertParentsUsable(
  rootDir: string,
  entry: RunnerArchiveEntry,
  byPath: ReadonlyMap<string, RunnerArchiveEntry>
): void {
  const relPath = entry.path;
  const parts = relPath.split('/').slice(0, -1);
  let cur = rootDir;
  let prefix = '';
  for (const seg of parts) {
    prefix = prefix ? `${prefix}/${seg}` : seg;
    cur = join(cur, seg);
    const named = byPath.get(prefix);
    if (named?.kind === 'deleted') return;
    if (named !== undefined && entry.kind !== 'deleted') {
      throw new Error(`Archive entry "${relPath}" lies under "${prefix}", which the archive writes as a ${named.kind}.`);
    }
    const st = lstatOrUndefined(cur);
    if (!st) return;
    if (st.isSymbolicLink()) {
      throw unsafeSymlinkError(
        `Refusing to traverse symlink parent directory "${cur}" while applying session archive.`,
        relPath
      );
    }
    if (!st.isDirectory()) {
      throw unsafeSymlinkError(`Parent path "${cur}" is not a directory while applying session archive.`, relPath);
    }
  }
}

/**
 * The first file or link under the directory `full` (named `relPath`) that `isDeleted` does not
 * cover, or `undefined` when only (nested) directories would be left.
 */
function firstKeptEntryInside(full: string, relPath: string, isDeleted: (relPath: string) => boolean): string | undefined {
  for (const name of readdirSync(full)) {
    const childFull = join(full, name);
    const childRel = `${relPath}/${name}`;
    if (lstatSync(childFull).isDirectory()) {
      const inner = firstKeptEntryInside(childFull, childRel, isDeleted);
      if (inner !== undefined) return inner;
    } else if (!isDeleted(childRel)) {
      return childRel;
    }
  }
  return undefined;
}

export interface ApplySessionArchiveOptions {
  /**
   * `'reject-escaping'` (default) throws `SESSION_UNSAFE_SYMLINK` for a symlink that leaves `dir`:
   * one whose target is absolute or uses `..` past its leading segments (see
   * `isRelativeSymlinkWithinTree`), one that leaves `dir` once the links already in `dir` are
   * followed, and a change that would send a link already in `dir` (outside `ignoreDirs`) out of it.
   * `'preserve'` writes recorded symlink targets as-is.
   */
  readonly symlinks?: 'reject-escaping' | 'preserve';
  readonly ignoreDirs?: ReadonlySet<string>;
  readonly relativeMountTargets?: ReadonlySet<string>;
  readonly expectedBaseDigestSha256?: string;
  /** Default true: verifies the post-apply directory digest equals `archive.resultDigestSha256`. */
  readonly verifyResultDigest?: boolean;
}

/**
 * Applies a `RunnerSessionArchive` onto a directory on disk, verifying every parent path against
 * symlink traversal, verifying every written file's SHA-256, and verifying the resulting tree
 * digest matches `archive.resultDigestSha256`.
 *
 * Like `applyArchiveToTree`, a path may change between file (or link) and directory: a file whose
 * path becomes a directory is deleted before the directory is made, and a directory that becomes a
 * file or link is removed once the archive has deleted its files. Empty directories are not part of
 * a session tree, so they go with it; a directory that still holds anything the archive does not
 * delete (an ignored folder, for one) is never removed, and the archive is refused before any change.
 */
export function applySessionArchiveToDir(
  dir: string,
  archive: RunnerSessionArchive,
  options: ApplySessionArchiveOptions = {}
): { readonly resultDigestSha256: string; readonly entries: readonly RunnerTreeEntry[] } {
  validateSessionArchive(archive);
  if (
    options.expectedBaseDigestSha256 !== undefined &&
    archive.baseDigestSha256 !== options.expectedBaseDigestSha256
  ) {
    throw Object.assign(
      new Error(
        `Archive base digest mismatch: expected "${options.expectedBaseDigestSha256}", archive has "${archive.baseDigestSha256}".`
      ),
      { code: CODE_SESSION_BASE_CHANGED }
    );
  }
  const symlinkPolicy = options.symlinks ?? 'reject-escaping';
  const ignoreDirs = options.ignoreDirs ?? new Set<string>(DEFAULT_PATCH_IGNORE_DIRS);
  const relativeMountTargets = options.relativeMountTargets ?? new Set<string>();
  // Parents sort before their children, so a directory is made before anything goes into it.
  const entries = [...archive.entries].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const byPath = new Map<string, RunnerArchiveEntry>(entries.map((e) => [e.path, e]));
  const isDeletedByArchive = (relPath: string): boolean => byPath.get(relPath)?.kind === 'deleted';

  // Pre-validate everything before mutating the directory.
  for (const entry of entries) {
    assertSafeRelativePath(entry.path);
    assertParentsUsable(dir, entry, byPath);
    const onDisk = diskTreeNode(dir, entry.path);
    if (onDisk.kind !== 'dir') continue;
    if (entry.kind === 'deleted') {
      throw new Error(`Archive delete target "${entry.path}" is a directory.`);
    }
    if (entry.kind === 'file' && entry.contentBase64 === undefined) {
      throw new Error(`Mode-only archive entry "${entry.path}" does not match an existing regular file.`);
    }
    const kept = firstKeptEntryInside(join(dir, entry.path), entry.path, isDeletedByArchive);
    if (kept !== undefined) {
      throw new Error(
        `Cannot replace directory "${entry.path}" with a ${entry.kind}: "${kept}" is still inside and the archive does not delete it.`
      );
    }
  }

  if (symlinkPolicy === 'reject-escaping') {
    // The tree as it will be once the archive is applied: the archive's entries, the directories
    // they imply, and the disk for everything else.
    const impliedDirs = new Set<string>();
    for (const entry of entries) {
      if (entry.kind === 'deleted') continue;
      const parts = entry.path.split('/');
      for (let i = 1; i < parts.length; i++) impliedDirs.add(parts.slice(0, i).join('/'));
    }
    const after = (relPath: string): TreeNode => {
      if (impliedDirs.has(relPath)) return { kind: 'dir' };
      const named = byPath.get(relPath);
      if (named?.kind === 'symlink') return { kind: 'symlink', target: named.symlinkTarget! };
      if (named !== undefined) return { kind: named.kind === 'file' ? 'file' : 'missing' };
      const parts = relPath.split('/');
      for (let i = 1; i < parts.length; i++) {
        const prefix = parts.slice(0, i).join('/');
        // Below a path the archive turns into a file, a link or nothing, the disk no longer counts.
        if (byPath.has(prefix) && !impliedDirs.has(prefix)) return { kind: 'missing' };
      }
      return diskTreeNode(dir, relPath);
    };
    const before = (relPath: string): TreeNode => diskTreeNode(dir, relPath);
    const parentOf = (relPath: string): readonly string[] => relPath.split('/').slice(0, -1);

    for (const entry of entries) {
      if (entry.kind !== 'symlink') continue;
      const target = entry.symlinkTarget!;
      if (
        !isRelativeSymlinkWithinTree(entry.path, target) ||
        resolveInsideRoot(after, parentOf(entry.path), target) === undefined
      ) {
        throw unsafeSymlinkError(`Unsafe symlink target "${target}" at "${entry.path}".`, entry.path);
      }
    }
    // A link already in `dir` must not be sent out of it by what the archive changes (a directory
    // it passes through turned into a link, say).
    for (const relPath of listSymlinks(dir, ignoreDirs)) {
      if (byPath.has(relPath)) continue;
      const node = after(relPath);
      if (node.kind !== 'symlink') continue;
      if (
        resolveInsideRoot(before, parentOf(relPath), node.target) !== undefined &&
        resolveInsideRoot(after, parentOf(relPath), node.target) === undefined
      ) {
        throw unsafeSymlinkError(
          `Archive would send existing symlink "${relPath}" (-> "${node.target}") outside the directory.`,
          relPath
        );
      }
    }
  }

  // Apply deletions first, so a file or link that becomes a directory is gone before it is made.
  for (const entry of entries) {
    if (entry.kind !== 'deleted') continue;
    ensureRealParentDirs(dir, entry.path, false);
    const full = join(dir, entry.path);
    const st = lstatOrUndefined(full);
    if (st) {
      if (st.isDirectory()) {
        throw new Error(`Archive delete target "${entry.path}" is a directory.`);
      }
      unlinkSync(full);
    }
  }

  for (const entry of entries) {
    if (entry.kind === 'deleted') continue;
    ensureRealParentDirs(dir, entry.path, true);
    const full = join(dir, entry.path);
    let existingStat = lstatOrUndefined(full);
    const modeOnly = entry.kind === 'file' && entry.contentBase64 === undefined;
    if (existingStat?.isDirectory() && !modeOnly) {
      // A directory that becomes a file or link: its files were deleted above.
      const kept = firstKeptEntryInside(full, entry.path, () => false);
      if (kept !== undefined) {
        throw new Error(`Cannot replace directory "${entry.path}" with a ${entry.kind}: "${kept}" is still inside.`);
      }
      rmSync(full, { recursive: true });
      existingStat = undefined;
    }

    if (entry.kind === 'file') {
      const mode = (entry.mode ?? 0o644) & 0o777;
      if (entry.contentBase64 === undefined) {
        // Mode-only change: target must exist as a real file with matching SHA-256.
        if (!existingStat || existingStat.isSymbolicLink() || !existingStat.isFile()) {
          throw new Error(`Mode-only archive entry "${entry.path}" does not match an existing regular file.`);
        }
        const { sha256 } = hashRegularFileNoFollow(full, existingStat);
        if (sha256 !== entry.sha256) {
          throw new Error(
            `Mode-only archive entry "${entry.path}" sha256 mismatch: expected "${entry.sha256}", got "${sha256}".`
          );
        }
        chmodSync(full, mode);
      } else {
        const buf = Buffer.from(entry.contentBase64, 'base64');
        const actualHash = sha256Buffer(buf);
        if (actualHash !== entry.sha256) {
          throw new Error(
            `Archive file "${entry.path}" sha256 mismatch: expected "${entry.sha256}", got "${actualHash}".`
          );
        }
        if (existingStat?.isSymbolicLink()) {
          unlinkSync(full);
        }
        writeFileSync(full, buf);
        chmodSync(full, mode);
      }
    } else if (entry.kind === 'symlink') {
      if (existingStat) {
        unlinkSync(full);
      }
      symlinkSync(entry.symlinkTarget!, full);
    }
  }

  const finalEntries = scanTree(dir, { ignoreDirs, relativeMountTargets });
  const resultDigestSha256 = computeTreeDigest(finalEntries);
  if (options.verifyResultDigest !== false && resultDigestSha256 !== archive.resultDigestSha256) {
    throw new Error(
      `Applied session archive tree digest mismatch: expected "${archive.resultDigestSha256}", got "${resultDigestSha256}".`
    );
  }
  return { resultDigestSha256, entries: finalEntries };
}

/**
 * Validates and applies an ordered list of `RunnerSessionArchive`s onto a directory on disk.
 * Supports sequential chains and disjoint parallel fan-in via `applyArchivesToTree`, refusing
 * base drift (`CODE_SESSION_BASE_CHANGED`) or colliding paths (`CODE_SESSION_ARCHIVE_CONFLICT`)
 * before mutating any file on disk, and checking the resulting directory tree digest against
 * the pure merged tree digest.
 */
export function applySessionArchivesToDir(
  dir: string,
  baseEntries: readonly RunnerTreeEntry[],
  archives: readonly RunnerSessionArchive[],
  options: Omit<ApplySessionArchiveOptions, 'expectedBaseDigestSha256' | 'verifyResultDigest'> = {}
): { readonly resultDigestSha256: string; readonly entries: readonly RunnerTreeEntry[] } {
  const ignoreDirs = options.ignoreDirs ?? new Set<string>(DEFAULT_PATCH_IGNORE_DIRS);
  const relativeMountTargets = options.relativeMountTargets ?? new Set<string>();
  if (archives.length === 0) {
    const entries = scanTree(dir, { ignoreDirs, relativeMountTargets });
    return { resultDigestSha256: computeTreeDigest(entries), entries };
  }
  const initialBaseDigest = computeTreeDigest(baseEntries);
  if (archives.length === 1) {
    return applySessionArchiveToDir(dir, archives[0]!, {
      ...options,
      expectedBaseDigestSha256: initialBaseDigest,
      verifyResultDigest: true,
    });
  }
  const expectedFinalEntries = applyArchivesToTree(baseEntries, archives);
  const expectedFinalDigest = computeTreeDigest(expectedFinalEntries);

  let currentDigest = initialBaseDigest;
  for (const archive of archives) {
    const isSequential = archive.baseDigestSha256 === currentDigest;
    const applied = applySessionArchiveToDir(dir, archive, {
      ...options,
      ...(isSequential ? { expectedBaseDigestSha256: currentDigest } : {}),
      verifyResultDigest: isSequential,
    });
    currentDigest = applied.resultDigestSha256;
  }

  const finalEntries = scanTree(dir, { ignoreDirs, relativeMountTargets });
  const resultDigestSha256 = computeTreeDigest(finalEntries);
  if (resultDigestSha256 !== expectedFinalDigest) {
    throw new Error(
      `Applied session archives tree digest mismatch: expected "${expectedFinalDigest}", got "${resultDigestSha256}".`
    );
  }
  return { resultDigestSha256, entries: finalEntries };
}
