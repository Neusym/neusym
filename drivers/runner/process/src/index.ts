import { spawn, type ChildProcess } from 'node:child_process';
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
  readSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
  type Stats,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import {
  CODE_UNKNOWN_RUNNER_WORKSPACE,
  DEFAULT_EXCLUDE_DIRS,
  DEFAULT_PATCH_IGNORE_DIRS,
  RUNNER_CONTRACT,
  assertSafeMountTarget,
  assertSafeRelativePath,
  assertSafeWorkspaceName,
  isExcludedSecretFileName,
  matchesSimplePattern,
  type RunnerDriver,
  type RunnerExecRequest,
  type RunnerExecResult,
  type RunnerFilePatch,
  type RunnerMountSpec,
  type RunnerMountStrategy,
  type RunnerSnapshotStrategy,
  type RunnerWorkspaceSpec,
} from '@neusym/contract-runner';
import {
  createSessionManager,
  DEFAULT_MAX_SESSION_ARCHIVE_BYTES,
  DEFAULT_MAX_SESSION_FILES,
  DEFAULT_SESSION_TTL_MS,
  snapshotTree,
  type ExternalStructuredMerger,
} from '@neusym/driver-runner-docker';
import type { Clock, DriverDefinition, DriverManifest } from '@neusym/sdk';
import driverJson from '../driver.json' with { type: 'json' };

export const PROCESS_RUNNER_MANIFEST: DriverManifest = driverJson as DriverManifest;

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_OUTPUT_BYTES = 262_144;
const DEFAULT_MAX_PATCH_FILE_BYTES = 1_048_576;
const DEFAULT_MAX_PATCH_TOTAL_BYTES = 4_194_304;

export interface ProcessRunnerOptions {
  testOnly?: boolean;
  maxTimeoutMs?: number;
  maxPatchFileBytes?: number;
  maxPatchTotalBytes?: number;
  allowedMountRoots?: readonly string[];
  defaultExcludeDirs?: readonly string[];
  defaultPatchIgnoreDirs?: readonly string[];
  extraSecretFilePatterns?: readonly string[];
  workspaces?: Readonly<Record<string, RunnerWorkspaceSpec>>;
  sessionRootDir?: string;
  sessionTtlMs?: number;
  maxSessionArchiveBytes?: number;
  maxSessionFiles?: number;
  snapshotStrategy?: RunnerSnapshotStrategy;
  snapshotPoolDir?: string;
  snapshotPoolMaxEntries?: number;
  externalMerger?: ExternalStructuredMerger;
  clock?: Clock;
}

function finiteOr(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) ? value : fallback;
}

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function assertValidHostMountPath(hostPath: string): void {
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

function resolveMountRoots(roots: readonly string[] | undefined): readonly string[] {
  if (!roots || roots.length === 0) return [];
  const resolved: string[] = [];
  for (const r of roots) {
    if (typeof r !== 'string' || r.trim().length === 0 || !existsSync(r)) continue;
    const real = realpathSync(r);
    if (statSync(real).isDirectory()) resolved.push(real);
  }
  return resolved;
}

function resolveAllowedHostDir(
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

function snapshotDirectory(options: {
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
      // Never follow symlinks when snapshotting host trees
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

function collectPatchDiff(options: {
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

export function createProcessRunnerDriver(options: ProcessRunnerOptions = {}): RunnerDriver {
  if (options.testOnly === false) {
    throw new Error('runner-process is test-only and requires testOnly: true.');
  }
  const maxTimeoutMs = options.maxTimeoutMs ?? DEFAULT_MAX_TIMEOUT_MS;
  const maxPatchFileBytes = options.maxPatchFileBytes ?? DEFAULT_MAX_PATCH_FILE_BYTES;
  const maxPatchTotalBytes = options.maxPatchTotalBytes ?? DEFAULT_MAX_PATCH_TOTAL_BYTES;
  const defaultExcludeDirs = options.defaultExcludeDirs ?? DEFAULT_EXCLUDE_DIRS;
  const defaultPatchIgnoreDirs = options.defaultPatchIgnoreDirs ?? DEFAULT_PATCH_IGNORE_DIRS;
  const extraSecretFilePatterns = options.extraSecretFilePatterns ?? [];
  const configuredWorkspaces = options.workspaces ?? {};
  const sessionClock: Clock = options.clock ?? {
    nowMs: () => Date.now(),
    nowIso: () => new Date().toISOString(),
  };

  let ephemeralSessionRoot: string | undefined;
  /** Running session commands per session, each with the claim epoch that started it. */
  const activeChildren = new Map<string, Map<ChildProcess, number>>();
  /** Running one-shot `exec()` commands, stopped by `close()` like session commands. */
  const oneShotChildren = new Set<ChildProcess>();
  /** Forgets a session command that ended, and the session's entry once it has none left. */
  const untrackSessionChild = (sessionId: string, child: ChildProcess): void => {
    const running = activeChildren.get(sessionId);
    if (!running) return;
    running.delete(child);
    if (running.size === 0) activeChildren.delete(sessionId);
  };
  const killChild = (child: ChildProcess): void => {
    const groupKill = process.platform !== 'win32';
    if (groupKill && child.pid !== undefined) {
      try {
        process.kill(-child.pid, 'SIGKILL');
        return;
      } catch {
        // already gone
      }
    }
    try {
      child.kill('SIGKILL');
    } catch {
      // already gone
    }
  };

  const getSessionRoot = (): string => {
    if (options.sessionRootDir !== undefined) return options.sessionRootDir;
    ephemeralSessionRoot ??= mkdtempSync(join(tmpdir(), 'neusym-proc-sessions-'));
    return ephemeralSessionRoot;
  };

  let manager: ReturnType<typeof createSessionManager> | undefined;
  const getSessionManager = () => {
    manager ??= createSessionManager(
      {
        sessionRootDir: getSessionRoot(),
        sessionTtlMs: options.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS,
        maxSessionArchiveBytes: options.maxSessionArchiveBytes ?? DEFAULT_MAX_SESSION_ARCHIVE_BYTES,
        maxSessionFiles: options.maxSessionFiles ?? DEFAULT_MAX_SESSION_FILES,
        defaultImage: 'process',
        ...(options.allowedMountRoots !== undefined ? { allowedMountRoots: options.allowedMountRoots } : {}),
        ...(options.defaultExcludeDirs !== undefined ? { defaultExcludeDirs: options.defaultExcludeDirs } : {}),
        ...(options.defaultPatchIgnoreDirs !== undefined
          ? { defaultPatchIgnoreDirs: options.defaultPatchIgnoreDirs }
          : {}),
        ...(options.extraSecretFilePatterns !== undefined
          ? { extraSecretFilePatterns: options.extraSecretFilePatterns }
          : {}),
        allowWritableMounts: false,
        ...(options.snapshotStrategy !== undefined ? { snapshotStrategy: options.snapshotStrategy } : {}),
        ...(options.snapshotPoolDir !== undefined ? { snapshotPoolDir: options.snapshotPoolDir } : {}),
        ...(options.snapshotPoolMaxEntries !== undefined
          ? { snapshotPoolMaxEntries: options.snapshotPoolMaxEntries }
          : {}),
        ...(options.externalMerger !== undefined ? { externalMerger: options.externalMerger } : {}),
        workspaces: configuredWorkspaces,
        clock: sessionClock,
        validateMounts: (mounts) => {
          for (const m of mounts) {
            if (m.strategy !== undefined && m.strategy !== 'copy' && m.strategy !== 'link') {
              throw new Error(`Invalid sandbox mount strategy "${String(m.strategy)}".`);
            }
            if (m.readOnly === false) {
              throw new Error('runner-process does not support writable mounts.');
            }
            if (m.target.startsWith('/')) {
              throw new Error('runner-process supports only workspace-relative read-only mounts.');
            }
          }
        },
      },
      {
        stopSession: async (sessionId, maxEpoch) => {
          const children = activeChildren.get(sessionId);
          if (!children) return;
          // A newer holder's commands are never stopped on behalf of an older epoch.
          for (const [ch, epoch] of children) {
            if (epoch > maxEpoch) continue;
            killChild(ch);
            children.delete(ch);
          }
          if (children.size === 0) activeChildren.delete(sessionId);
        },
        prepareRelativeMounts: (workDir, mounts) => {
          for (const mount of mounts) {
            if (mount.target.startsWith('/')) continue;
            const destRoot = join(workDir, mount.target);
            rmSync(destRoot, { recursive: true, force: true });
            // 'copy' and 'link' alike: a symlink to the host folder would let the command, which
            // runs as this host user, write through it into a mount that is read-only.
            mkdirSync(destRoot, { recursive: true });
            snapshotTree(mount.hostPath, destRoot, {
              excludeDirs: new Set(),
              excludePatterns: [],
            });
          }
        },
        execCommand: async (meta, workDir, request, assertStillHeld) => {
          const timeoutMs = Math.max(
            1,
            Math.min(finiteOr(request.timeoutMs, DEFAULT_TIMEOUT_MS), maxTimeoutMs)
          );
          const maxOutputBytes = Math.max(0, finiteOr(request.maxOutputBytes, DEFAULT_MAX_OUTPUT_BYTES));
          const execCwd = request.cwd !== undefined ? join(workDir, request.cwd) : workDir;
          const cleanEnv: Record<string, string> = {
            PATH: process.env.PATH ?? '/usr/bin:/bin',
            ...(request.env ?? {}),
          };
          const startedMs = Date.now();
          if (request.signal?.aborted) {
            return {
              exitCode: null,
              stdout: '',
              stderr: '',
              stdoutTruncated: false,
              stderrTruncated: false,
              timedOut: false,
              durationMs: 0,
            };
          }
          assertStillHeld();
          const outcome = await new Promise<{
            exitCode: number | null;
            stdout: string;
            stderr: string;
            stdoutTruncated: boolean;
            stderrTruncated: boolean;
            timedOut: boolean;
          }>((resolvePromise, reject) => {
            const groupKill = process.platform !== 'win32';
            const child = spawn(request.command, [...(request.args ?? [])], {
              cwd: execCwd,
              env: cleanEnv,
              shell: false,
              stdio: ['ignore', 'pipe', 'pipe'],
              detached: groupKill,
            });
            let running = activeChildren.get(meta.sessionId);
            if (!running) {
              running = new Map();
              activeChildren.set(meta.sessionId, running);
            }
            running.set(child, meta.claimEpoch);

            const outChunks: Buffer[] = [];
            const errChunks: Buffer[] = [];
            let outBytes = 0;
            let errBytes = 0;
            let stdoutTruncated = false;
            let stderrTruncated = false;
            let timedOut = false;
            let aborted = false;

            const pushBounded = (
              chunks: Buffer[],
              chunk: Buffer,
              currentBytes: number,
              setTruncated: () => void
            ): number => {
              if (currentBytes >= maxOutputBytes) {
                setTruncated();
                return currentBytes;
              }
              const remaining = maxOutputBytes - currentBytes;
              if (chunk.length > remaining) {
                chunks.push(chunk.subarray(0, remaining));
                setTruncated();
                return maxOutputBytes;
              }
              chunks.push(chunk);
              return currentBytes + chunk.length;
            };

            // One decoder per stream: a character split across two chunks is passed on whole.
            const stdoutDecoder = new TextDecoder('utf-8');
            const streamStdout = (text: string): void => {
              if (!request.onStdout || text.length === 0) return;
              try {
                request.onStdout(text);
              } catch {
                // ignore callback errors
              }
            };
            const flushStdout = (): void => streamStdout(stdoutDecoder.decode());
            child.stdout.on('data', (chunk: Buffer) => {
              streamStdout(stdoutDecoder.decode(chunk, { stream: true }));
              outBytes = pushBounded(outChunks, chunk, outBytes, () => {
                stdoutTruncated = true;
              });
            });
            child.stderr.on('data', (chunk: Buffer) => {
              errBytes = pushBounded(errChunks, chunk, errBytes, () => {
                stderrTruncated = true;
              });
            });

            const timer = setTimeout(() => {
              timedOut = true;
              killChild(child);
            }, timeoutMs);

            const onAbort = (): void => {
              aborted = true;
              killChild(child);
            };
            request.signal?.addEventListener('abort', onAbort, { once: true });

            const cleanup = (): void => {
              clearTimeout(timer);
              request.signal?.removeEventListener('abort', onAbort);
              untrackSessionChild(meta.sessionId, child);
            };

            child.once('error', (err) => {
              cleanup();
              reject(err);
            });
            child.once('close', (code) => {
              flushStdout();
              cleanup();
              resolvePromise({
                exitCode: aborted ? null : code,
                stdout: Buffer.concat(outChunks).toString('utf8'),
                stderr: Buffer.concat(errChunks).toString('utf8'),
                stdoutTruncated,
                stderrTruncated,
                timedOut,
              });
            });
          });
          return {
            ...outcome,
            durationMs: Math.max(0, Date.now() - startedMs),
          };
        },
        spawnCommand: async (meta, workDir, request, assertStillHeld) => {
          const timeoutMs = Math.max(
            1,
            Math.min(finiteOr(request.timeoutMs, DEFAULT_TIMEOUT_MS), maxTimeoutMs)
          );
          const maxOutputBytes = Math.max(0, finiteOr(request.maxOutputBytes, DEFAULT_MAX_OUTPUT_BYTES));
          const execCwd = request.cwd !== undefined ? join(workDir, request.cwd) : workDir;
          const cleanEnv: Record<string, string> = {
            PATH: process.env.PATH ?? '/usr/bin:/bin',
            ...(request.env ?? {}),
          };
          const startedMs = Date.now();
          if (request.signal?.aborted) {
            return {
              writeStdin: () => false,
              endStdin: () => {},
              kill: () => {},
              done: Promise.resolve({
                exitCode: null,
                stdout: '',
                stderr: '',
                stdoutTruncated: false,
                stderrTruncated: false,
                timedOut: false,
                durationMs: 0,
              }),
            };
          }
          assertStillHeld();
          const groupKill = process.platform !== 'win32';
          const child = spawn(request.command, [...(request.args ?? [])], {
            cwd: execCwd,
            env: cleanEnv,
            shell: false,
            stdio: ['pipe', 'pipe', 'pipe'],
            detached: groupKill,
          });
          let running = activeChildren.get(meta.sessionId);
          if (!running) {
            running = new Map();
            activeChildren.set(meta.sessionId, running);
          }
          running.set(child, meta.claimEpoch);

          const outChunks: Buffer[] = [];
          const errChunks: Buffer[] = [];
          let outBytes = 0;
          let errBytes = 0;
          let stdoutTruncated = false;
          let stderrTruncated = false;
          let timedOut = false;
          let aborted = false;

          const pushBounded = (
            chunks: Buffer[],
            chunk: Buffer,
            currentBytes: number,
            setTruncated: () => void
          ): number => {
            if (currentBytes >= maxOutputBytes) {
              setTruncated();
              return currentBytes;
            }
            const remaining = maxOutputBytes - currentBytes;
            if (chunk.length > remaining) {
              chunks.push(chunk.subarray(0, remaining));
              setTruncated();
              return maxOutputBytes;
            }
            chunks.push(chunk);
            return currentBytes + chunk.length;
          };

          const stdoutDecoder = new TextDecoder('utf-8');
          const stderrDecoder = new TextDecoder('utf-8');
          const emitStdout = (text: string): void => {
            if (!request.onStdout || text.length === 0) return;
            try {
              request.onStdout(text);
            } catch {
              // ignore callback errors
            }
          };
          const emitStderr = (text: string): void => {
            if (!request.onStderr || text.length === 0) return;
            try {
              request.onStderr(text);
            } catch {
              // ignore callback errors
            }
          };

          child.stdout.on('data', (chunk: Buffer) => {
            emitStdout(stdoutDecoder.decode(chunk, { stream: true }));
            outBytes = pushBounded(outChunks, chunk, outBytes, () => {
              stdoutTruncated = true;
            });
          });
          child.stderr.on('data', (chunk: Buffer) => {
            emitStderr(stderrDecoder.decode(chunk, { stream: true }));
            errBytes = pushBounded(errChunks, chunk, errBytes, () => {
              stderrTruncated = true;
            });
          });
          child.stdin.on('error', () => {
            // ignore broken pipe after exit/kill
          });

          const timer = setTimeout(() => {
            timedOut = true;
            killChild(child);
          }, timeoutMs);
          timer.unref?.();

          const onAbort = (): void => {
            aborted = true;
            killChild(child);
          };
          request.signal?.addEventListener('abort', onAbort, { once: true });

          const cleanup = (): void => {
            clearTimeout(timer);
            request.signal?.removeEventListener('abort', onAbort);
            untrackSessionChild(meta.sessionId, child);
          };

          const done = new Promise<RunnerExecResult>((resolvePromise, reject) => {
            child.once('error', (err) => {
              cleanup();
              reject(err);
            });
            child.once('close', (code) => {
              cleanup();
              emitStdout(stdoutDecoder.decode());
              emitStderr(stderrDecoder.decode());
              resolvePromise({
                exitCode: aborted ? null : code,
                stdout: Buffer.concat(outChunks).toString('utf8'),
                stderr: Buffer.concat(errChunks).toString('utf8'),
                stdoutTruncated,
                stderrTruncated,
                timedOut: timedOut && !aborted,
                durationMs: Math.max(0, Date.now() - startedMs),
              });
            });
          });

          return {
            writeStdin: (chunk: string) => {
              if (child.killed || child.stdin.destroyed || !child.stdin.writable) return false;
              try {
                return child.stdin.write(chunk, 'utf8');
              } catch {
                return false;
              }
            },
            endStdin: () => {
              if (!child.stdin.destroyed) {
                try {
                  child.stdin.end();
                } catch {
                  // ignore
                }
              }
            },
            kill: () => {
              killChild(child);
            },
            done,
          };
        },
      }
    );
    return manager;
  };

  return {
    limits: () => ({ maxTimeoutMs }),
    openSession: (req) => getSessionManager().openSession(req),
    execInSession: (req) => getSessionManager().execInSession(req),
    spawnInSession: (req) => getSessionManager().spawnInSession!(req),
    readSessionFiles: (req) => getSessionManager().readSessionFiles(req),
    exportSessionArchive: (req) => getSessionManager().exportSessionArchive(req),
    closeSession: (req) => getSessionManager().closeSession(req),
    reapExpiredSessions: () => getSessionManager().reapExpiredSessions(),
    async close() {
      for (const children of activeChildren.values()) {
        for (const ch of children.keys()) killChild(ch);
      }
      activeChildren.clear();
      for (const ch of oneShotChildren) killChild(ch);
      oneShotChildren.clear();
      if (ephemeralSessionRoot) {
        rmSync(ephemeralSessionRoot, { recursive: true, force: true });
        ephemeralSessionRoot = undefined;
      }
    },
    async exec(request: RunnerExecRequest): Promise<RunnerExecResult> {
      if (typeof request.command !== 'string' || request.command.trim().length === 0) {
        throw new Error('Runner exec command must be a non-empty string.');
      }
      if (request.workspace !== undefined && request.baseDir !== undefined) {
        throw new Error('Runner exec request cannot specify both "workspace" and "baseDir".');
      }
      if (request.cwd !== undefined) {
        assertSafeRelativePath(request.cwd);
      }
      const files = request.files ?? {};
      for (const relPath of Object.keys(files)) {
        assertSafeRelativePath(relPath);
      }

      const allowedRealRoots = resolveMountRoots(options.allowedMountRoots);

      let wsSpec: RunnerWorkspaceSpec | undefined;
      let effectiveBaseDir: string | undefined;
      if (request.workspace !== undefined) {
        assertSafeWorkspaceName(request.workspace);
        wsSpec = configuredWorkspaces[request.workspace];
        if (!wsSpec) {
          throw Object.assign(new Error(`Unknown sandbox workspace "${request.workspace}".`), {
            code: CODE_UNKNOWN_RUNNER_WORKSPACE,
          });
        }
        effectiveBaseDir = resolveAllowedHostDir(wsSpec.baseDir, allowedRealRoots, false);
      } else if (request.baseDir !== undefined) {
        effectiveBaseDir = resolveAllowedHostDir(request.baseDir, allowedRealRoots, true);
      }

      const validatedMounts: { realHost: string; target: string; strategy: RunnerMountStrategy }[] = [];
      const relativeMountTargets = new Set<string>();
      const registerMounts = (list: readonly RunnerMountSpec[] | undefined, requireRootCheck: boolean): void => {
        for (const m of list ?? []) {
          assertSafeMountTarget(m.target);
          if (m.strategy !== undefined && m.strategy !== 'copy' && m.strategy !== 'link') {
            throw new Error(`Invalid sandbox mount strategy "${String(m.strategy)}".`);
          }
          if (m.readOnly === false) {
            throw new Error('runner-process does not support writable mounts.');
          }
          if (m.target.startsWith('/')) {
            throw new Error('runner-process supports only workspace-relative read-only mounts.');
          }
          if (relativeMountTargets.has(m.target)) {
            throw new Error(`Duplicate sandbox mount target "${m.target}".`);
          }
          const realHost = resolveAllowedHostDir(m.hostPath, allowedRealRoots, requireRootCheck);
          validatedMounts.push({ realHost, target: m.target, strategy: m.strategy ?? 'copy' });
          relativeMountTargets.add(m.target);
        }
      };
      registerMounts(wsSpec?.mounts, false);
      registerMounts(request.mounts, true);

      // A non-finite limit (NaN, Infinity) falls back to the default instead of disabling it (review #43).
      const timeoutMs = Math.max(
        1,
        Math.min(finiteOr(request.timeoutMs, DEFAULT_TIMEOUT_MS), maxTimeoutMs)
      );
      const maxOutputBytes = Math.max(0, finiteOr(request.maxOutputBytes, DEFAULT_MAX_OUTPUT_BYTES));
      const workDir = mkdtempSync(join(tmpdir(), 'neusym-proc-run-'));
      const startedMs = Date.now();

      try {
        const baselineHashes = new Map<string, string>();
        const useBaseExcludes = request.replaceDefaultExcludes !== true && wsSpec?.replaceDefaultExcludes !== true;
        const excludeDirs = new Set<string>([
          ...(useBaseExcludes ? defaultExcludeDirs : []),
          ...(wsSpec?.excludeDirs ?? []),
          ...(request.excludeDirs ?? []),
        ]);
        const excludePatterns = [...extraSecretFilePatterns, ...(wsSpec?.excludePatterns ?? [])];

        if (effectiveBaseDir !== undefined) {
          snapshotDirectory({
            srcRoot: effectiveBaseDir,
            destRoot: workDir,
            excludeDirs,
            excludePatterns,
            relativeMountTargets,
            baselineHashes,
          });
        }

        for (const [relPath, content] of Object.entries(files)) {
          const full = join(workDir, relPath);
          mkdirSync(dirname(full), { recursive: true });
          const buf = Buffer.from(content, 'utf8');
          writeFileSync(full, buf);
          if (effectiveBaseDir === undefined) {
            baselineHashes.set(relPath, sha256(buf));
          }
        }

        // Materialize read-only relative mounts as private copies the command cannot write
        // through to the host: 'copy' leaves symlinks out, 'link' keeps those that stay inside
        // the mount (a symlink to the host folder itself would make the mount writable).
        for (const mount of validatedMounts) {
          const destRoot = join(workDir, mount.target);
          rmSync(destRoot, { recursive: true, force: true });
          if (mount.strategy === 'link') {
            mkdirSync(destRoot, { recursive: true });
            snapshotTree(mount.realHost, destRoot, { excludeDirs: new Set(), excludePatterns: [] });
          } else {
            mkdirSync(destRoot, { recursive: true });
            snapshotDirectory({
              srcRoot: mount.realHost,
              destRoot,
              excludeDirs: new Set(),
              excludePatterns: [],
              relativeMountTargets: new Set(),
            });
          }
        }

        const execCwd = request.cwd !== undefined ? join(workDir, request.cwd) : workDir;
        if (request.cwd !== undefined) {
          if (!existsSync(execCwd) || !statSync(execCwd).isDirectory()) {
            throw new Error(`Sandbox cwd "${request.cwd}" does not exist as a directory.`);
          }
        }

        // Clean allow-listed env only — NEVER inherit host process.env secrets
        const cleanEnv: Record<string, string> = {
          PATH: process.env.PATH ?? '/usr/bin:/bin',
          ...(request.env ?? {}),
        };

        const outcome = await new Promise<{
          exitCode: number | null;
          stdout: string;
          stderr: string;
          stdoutTruncated: boolean;
          stderrTruncated: boolean;
          timedOut: boolean;
        }>((resolvePromise, reject) => {
          // review #38: the command runs as the leader of its own process group, so a timeout kills
          // everything it started; killing the direct child alone left grandchildren holding the
          // output pipes open, and the result waited for them.
          const groupKill = process.platform !== 'win32';
          const child = spawn(request.command, [...(request.args ?? [])], {
            cwd: execCwd,
            env: cleanEnv,
            shell: false,
            stdio: ['ignore', 'pipe', 'pipe'],
            detached: groupKill,
          });
          oneShotChildren.add(child);

          const outChunks: Buffer[] = [];
          const errChunks: Buffer[] = [];
          let outBytes = 0;
          let errBytes = 0;
          let stdoutTruncated = false;
          let stderrTruncated = false;
          let timedOut = false;

          const pushBounded = (
            chunks: Buffer[],
            chunk: Buffer,
            currentBytes: number,
            setTruncated: () => void
          ): number => {
            if (currentBytes >= maxOutputBytes) {
              setTruncated();
              return currentBytes;
            }
            const remaining = maxOutputBytes - currentBytes;
            if (chunk.length > remaining) {
              chunks.push(chunk.subarray(0, remaining));
              setTruncated();
              return maxOutputBytes;
            }
            chunks.push(chunk);
            return currentBytes + chunk.length;
          };

          child.stdout.on('data', (chunk: Buffer) => {
            outBytes = pushBounded(outChunks, chunk, outBytes, () => {
              stdoutTruncated = true;
            });
          });
          child.stderr.on('data', (chunk: Buffer) => {
            errBytes = pushBounded(errChunks, chunk, errBytes, () => {
              stderrTruncated = true;
            });
          });

          const timer = setTimeout(() => {
            timedOut = true;
            if (groupKill && child.pid !== undefined) {
              try {
                process.kill(-child.pid, 'SIGKILL');
                return;
              } catch {
                // The group is already gone; fall back to the child itself.
              }
            }
            child.kill('SIGKILL');
          }, timeoutMs);

          child.once('error', (err) => {
            clearTimeout(timer);
            oneShotChildren.delete(child);
            reject(err);
          });

          child.once('close', (code) => {
            clearTimeout(timer);
            oneShotChildren.delete(child);
            resolvePromise({
              exitCode: code,
              stdout: Buffer.concat(outChunks).toString('utf8'),
              stderr: Buffer.concat(errChunks).toString('utf8'),
              stdoutTruncated,
              stderrTruncated,
              timedOut,
            });
          });
        });

        // A timed-out run's workspace is not trusted for patches: descendants of the killed child
        // may still be writing to it (review #35, #38).
        const useBasePatchIgnores =
          request.replaceDefaultPatchIgnores !== true && wsSpec?.replaceDefaultPatchIgnores !== true;
        const patchResult =
          request.extractPatch && !outcome.timedOut
          ? collectPatchDiff({
              workDir,
              baselineHashes,
              ignoreDirs: new Set([
                ...(useBasePatchIgnores ? defaultPatchIgnoreDirs : []),
                ...(wsSpec?.patchIgnoreDirs ?? []),
                ...excludeDirs,
                ...(request.patchIgnoreDirs ?? []),
              ]),
              relativeMountTargets,
              maxPatchFileBytes,
              maxPatchTotalBytes,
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
      } finally {
        rmSync(workDir, { recursive: true, force: true });
      }
    },
  };
}

export const processRunnerDriver: DriverDefinition<RunnerDriver> = {
  manifest: PROCESS_RUNNER_MANIFEST,
  contract: RUNNER_CONTRACT,
  create(env, config) {
    return createProcessRunnerDriver({
      testOnly: config.testOnly as boolean,
      ...(typeof config.maxTimeoutMs === 'number' ? { maxTimeoutMs: config.maxTimeoutMs } : {}),
      ...(typeof config.maxPatchFileBytes === 'number' ? { maxPatchFileBytes: config.maxPatchFileBytes } : {}),
      ...(typeof config.maxPatchTotalBytes === 'number' ? { maxPatchTotalBytes: config.maxPatchTotalBytes } : {}),
      ...(Array.isArray(config.allowedMountRoots)
        ? { allowedMountRoots: config.allowedMountRoots as readonly string[] }
        : {}),
      ...(Array.isArray(config.defaultExcludeDirs)
        ? { defaultExcludeDirs: config.defaultExcludeDirs as readonly string[] }
        : {}),
      ...(Array.isArray(config.defaultPatchIgnoreDirs)
        ? { defaultPatchIgnoreDirs: config.defaultPatchIgnoreDirs as readonly string[] }
        : {}),
      ...(Array.isArray(config.extraSecretFilePatterns)
        ? { extraSecretFilePatterns: config.extraSecretFilePatterns as readonly string[] }
        : {}),
      ...(config.workspaces && typeof config.workspaces === 'object' && !Array.isArray(config.workspaces)
        ? { workspaces: config.workspaces as Readonly<Record<string, RunnerWorkspaceSpec>> }
        : {}),
      ...(typeof config.sessionRootDir === 'string' ? { sessionRootDir: config.sessionRootDir } : {}),
      ...(typeof config.sessionTtlMs === 'number' ? { sessionTtlMs: config.sessionTtlMs } : {}),
      ...(typeof config.maxSessionArchiveBytes === 'number'
        ? { maxSessionArchiveBytes: config.maxSessionArchiveBytes }
        : {}),
      ...(typeof config.maxSessionFiles === 'number' ? { maxSessionFiles: config.maxSessionFiles } : {}),
      ...(typeof config.snapshotStrategy === 'string'
        ? { snapshotStrategy: config.snapshotStrategy as RunnerSnapshotStrategy }
        : {}),
      ...(typeof config.snapshotPoolDir === 'string' ? { snapshotPoolDir: config.snapshotPoolDir } : {}),
      ...(typeof config.snapshotPoolMaxEntries === 'number'
        ? { snapshotPoolMaxEntries: config.snapshotPoolMaxEntries }
        : {}),
      ...(typeof env.runtime?.externalMerger === 'function'
        ? { externalMerger: env.runtime.externalMerger as ExternalStructuredMerger }
        : {}),
      clock: env.clock,
    });
  },
};

export default processRunnerDriver;
