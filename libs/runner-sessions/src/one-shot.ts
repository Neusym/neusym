import { createHash } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  type Stats,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import {
  CODE_UNKNOWN_RUNNER_WORKSPACE,
  assertSafeMountTarget,
  assertSafeRelativePath,
  assertSafeWorkspaceName,
  isExcludedSecretFileName,
  matchesSimplePattern,
  type RunnerExecRequest,
  type RunnerExecResult,
  type RunnerFilePatch,
  type RunnerMountSpec,
  type RunnerMountStrategy,
  type RunnerSnapshotStrategy,
  type RunnerWorkspaceSpec,
} from '@neusym/contract-runner';
import type { CommandOutcome } from './commands.js';
import { isRelativeSymlinkWithinTree, snapshotTree } from './session-tree.js';
import { copyFileWithStrategy } from './snapshot-pool.js';

/**
 * One-shot runs (`runner@1` `exec`) as every runner driver prepares them: check the request,
 * snapshot the base folder into a fresh work tree, write the request's files, lay out the mounts,
 * and diff the tree into patches once the command has ended. A driver only starts the command
 * (a container, a child process, a microVM) between `prepareOneShotWorkDir` and `finish`.
 */

/** How long a command may run when the request says nothing (runner@1's default). */
export const DEFAULT_COMMAND_TIMEOUT_MS = 10_000;
/** The longest a command may run, whatever it asks for, unless the driver is configured otherwise. */
export const DEFAULT_MAX_TIMEOUT_MS = 120_000;
/** Output kept per stream when the request sets no limit (runner@1's default). */
export const DEFAULT_MAX_OUTPUT_BYTES = 262_144;
export const DEFAULT_MAX_PATCH_FILE_BYTES = 1_048_576;
export const DEFAULT_MAX_PATCH_TOTAL_BYTES = 4_194_304;

export function finiteOr(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) ? value : fallback;
}

/**
 * The timeout a command runs with: the requested one, at least 1 ms and at most `maxTimeoutMs`. A
 * non-finite limit (NaN, Infinity) falls back to the default instead of disabling it (review #43).
 */
export function commandTimeoutMs(requested: number | undefined, maxTimeoutMs: number): number {
  return Math.max(1, Math.min(finiteOr(requested, DEFAULT_COMMAND_TIMEOUT_MS), maxTimeoutMs));
}

/** The output kept per stream: the requested limit (a non-finite one counts as none), never negative. */
export function commandMaxOutputBytes(requested: number | undefined): number {
  return Math.max(0, finiteOr(requested, DEFAULT_MAX_OUTPUT_BYTES));
}

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

export function assertValidHostMountPath(hostPath: string): void {
  if (
    typeof hostPath !== 'string' ||
    hostPath.length === 0 ||
    hostPath.includes('\0') ||
    hostPath.includes('\n') ||
    hostPath.includes('\r') ||
    hostPath.includes(':')
  ) {
    throw new Error(`Invalid runner mount hostPath "${String(hostPath)}".`);
  }
}

/** The configured mount roots that exist as folders, resolved (realpath). */
export function resolveMountRoots(roots: readonly string[] | undefined): readonly string[] {
  if (!roots || roots.length === 0) return [];
  const resolved: string[] = [];
  for (const r of roots) {
    if (typeof r !== 'string' || r.trim().length === 0 || !existsSync(r)) continue;
    const real = realpathSync(r);
    if (statSync(real).isDirectory()) resolved.push(real);
  }
  return resolved;
}

/**
 * Resolves a host folder a run may read: it must exist and be a folder, and with `requireRootCheck`
 * (a folder the request names, not the operator) lie inside one of `allowedRealRoots`.
 */
export function resolveAllowedHostDir(
  hostPath: string,
  allowedRealRoots: readonly string[],
  requireRootCheck: boolean
): string {
  assertValidHostMountPath(hostPath);
  if (!existsSync(hostPath)) {
    throw new Error(`Sandbox directory "${hostPath}" does not exist.`);
  }
  const real = realpathSync(hostPath);
  if (!statSync(real).isDirectory()) {
    throw new Error(`Sandbox path "${hostPath}" must be a directory.`);
  }
  if (requireRootCheck) {
    if (allowedRealRoots.length === 0) {
      throw new Error('Sandbox ad-hoc baseDir/mounts require configured allowedMountRoots.');
    }
    const inside = allowedRealRoots.some((root) =>
      root === sep ? real.startsWith(sep) : real === root || real.startsWith(root + sep)
    );
    if (!inside) {
      throw new Error(`Sandbox path "${hostPath}" is outside allowedMountRoots.`);
    }
  }
  return real;
}

/**
 * Copies a host folder into a work tree: regular files only (symlinks are left out), without the
 * excluded folders, patterns and secret files, recording each file's hash in `baselineHashes`.
 */
export function snapshotDirectory(options: {
  srcRoot: string;
  destRoot: string;
  excludeDirs: ReadonlySet<string>;
  excludePatterns: readonly string[];
  relativeMountTargets: ReadonlySet<string>;
  baselineHashes?: Map<string, string>;
  prefix?: string;
}): void {
  const { srcRoot, destRoot, excludeDirs, excludePatterns, relativeMountTargets, baselineHashes, prefix = '' } = options;
  for (const entry of readdirSync(srcRoot)) {
    const rel = prefix ? `${prefix}/${entry}` : entry;
    if (relativeMountTargets.has(rel)) continue;
    const srcFull = join(srcRoot, entry);
    const st = lstatSync(srcFull);
    if (st.isSymbolicLink()) {
      // Never follow symlinks when snapshotting a host directory into an isolated workspace
      continue;
    }
    if (st.isDirectory()) {
      if (excludeDirs.has(entry)) continue;
      if (excludePatterns.some((pat) => matchesSimplePattern(rel, pat))) continue;
      snapshotDirectory({
        srcRoot: srcFull,
        destRoot,
        excludeDirs,
        excludePatterns,
        relativeMountTargets,
        baselineHashes,
        prefix: rel,
      });
    } else if (st.isFile()) {
      if (isExcludedSecretFileName(rel)) continue;
      if (excludePatterns.some((pat) => matchesSimplePattern(rel, pat))) continue;
      const buf = readFileSync(srcFull);
      const destFull = join(destRoot, rel);
      mkdirSync(dirname(destFull), { recursive: true });
      writeFileSync(destFull, buf);
      baselineHashes?.set(rel, sha256(buf));
    }
  }
}

function hasIgnoredSegment(
  relPath: string,
  ignoreDirs: ReadonlySet<string>,
  relativeMountTargets: ReadonlySet<string>
): boolean {
  if (relativeMountTargets.has(relPath)) return true;
  const parts = relPath.split('/');
  let prefix = '';
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    prefix = prefix ? `${prefix}/${part}` : part;
    if (relativeMountTargets.has(prefix)) return true;
    if (i < parts.length - 1 && ignoreDirs.has(part)) return true;
  }
  return false;
}

/** Files larger than this are never hashed for patch extraction; a change to one is reported as truncated. */
const MAX_PATCH_HASH_SCAN_BYTES = 268_435_456;
const PATCH_HASH_CHUNK_BYTES = 1_048_576;

/**
 * Reads a workspace file that `lstat` reported as `st`, for patch extraction. It never follows a
 * symlink swapped in after the `lstat` (O_NOFOLLOW, then the same device and inode), and never
 * loads more than `maxBytes`: a larger file is hashed in chunks (up to MAX_PATCH_HASH_SCAN_BYTES)
 * so an unchanged one is still recognised. Returns `undefined` when the path no longer names that
 * file; `hash` is absent when the file is too large to hash.
 */
function readPatchFile(
  full: string,
  st: Stats,
  maxBytes: number
): { readonly hash?: string; readonly content?: Buffer } | undefined {
  let fd: number;
  try {
    fd = openSync(full, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  } catch {
    return undefined;
  }
  try {
    const fst = fstatSync(fd);
    if (!fst.isFile() || fst.ino !== st.ino || fst.dev !== st.dev) return undefined;
    if (fst.size <= maxBytes) {
      const content = readFileSync(fd);
      return content.byteLength <= maxBytes ? { hash: sha256(content), content } : { hash: sha256(content) };
    }
    if (fst.size > MAX_PATCH_HASH_SCAN_BYTES) return {};
    const hash = createHash('sha256');
    const chunk = Buffer.allocUnsafe(PATCH_HASH_CHUNK_BYTES);
    for (let n = readSync(fd, chunk, 0, chunk.length, null); n > 0; n = readSync(fd, chunk, 0, chunk.length, null)) {
      hash.update(chunk.subarray(0, n));
    }
    return { hash: hash.digest('hex') };
  } finally {
    closeSync(fd);
  }
}

/**
 * The files a run added, changed or deleted in `workDir` against `baselineHashes`, sorted by path:
 * symlinks, ignored folders and mount targets left out, and contents bounded per file and in total
 * (`patchesTruncated` says something was left out for size).
 */
export function collectPatchDiff(options: {
  workDir: string;
  baselineHashes: ReadonlyMap<string, string>;
  ignoreDirs: ReadonlySet<string>;
  relativeMountTargets: ReadonlySet<string>;
  maxPatchFileBytes: number;
  maxPatchTotalBytes: number;
}): { patches: readonly RunnerFilePatch[]; patchesTruncated: boolean } {
  const { workDir, baselineHashes, ignoreDirs, relativeMountTargets, maxPatchFileBytes, maxPatchTotalBytes } = options;
  const patches: RunnerFilePatch[] = [];
  const seenFiles = new Set<string>();
  const budget = { usedBytes: 0, truncated: false };

  const walk = (dir: string, prefix = ''): void => {
    for (const entry of readdirSync(dir)) {
      const rel = prefix ? `${prefix}/${entry}` : entry;
      if (relativeMountTargets.has(rel)) continue;
      const full = join(dir, entry);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) {
        // Never follow symlinks created inside untrusted workspaces
        continue;
      }
      if (st.isDirectory()) {
        if (ignoreDirs.has(entry)) continue;
        walk(full, rel);
      } else if (st.isFile()) {
        seenFiles.add(rel);
        const prevHash = baselineHashes.get(rel);
        // A new file over the per-file limit is never read (review #36).
        if (prevHash === undefined && st.size > maxPatchFileBytes) {
          budget.truncated = true;
          continue;
        }
        const read = readPatchFile(full, st, maxPatchFileBytes);
        if (read?.hash !== undefined && prevHash !== undefined && read.hash === prevHash) {
          continue;
        }
        const buf = read?.content;
        if (buf === undefined || budget.usedBytes + buf.byteLength > maxPatchTotalBytes) {
          budget.truncated = true;
          continue;
        }
        budget.usedBytes += buf.byteLength;
        patches.push({
          path: rel,
          kind: prevHash === undefined ? 'added' : 'modified',
          content: buf.toString('utf8'),
        });
      }
    }
  };

  walk(workDir);

  for (const rel of baselineHashes.keys()) {
    if (!seenFiles.has(rel) && !hasIgnoredSegment(rel, ignoreDirs, relativeMountTargets)) {
      patches.push({ path: rel, kind: 'deleted' });
    }
  }

  patches.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { patches, patchesTruncated: budget.truncated };
}

/**
 * Lays out workspace-relative mounts in a session work tree as private copies (see
 * `SessionExecutionHooks.prepareRelativeMounts`), for a driver whose command runs on the host or
 * may: a symlink to the host folder would let the command, running as a host user, write through it
 * into a mount that is read-only. 'copy' and 'link' alike keep the symlinks that stay inside the
 * mount.
 *
 * The files are those a base snapshot would take (no secret-named files, only symlinks that stay
 * inside the mount), copied as the session's `snapshotStrategy` says: a copy-on-write clone where
 * it asks for one, so a large mount (a dependency folder of tens of thousands of files) costs
 * metadata, not its bytes. They are never hashed: a mount target is never part of the session's
 * entries, its digest or its archive.
 */
export function copyRelativeMounts(
  workDir: string,
  mounts: readonly RunnerMountSpec[],
  options: { readonly snapshotStrategy?: RunnerSnapshotStrategy } = {}
): void {
  const strategy = options.snapshotStrategy ?? 'copy';
  for (const mount of mounts) {
    if (mount.target.startsWith('/')) continue;
    const destRoot = join(workDir, mount.target);
    rmSync(destRoot, { recursive: true, force: true });
    mkdirSync(destRoot, { recursive: true });
    copyMountTree(mount.hostPath, destRoot, strategy);
  }
}

/**
 * `snapshotTree`'s walk for a mount: the same files and links, copied by `strategy`, nothing
 * hashed. Each folder is made once, before its entries (an empty folder is kept, which a mount may
 * as well show), so a file costs a stat and a copy: the cost of a large mount is per file.
 */
function copyMountTree(srcRoot: string, destRoot: string, strategy: RunnerSnapshotStrategy): void {
  const walk = (srcDir: string, destDir: string, prefix: string): void => {
    for (const entry of readdirSync(srcDir)) {
      const rel = prefix ? `${prefix}/${entry}` : entry;
      const srcFull = join(srcDir, entry);
      const destFull = join(destDir, entry);
      const st = lstatSync(srcFull);
      if (st.isSymbolicLink()) {
        if (isExcludedSecretFileName(rel)) continue;
        const target = readlinkSync(srcFull);
        if (!isRelativeSymlinkWithinTree(rel, target)) continue;
        symlinkSync(target, destFull);
      } else if (st.isDirectory()) {
        mkdirSync(destFull);
        walk(srcFull, destFull, rel);
      } else if (st.isFile()) {
        if (isExcludedSecretFileName(rel)) continue;
        copyFileWithStrategy(srcFull, destFull, st.mode & 0o777, strategy);
      }
    }
  };
  if (existsSync(srcRoot)) walk(srcRoot, destRoot, '');
}

/** What a driver configures for its one-shot runs. */
export interface OneShotSettings {
  readonly workspaces: Readonly<Record<string, RunnerWorkspaceSpec>>;
  readonly allowedMountRoots?: readonly string[];
  readonly maxTimeoutMs: number;
  readonly defaultExcludeDirs: readonly string[];
  readonly defaultPatchIgnoreDirs: readonly string[];
  readonly extraSecretFilePatterns: readonly string[];
  readonly maxPatchFileBytes: number;
  readonly maxPatchTotalBytes: number;
}

/** What a driver accepts besides the shared checks. */
export interface OneShotRules {
  /** How the driver names itself when it refuses an empty command ("<name> exec command must be ..."). */
  readonly name: string;
  /** The driver's own mount refusals, run after the target and strategy checks, before the host folder is resolved. */
  readonly checkMount: (mount: RunnerMountSpec, readOnly: boolean) => void;
}

/** A mount a one-shot run accepted. */
export interface OneShotMount {
  /** The host folder, resolved (realpath). */
  readonly hostPath: string;
  readonly target: string;
  readonly readOnly: boolean;
  readonly strategy: RunnerMountStrategy;
}

/**
 * Each mount of `list` as a plain object, every field read once. A caller can hand over an object
 * whose getters or proxy traps answer differently each time: read twice, a target could pass the
 * checks as `assets` and then name `../../somewhere` where the work tree is laid out on the host.
 */
export function readMountSpecs(list: readonly RunnerMountSpec[] | undefined): readonly RunnerMountSpec[] {
  return [...(list ?? [])].map((m) => {
    const { hostPath, target, readOnly, strategy } = m;
    return {
      hostPath,
      target,
      ...(readOnly !== undefined ? { readOnly } : {}),
      ...(strategy !== undefined ? { strategy } : {}),
    };
  });
}

/**
 * A one-shot request as the run uses it: read once, checked, with its sources resolved and its
 * limits applied. Nothing after `planOneShotRun` reads the request again, so the values that were
 * checked are the values that run.
 */
export interface OneShotPlan {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly image?: string;
  readonly workspace?: RunnerWorkspaceSpec;
  /** The resolved folder the run starts from, the workspace's or the request's `baseDir`. */
  readonly baseDir?: string;
  /** The request's files as `[path, content]`, each path checked. */
  readonly files: readonly (readonly [string, string])[];
  readonly mounts: readonly OneShotMount[];
  /** The workspace-relative mount targets: never copied from the base, never patched. */
  readonly relativeMountTargets: ReadonlySet<string>;
  /** Folder names left out of the snapshot (defaults, the workspace's and the request's). */
  readonly excludeDirs: ReadonlySet<string>;
  readonly excludePatterns: readonly string[];
  /** Folder names left out of the patches; `undefined` when the request asked for none. */
  readonly patchIgnoreDirs?: ReadonlySet<string>;
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
  /** The caller's signal: the driver stops the command when it aborts. */
  readonly signal?: AbortSignal;
}

/** Checks a one-shot request and resolves what it runs on, without touching the disk but to read it. */
export function planOneShotRun(request: RunnerExecRequest, settings: OneShotSettings, rules: OneShotRules): OneShotPlan {
  const command = request.command;
  if (typeof command !== 'string' || command.trim().length === 0) {
    throw new Error(`${rules.name} exec command must be a non-empty string.`);
  }
  const workspaceName = request.workspace;
  const requestBaseDir = request.baseDir;
  if (workspaceName !== undefined && requestBaseDir !== undefined) {
    throw new Error('Runner exec request cannot specify both "workspace" and "baseDir".');
  }
  const cwd = request.cwd;
  if (cwd !== undefined) {
    assertSafeRelativePath(cwd);
  }

  const files = Object.entries(request.files ?? {});
  for (const [relPath] of files) {
    assertSafeRelativePath(relPath);
  }

  const allowedRealRoots = resolveMountRoots(settings.allowedMountRoots);

  let workspace: RunnerWorkspaceSpec | undefined;
  let baseDir: string | undefined;
  if (workspaceName !== undefined) {
    assertSafeWorkspaceName(workspaceName);
    workspace = Object.hasOwn(settings.workspaces, workspaceName) ? settings.workspaces[workspaceName] : undefined;
    if (!workspace) {
      throw Object.assign(new Error(`Unknown sandbox workspace "${workspaceName}".`), {
        code: CODE_UNKNOWN_RUNNER_WORKSPACE,
      });
    }
    baseDir = resolveAllowedHostDir(workspace.baseDir, allowedRealRoots, false);
  } else if (requestBaseDir !== undefined) {
    baseDir = resolveAllowedHostDir(requestBaseDir, allowedRealRoots, true);
  }

  const mounts: OneShotMount[] = [];
  const relativeMountTargets = new Set<string>();
  const seenTargets = new Set<string>();
  const registerMounts = (list: readonly RunnerMountSpec[], requireRootCheck: boolean): void => {
    for (const m of list) {
      assertSafeMountTarget(m.target);
      if (m.strategy !== undefined && m.strategy !== 'copy' && m.strategy !== 'link') {
        throw new Error(`Invalid sandbox mount strategy "${String(m.strategy)}".`);
      }
      const readOnly = m.readOnly !== false;
      rules.checkMount(m, readOnly);
      // One name per place: an absolute target is never under /workspace (assertSafeMountTarget),
      // so two mounts collide only when their targets are the same text.
      if (seenTargets.has(m.target)) {
        throw new Error(`Duplicate sandbox mount target "${m.target}".`);
      }
      seenTargets.add(m.target);
      const hostPath = resolveAllowedHostDir(m.hostPath, allowedRealRoots, requireRootCheck);
      mounts.push({ hostPath, target: m.target, readOnly, strategy: m.strategy ?? 'copy' });
      if (!m.target.startsWith('/')) relativeMountTargets.add(m.target);
    }
  };
  registerMounts(readMountSpecs(workspace?.mounts), false);
  registerMounts(readMountSpecs(request.mounts), true);

  const useBaseExcludes = request.replaceDefaultExcludes !== true && workspace?.replaceDefaultExcludes !== true;
  const excludeDirs = new Set<string>([
    ...(useBaseExcludes ? settings.defaultExcludeDirs : []),
    ...(workspace?.excludeDirs ?? []),
    ...(request.excludeDirs ?? []),
  ]);
  const useBasePatchIgnores =
    request.replaceDefaultPatchIgnores !== true && workspace?.replaceDefaultPatchIgnores !== true;
  const patchIgnoreDirs =
    request.extractPatch === true
      ? new Set<string>([
          ...(useBasePatchIgnores ? settings.defaultPatchIgnoreDirs : []),
          ...(workspace?.patchIgnoreDirs ?? []),
          ...excludeDirs,
          ...(request.patchIgnoreDirs ?? []),
        ])
      : undefined;
  const env = request.env;
  const image = request.image;
  const signal = request.signal;

  return {
    command,
    args: [...(request.args ?? [])],
    ...(cwd !== undefined ? { cwd } : {}),
    ...(env !== undefined ? { env: { ...env } } : {}),
    ...(image !== undefined ? { image } : {}),
    ...(workspace !== undefined ? { workspace } : {}),
    ...(baseDir !== undefined ? { baseDir } : {}),
    files,
    mounts,
    relativeMountTargets,
    excludeDirs,
    excludePatterns: [...settings.extraSecretFilePatterns, ...(workspace?.excludePatterns ?? [])],
    ...(patchIgnoreDirs !== undefined ? { patchIgnoreDirs } : {}),
    timeoutMs: commandTimeoutMs(request.timeoutMs, settings.maxTimeoutMs),
    maxOutputBytes: commandMaxOutputBytes(request.maxOutputBytes),
    ...(signal !== undefined ? { signal } : {}),
  };
}

/** A one-shot run's work tree, ready for its command. */
export interface OneShotWorkDir {
  readonly workDir: string;
  /**
   * The run's result: the command's outcome, how long the run took, and the patches it asked for.
   * `stopped`: the command was stopped (its caller's signal, the driver's close()), so like a
   * timed-out one its tree gives no patches.
   */
  finish(outcome: CommandOutcome, options?: { readonly stopped?: boolean }): RunnerExecResult;
  /** Removes the work tree. */
  dispose(): void;
}

/**
 * Builds the work tree of a planned run in a fresh folder named `<prefix>...` under the host's temp
 * folder: the base folder's files, then the request's files, then the relative mounts. A driver
 * that mounts the host folders into the guest (`mount-points`) gets an empty folder at each
 * target; one whose command may run on the host (`private-copies`) gets a copy it cannot write
 * through. Removes the folder again when any step fails.
 */
export function prepareOneShotWorkDir(
  plan: OneShotPlan,
  settings: OneShotSettings,
  options: { readonly prefix: string; readonly relativeMounts: 'mount-points' | 'private-copies' }
): OneShotWorkDir {
  const workDir = mkdtempSync(join(tmpdir(), options.prefix));
  const startedMs = Date.now();
  const baselineHashes = new Map<string, string>();

  try {
    if (plan.baseDir !== undefined) {
      snapshotDirectory({
        srcRoot: plan.baseDir,
        destRoot: workDir,
        excludeDirs: plan.excludeDirs,
        excludePatterns: plan.excludePatterns,
        relativeMountTargets: plan.relativeMountTargets,
        baselineHashes,
      });
    }

    for (const [relPath, content] of plan.files) {
      const full = join(workDir, relPath);
      mkdirSync(dirname(full), { recursive: true });
      const buf = Buffer.from(content, 'utf8');
      writeFileSync(full, buf);
      if (plan.baseDir === undefined) {
        baselineHashes.set(relPath, sha256(buf));
      }
    }

    if (options.relativeMounts === 'mount-points') {
      for (const relTarget of plan.relativeMountTargets) {
        rmSync(join(workDir, relTarget), { recursive: true, force: true });
        mkdirSync(join(workDir, relTarget), { recursive: true });
      }
    } else {
      // Materialize read-only relative mounts as private copies the command cannot write
      // through to the host: 'copy' leaves symlinks out, 'link' keeps those that stay inside
      // the mount (a symlink to the host folder itself would make the mount writable).
      for (const mount of plan.mounts) {
        if (mount.target.startsWith('/')) continue;
        const destRoot = join(workDir, mount.target);
        rmSync(destRoot, { recursive: true, force: true });
        mkdirSync(destRoot, { recursive: true });
        if (mount.strategy === 'link') {
          snapshotTree(mount.hostPath, destRoot, { excludeDirs: new Set(), excludePatterns: [] });
        } else {
          snapshotDirectory({
            srcRoot: mount.hostPath,
            destRoot,
            excludeDirs: new Set(),
            excludePatterns: [],
            relativeMountTargets: new Set(),
          });
        }
      }
    }

    if (plan.cwd !== undefined) {
      const cwdPath = join(workDir, plan.cwd);
      if (!existsSync(cwdPath) || !statSync(cwdPath).isDirectory()) {
        throw new Error(`Sandbox cwd "${plan.cwd}" does not exist as a directory.`);
      }
    }
  } catch (err) {
    rmSync(workDir, { recursive: true, force: true });
    throw err;
  }

  return {
    workDir,
    finish(outcome, options) {
      // A timed-out or stopped run's tree is not trusted for patches: a container may have been
      // stopped mid-write, or not at all if its removal failed, and descendants of a killed process
      // may still be writing to it (review #35, #38).
      const patchResult =
        plan.patchIgnoreDirs !== undefined && !outcome.timedOut && options?.stopped !== true
          ? collectPatchDiff({
              workDir,
              baselineHashes,
              ignoreDirs: plan.patchIgnoreDirs,
              relativeMountTargets: plan.relativeMountTargets,
              maxPatchFileBytes: settings.maxPatchFileBytes,
              maxPatchTotalBytes: settings.maxPatchTotalBytes,
            })
          : undefined;
      return {
        ...outcome,
        durationMs: Math.max(0, Date.now() - startedMs),
        ...(patchResult !== undefined
          ? {
              patches: patchResult.patches,
              ...(patchResult.patchesTruncated ? { patchesTruncated: true } : {}),
            }
          : {}),
      };
    },
    dispose() {
      rmSync(workDir, { recursive: true, force: true });
    },
  };
}
