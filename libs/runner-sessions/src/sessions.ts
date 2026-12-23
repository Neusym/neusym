import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join, sep } from 'node:path';
import {
  assertSafeImageRef,
  assertSafeMountTarget,
  assertSafeRelativePath,
  assertSafeWorkspaceName,
  CODE_FENCE_STALE,
  CODE_RELAY_SOCKET_NOT_ALLOWED,
  CODE_RELAY_SOCKET_UNAVAILABLE,
  CODE_RUNNER_IMAGE_NOT_ALLOWED,
  CODE_RUNNER_VCS_UNAVAILABLE,
  CODE_SESSION_BASE_CHANGED,
  CODE_SESSION_BUSY,
  CODE_SESSION_EXPIRED,
  CODE_SESSION_NOT_FOUND,
  CODE_SESSION_SOURCE_INVALID,
  CODE_UNKNOWN_RUNNER_WORKSPACE,
  computeTreeDigest,
  DEFAULT_EXCLUDE_DIRS,
  DEFAULT_PATCH_IGNORE_DIRS,
  RUNNER_SESSION_ARCHIVE_FORMAT,
  validateSessionArchive,
  type RunnerExecResult,
  type RunnerMountSpec,
  type RunnerOpenSessionRequest,
  type RunnerSessionArchive,
  type RunnerSessionExecRequest,
  type RunnerSessionHandle,
  type RunnerSessionProcess,
  type RunnerSessionSpawnRequest,
  type RunnerSnapshotStrategy,
  type RunnerTreeEntry,
  type RunnerVcsMode,
  type RunnerWorkspaceSpec,
} from '@neusym/contract-runner';
import type { Clock } from '@neusym/sdk';
import {
  acquireFileLock,
  breakStaleFileLock,
  isFileLockStale,
  readFileLockOwner,
  tryAcquireFileLock,
  type FileLockTiming,
  type HeldFileLock,
} from './file-lock.js';
import { readMountSpecs } from './one-shot.js';
import {
  applySessionArchivesToDir,
  diffTrees,
  readSessionFileNoFollow,
  isIgnoredSymlinkName,
  scanTree,
  snapshotTree,
  type ExternalStructuredMerger,
} from './session-tree.js';
import { materializeFromSnapshotPool, sweepSnapshotPool } from './snapshot-pool.js';

export const DEFAULT_SESSION_TTL_MS = 3_600_000;
export const DEFAULT_MAX_SESSION_ARCHIVE_BYTES = 33_554_432;
export const DEFAULT_MAX_SESSION_FILES = 20_000;

const SESSION_ID_RE = /^ses_[0-9a-f]{32}$/;
/** A session folder being deleted is first renamed to `<prefix><sessionId>-<random>` under the root. */
const TOMBSTONE_PREFIX = '.closing-';

/**
 * Deletes the folder of a closed session, already renamed away; false when it cannot be deleted yet.
 *
 * Docker Desktop marks a mountpoint it makes inside the folder "deny delete" (a macOS ACL) and lifts
 * that by path, a moment after the container is gone. When the rename came first, it never does, and
 * nobody could delete the folder again. The session is closed and its containers are stopped, so the
 * ACLs in the folder guard nothing any more: they are cleared and the delete is tried once more.
 * `find` picks what to clear, because `chmod -RN` follows links, and a link in the session may
 * point anywhere on the host.
 */
const deleteClosedFolder = async (dir: string): Promise<boolean> => {
  const deleted = (): boolean => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      return true;
    } catch {
      return false;
    }
  };
  if (deleted()) return true;
  if (process.platform !== 'darwin') return false;
  // Its exit code also reports what it could not change, with the rest done: the delete decides.
  await new Promise<void>((resolve) => {
    execFile('/usr/bin/find', [dir, '!', '-type', 'l', '-acl', '-exec', '/bin/chmod', '-N', '{}', '+'], { timeout: 30_000 }, () => resolve());
  });
  return deleted();
};

/**
 * Session locks live in `<root>/.locks/`, beside the session folders rather than in them, so that
 * renaming a folder away (a close) never takes its lock along. Every process sharing the session
 * root takes them (see file-lock.ts for how an abandoned one is detected):
 * - `<sessionId>.claim`: held while a meta is read and written back (or its folder renamed away),
 *   a few file operations with no await, so a lower epoch can never overwrite a higher one.
 * - `<sessionId>.busy`: held while a command runs in the session or an open, close, reap or export
 *   uses its files. It replaces a per-process map, which other processes could not see.
 */
const LOCK_DIR = '.locks';
const CLAIM_LOCK: FileLockTiming = { staleMs: 10_000 };
const CLAIM_LOCK_WAIT_MS = 30_000;
const BUSY_LOCK: FileLockTiming = { staleMs: 60_000, heartbeatMs: 5_000 };

export interface StoredSessionMeta {
  readonly sessionId: string;
  readonly tenantId: string;
  readonly sessionKey: string;
  readonly claimEpoch: number;
  readonly baseDigestSha256: string;
  readonly image: string;
  readonly excludeDirs: readonly string[];
  readonly excludePatterns: readonly string[];
  readonly exportIgnoreDirs: readonly string[];
  readonly mounts: readonly RunnerMountSpec[];
  readonly relativeMountTargets: readonly string[];
  readonly relaySocketPath?: string;
  /** Original path supplied by the caller or `relaySocketProvider` before `realpathSync`, reported to `onSessionClosed`. */
  readonly relaySocketProvidedPath?: string;
  /** Claim epoch that owns `relaySocketPath` (preserved across a pending takeover so superseded cleanup reports the old epoch). */
  readonly relaySocketClaimEpoch?: number;
  readonly expiresAtMs: number;
  readonly createdAtMs: number;
  readonly vcsMode?: RunnerVcsMode;
  readonly jjInitialOpId?: string;
  /**
   * Set while a higher epoch takes the session over: `claimEpoch` already names the new holder (so
   * every call of the old epoch is refused from that moment on), but its reset or adopt has not
   * finished. Commands and exports wait for it (`SESSION_BUSY`); opening again at the same epoch
   * finishes the takeover. A new session is claimed the same way before its tree is built, with an
   * empty `baseDigestSha256` (there is no tree to adopt yet).
   */
  readonly takeoverPending?: true;
}

export interface RelaySocketContext {
  readonly sessionId: string;
  readonly tenantId: string;
  readonly sessionKey: string;
  readonly claimEpoch: number;
  readonly runId?: string;
  readonly taskId?: string;
  readonly budgetScopeId?: string;
  readonly traceId?: string;
}

/**
 * Optional host-side allocator providing a per-session Unix domain socket bound to the session's
 * `(tenantId, runId, taskId, claimEpoch, budgetScopeId)` identity before the container starts.
 * Returned paths are validated against `allowedRelaySocketDirs` exactly like `relaySocketPath`.
 */
export type RelaySocketProvider = (ctx: RelaySocketContext) => Promise<string | undefined> | string | undefined;

export type RelaySocketCloseReason = 'closed' | 'reaped' | 'takeover' | 'open_failed';

export interface RelaySocketCloseContext {
  readonly sessionId: string;
  readonly claimEpoch: number;
  readonly reason: RelaySocketCloseReason;
  /** Original path returned by `relaySocketProvider` (or supplied via `relaySocketPath`), before symlink resolution. */
  readonly relaySocketPath?: string;
}

/** Optional host-side cleanup hook invoked after a session is closed, reaped, taken over, or fails to open. */
export type RelaySocketCleanupFn = (ctx: RelaySocketCloseContext) => Promise<void> | void;

export interface SessionVcsResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly errorCode?: string;
}

/** Runs a version-control command (`jj`) in a session tree; it may answer synchronously or not. */
export type SessionVcsExecFn = (
  command: string,
  args: readonly string[],
  cwd: string
) => SessionVcsResult | Promise<SessionVcsResult>;

/** How long one `jj` command may run before it is killed and counts as failed (`ETIMEDOUT`). */
const VCS_COMMAND_TIMEOUT_MS = 15_000;
const VCS_MAX_OUTPUT_BYTES = 1_048_576;

/**
 * The default `SessionVcsExecFn`: runs the command as a child process without blocking the event
 * loop (a `jj` call can take seconds on a large tree, and a synchronous one stalled every other
 * session, timer and request of the process meanwhile). Only PATH reaches its environment.
 */
function runVcsCommand(command: string, args: readonly string[], cwd: string): Promise<SessionVcsResult> {
  return new Promise((resolvePromise) => {
    let settled = false;
    const finish = (result: SessionVcsResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(result);
    };
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let timedOut = false;
    const child = spawn(command, [...args], {
      cwd,
      shell: false,
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, VCS_COMMAND_TIMEOUT_MS);
    child.stdout.on('data', (chunk: Buffer) => {
      if (outBytes < VCS_MAX_OUTPUT_BYTES) out.push(chunk);
      outBytes += chunk.length;
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (errBytes < VCS_MAX_OUTPUT_BYTES) err.push(chunk);
      errBytes += chunk.length;
    });
    child.once('error', (error) => {
      const code = (error as { code?: unknown }).code;
      finish({
        status: null,
        stdout: '',
        stderr: error.message,
        ...(typeof code === 'string' ? { errorCode: code } : {}),
      });
    });
    child.once('close', (status) => {
      finish({
        status: timedOut ? null : status,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
        ...(timedOut ? { errorCode: 'ETIMEDOUT' } : {}),
      });
    });
  });
}

export interface SessionManagerConfig {
  readonly sessionRootDir?: string;
  readonly sessionTtlMs: number;
  readonly maxSessionArchiveBytes: number;
  readonly maxSessionFiles: number;
  readonly defaultImage: string;
  readonly allowedImages?: ReadonlySet<string>;
  readonly allowedMountRoots?: readonly string[];
  readonly defaultExcludeDirs?: readonly string[];
  readonly defaultPatchIgnoreDirs?: readonly string[];
  readonly extraSecretFilePatterns?: readonly string[];
  readonly allowWritableMounts: boolean;
  readonly allowedRelaySocketDirs?: readonly string[];
  readonly relaySocketProvider?: RelaySocketProvider;
  readonly onSessionClosed?: RelaySocketCleanupFn;
  readonly snapshotStrategy?: RunnerSnapshotStrategy;
  readonly snapshotPoolDir?: string;
  readonly snapshotPoolMaxEntries?: number;
  readonly vcsExecFn?: SessionVcsExecFn;
  readonly externalMerger?: ExternalStructuredMerger;
  readonly workspaces: Readonly<Record<string, RunnerWorkspaceSpec>>;
  readonly clock: Clock;
  readonly validateMounts?: (mounts: readonly RunnerMountSpec[], requireRootCheck: boolean) => void;
}

export interface SessionExecutionHooks {
  /**
   * Stops the session's running commands (containers, processes) started at `maxEpoch` or an older
   * epoch, and only those: a caller holding an older epoch must never be able to stop what a newer
   * holder started, whatever happened between its fence check and this call.
   */
  readonly stopSession: (sessionId: string, maxEpoch: number) => Promise<void>;
  /**
   * Runs one command. `assertStillHeld` throws `FENCE_STALE` once another epoch has claimed the
   * session; call it right before starting the command, after any await, so a command of an epoch
   * that was taken over meanwhile never starts on the new holder's files.
   */
  readonly execCommand: (
    meta: StoredSessionMeta,
    workDir: string,
    request: RunnerSessionExecRequest,
    assertStillHeld: () => void
  ) => Promise<RunnerExecResult>;
  readonly spawnCommand?: (
    meta: StoredSessionMeta,
    workDir: string,
    request: RunnerSessionSpawnRequest,
    assertStillHeld: () => void
  ) => Promise<RunnerSessionProcess>;
  /** Lays out the relative mounts in a new work tree; `snapshotStrategy` is the session's (`'copy'` when unset). */
  readonly prepareRelativeMounts?: (
    workDir: string,
    mounts: readonly RunnerMountSpec[],
    options: { readonly snapshotStrategy: RunnerSnapshotStrategy }
  ) => void;
}

function finiteOr(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) ? value : fallback;
}

function deriveSessionId(tenantId: string, sessionKey: string): string {
  const hash = createHash('sha256').update(`${tenantId}\0${sessionKey}`, 'utf8').digest('hex');
  return `ses_${hash.slice(0, 32)}`;
}

function sourceInvalid(message: string): Error {
  return Object.assign(new Error(message), { code: CODE_SESSION_SOURCE_INVALID });
}

/**
 * Runs `check` and gives an uncoded error it throws the code `code`: the shared contract validators
 * throw plain errors, and a caller must tell a refusal that will repeat from a transient failure.
 */
function withCode<T>(code: string, check: () => T): T {
  try {
    return check();
  } catch (err) {
    if (err instanceof Error && (err as { code?: unknown }).code === undefined) {
      throw Object.assign(err, { code });
    }
    throw err;
  }
}

function assertValidHostPath(hostPath: string, label: string): void {
  if (
    typeof hostPath !== 'string' ||
    hostPath.length === 0 ||
    hostPath.includes('\0') ||
    hostPath.includes('\n') ||
    hostPath.includes('\r') ||
    hostPath.includes(':')
  ) {
    throw sourceInvalid(`Invalid ${label} "${String(hostPath)}".`);
  }
}

function resolveRealDirs(dirs: readonly string[] | undefined): readonly string[] {
  if (!dirs || dirs.length === 0) return [];
  const out: string[] = [];
  for (const d of dirs) {
    if (typeof d !== 'string' || d.trim().length === 0 || !existsSync(d)) continue;
    const real = realpathSync(d);
    if (statSync(real).isDirectory()) out.push(real);
  }
  return out;
}

function isInsideRealRoot(realPath: string, allowedRealRoots: readonly string[]): boolean {
  return allowedRealRoots.some((root) =>
    root === sep ? realPath.startsWith(sep) : realPath === root || realPath.startsWith(root + sep)
  );
}

function resolveAllowedDir(
  hostPath: string,
  allowedRealRoots: readonly string[],
  requireRootCheck: boolean
): string {
  assertValidHostPath(hostPath, 'sandbox path');
  if (!existsSync(hostPath)) {
    throw sourceInvalid(`Sandbox directory "${hostPath}" does not exist.`);
  }
  const real = realpathSync(hostPath);
  if (!statSync(real).isDirectory()) {
    throw sourceInvalid(`Sandbox path "${hostPath}" must be a directory.`);
  }
  if (requireRootCheck) {
    if (allowedRealRoots.length === 0) {
      throw sourceInvalid('Sandbox ad-hoc baseDir/mounts require configured allowedMountRoots.');
    }
    if (!isInsideRealRoot(real, allowedRealRoots)) {
      throw sourceInvalid(`Sandbox path "${hostPath}" is outside allowedMountRoots.`);
    }
  }
  return real;
}

/**
 * Resolves `relaySocketPath` to a Unix socket inside `allowedRelaySocketDirs`. A path where nothing
 * exists yet is `RELAY_SOCKET_UNAVAILABLE` (the relay may still be starting, so a later attempt can
 * succeed); everything else is a policy refusal, `RELAY_SOCKET_NOT_ALLOWED`.
 */
function resolveAllowedRelaySocket(
  socketPath: string,
  allowedRelayDirs: readonly string[] | undefined
): string {
  const deny = (reason: string): never => {
    throw Object.assign(new Error(reason), { code: CODE_RELAY_SOCKET_NOT_ALLOWED });
  };
  if (
    typeof socketPath !== 'string' ||
    socketPath.length === 0 ||
    socketPath.includes('\0') ||
    socketPath.includes('\n') ||
    socketPath.includes('\r') ||
    socketPath.includes(':')
  ) {
    deny(`Invalid relaySocketPath "${String(socketPath)}".`);
  }
  // sun_path holds 104 bytes on macOS and 108 on Linux, terminating NUL included: a longer path is
  // cut short without an error where the socket is bound or reached, so refuse it here instead.
  const maxSocketPathBytes = process.platform === 'darwin' ? 103 : 107;
  if (Buffer.byteLength(socketPath, 'utf8') > maxSocketPathBytes) {
    deny(
      `Relay socket path "${socketPath}" is ${Buffer.byteLength(socketPath, 'utf8')} bytes; Unix socket paths may be at most ${maxSocketPathBytes} bytes here. Use a shorter directory.`
    );
  }
  if (!(allowedRelayDirs ?? []).some((d) => typeof d === 'string' && d.trim().length > 0)) {
    deny('Relay sockets are disabled: configure allowedRelaySocketDirs to permit relaySocketPath.');
  }
  let lst;
  try {
    lst = lstatSync(socketPath);
  } catch {
    throw Object.assign(new Error(`Relay socket "${socketPath}" does not exist (yet).`), {
      code: CODE_RELAY_SOCKET_UNAVAILABLE,
    });
  }
  if (lst.isSymbolicLink() || !lst.isSocket()) {
    return deny(`Relay path "${socketPath}" must be a Unix domain socket (not a symlink or file).`);
  }
  const realSocket = realpathSync(socketPath);
  if (!isInsideRealRoot(realSocket, resolveRealDirs(allowedRelayDirs))) {
    deny(`Relay socket "${socketPath}" is outside allowedRelaySocketDirs.`);
  }
  return realSocket;
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  const tmpPath = `${filePath}.tmp.${process.pid}.${Math.random().toString(16).slice(2)}`;
  writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  renameSync(tmpPath, filePath);
}

function assertPositiveEpoch(epoch: number): void {
  if (typeof epoch !== 'number' || !Number.isInteger(epoch) || epoch < 1) {
    throw new Error(`claimEpoch must be a positive integer, got ${String(epoch)}.`);
  }
}

function staleEpochError(sessionId: string, activeEpoch: number, claimEpoch: number): Error {
  return Object.assign(
    new Error(`Stale claimEpoch for session "${sessionId}": active epoch is ${activeEpoch}, got ${claimEpoch}.`),
    { code: CODE_FENCE_STALE }
  );
}

function sessionNotFoundError(sessionId: string, detail = ''): Error {
  return Object.assign(new Error(`Session "${sessionId}" not found${detail}.`), { code: CODE_SESSION_NOT_FOUND });
}

function sessionBusyError(message: string): Error {
  return Object.assign(new Error(message), { code: CODE_SESSION_BUSY });
}

export function createSessionManager(config: SessionManagerConfig, hooks: SessionExecutionHooks) {
  let reapRunning = false;

  const requireSessionRoot = (): string => {
    if (!config.sessionRootDir || config.sessionRootDir.trim().length === 0) {
      throw new Error('Runner sessions are disabled: configure sessionRootDir to enable persistent sessions.');
    }
    mkdirSync(config.sessionRootDir, { recursive: true });
    return config.sessionRootDir;
  };

  const sessionPaths = (rootDir: string, sessionId: string) => {
    if (!SESSION_ID_RE.test(sessionId)) {
      throw sessionNotFoundError(sessionId);
    }
    const dir = join(rootDir, sessionId);
    return {
      dir,
      workDir: join(dir, 'work'),
      basePath: join(dir, 'base.json'),
      metaPath: join(dir, 'meta.json'),
      claimLockPath: join(rootDir, LOCK_DIR, `${sessionId}.claim`),
      busyLockPath: join(rootDir, LOCK_DIR, `${sessionId}.busy`),
    };
  };

  /**
   * Runs `section` holding the session's claim lock. `section` is synchronous (no await inside), so
   * the lock is held for a few file operations and reading a meta and writing it back is one step
   * for every process sharing the session root.
   */
  const withClaimLock = async <T>(
    paths: ReturnType<typeof sessionPaths>,
    sessionId: string,
    section: () => T
  ): Promise<T> => {
    const lock =
      tryAcquireFileLock(paths.claimLockPath, CLAIM_LOCK) ??
      (await acquireFileLock(paths.claimLockPath, {
        ...CLAIM_LOCK,
        waitMs: CLAIM_LOCK_WAIT_MS,
        onTimeout: () => sessionBusyError(`Session "${sessionId}" is locked by another process; try again.`),
      }));
    try {
      return section();
    } finally {
      lock.release();
    }
  };

  /** Takes the session's busy lock now, or returns `undefined` while anyone (in any process) holds it. */
  const tryLockBusy = (
    paths: ReturnType<typeof sessionPaths>,
    epoch: number,
    op: string
  ): HeldFileLock | undefined => tryAcquireFileLock(paths.busyLockPath, BUSY_LOCK, { epoch, op });

  /**
   * Waits for the session's busy lock: for a command that was just stopped to unwind, or an open to
   * finish, whichever process runs it. `stillWanted` runs before every retry and throws once there
   * is no point in waiting (another epoch has claimed the session meanwhile).
   */
  const waitLockBusy = (
    paths: ReturnType<typeof sessionPaths>,
    epoch: number,
    op: string,
    stillWanted: () => void
  ): Promise<HeldFileLock> =>
    acquireFileLock(paths.busyLockPath, { ...BUSY_LOCK, data: { epoch, op }, check: () => stillWanted() });

  const readMeta = (metaPath: string): StoredSessionMeta | undefined => {
    if (!existsSync(metaPath)) return undefined;
    try {
      return JSON.parse(readFileSync(metaPath, 'utf8')) as StoredSessionMeta;
    } catch {
      return undefined;
    }
  };

  const loadAuthorizedSession = (
    tenantId: string | undefined,
    sessionId: string,
    claimEpoch: number,
    options: { allowExpired?: boolean } = {}
  ): { readonly meta: StoredSessionMeta; readonly paths: ReturnType<typeof sessionPaths> } => {
    assertPositiveEpoch(claimEpoch);
    const rootDir = requireSessionRoot();
    const paths = sessionPaths(rootDir, sessionId);
    const meta = readMeta(paths.metaPath);
    if (!meta || meta.tenantId !== (tenantId ?? '')) {
      throw sessionNotFoundError(sessionId);
    }
    if (claimEpoch !== meta.claimEpoch) {
      throw staleEpochError(sessionId, meta.claimEpoch, claimEpoch);
    }
    if (meta.takeoverPending) {
      throw Object.assign(
        new Error(`Session "${sessionId}" is still being taken over at epoch ${meta.claimEpoch}; open it again first.`),
        { code: CODE_SESSION_BUSY }
      );
    }
    if (!options.allowExpired && meta.expiresAtMs <= config.clock.nowMs()) {
      throw Object.assign(new Error(`Session "${sessionId}" has expired.`), { code: CODE_SESSION_EXPIRED });
    }
    return { meta, paths };
  };

  /**
   * Throws once the session is no longer held at `claimEpoch`. Every await (a container stop, a
   * command) is a point where another worker can take the session over, so whatever follows one
   * checks again.
   */
  const assertStillHeld = (paths: ReturnType<typeof sessionPaths>, sessionId: string, claimEpoch: number): void => {
    const now = readMeta(paths.metaPath);
    if (!now) throw sessionNotFoundError(sessionId, ' (closed meanwhile)');
    if (now.claimEpoch !== claimEpoch) throw staleEpochError(sessionId, now.claimEpoch, claimEpoch);
  };

  /**
   * Deletes a session's folder, but only while its meta passes `stillOwned`, so never a folder that a
   * newer holder has claimed. Reading the meta and then deleting would leave a gap in which another
   * worker (another process) could claim the session and lose its folder; instead the folder is
   * renamed away in one step and the meta that moved with it is checked again. A folder claimed in
   * between is renamed back untouched; nothing written after the rename lands in the moved folder,
   * since every writer addresses the session by its own path. The check and the rename run under
   * the claim lock, so no process claims the session between them; the slow delete runs after it.
   */
  const removeSessionDir = async (
    rootDir: string,
    paths: ReturnType<typeof sessionPaths>,
    sessionId: string,
    stillOwned: (meta: StoredSessionMeta) => boolean
  ): Promise<{ readonly removed: boolean; readonly activeEpoch?: number }> => {
    const renamed = await withClaimLock(
      paths,
      sessionId,
      (): { readonly removed: boolean; readonly activeEpoch?: number; readonly tomb?: string } => {
        const current = readMeta(paths.metaPath);
        if (!current) return { removed: false };
        if (!stillOwned(current)) return { removed: false, activeEpoch: current.claimEpoch };
        const tomb = join(rootDir, `${TOMBSTONE_PREFIX}${sessionId}-${randomBytes(6).toString('hex')}`);
        try {
          renameSync(paths.dir, tomb);
        } catch (err) {
          if ((err as { code?: unknown }).code === 'ENOENT') return { removed: false };
          throw err;
        }
        const moved = readMeta(join(tomb, 'meta.json'));
        if (moved && !stillOwned(moved)) {
          try {
            renameSync(tomb, paths.dir);
          } catch {
            // The path was taken again in the meantime; the tombstone is left for the reaper, never deleted here.
          }
          return { removed: false, activeEpoch: moved.claimEpoch };
        }
        return { removed: true, tomb };
      }
    );
    if (renamed.tomb === undefined) return renamed;
    // The session is closed already: its folder was renamed away. A delete that fails now (a
    // container runtime still releasing a bind mount inside it, EACCES or EBUSY) is left to the
    // reaper, which removes tombstones; failing the close would report a closed session as open.
    await deleteClosedFolder(renamed.tomb);
    return { removed: true };
  };

  /** Removes lock files in `<root>/.locks/` left by crashed holders (a live holder's lock is kept). */
  const sweepAbandonedLocks = (rootDir: string): void => {
    const lockDir = join(rootDir, LOCK_DIR);
    if (!existsSync(lockDir)) return;
    for (const name of readdirSync(lockDir)) {
      const timing = name.endsWith('.busy') ? BUSY_LOCK : name.endsWith('.claim') ? CLAIM_LOCK : undefined;
      if (timing === undefined) continue;
      const lockPath = join(lockDir, name);
      const owner = readFileLockOwner(lockPath);
      if (!owner || !isFileLockStale(lockPath, owner, timing.staleMs)) continue;
      try {
        breakStaleFileLock(lockPath, owner, timing.staleMs);
      } catch {
        // Contended; a later sweep or the next acquire removes it.
      }
    }
  };

  const reapExpiredSessions = async (): Promise<{ readonly removed: number }> => {
    if (!config.sessionRootDir || !existsSync(config.sessionRootDir)) return { removed: 0 };
    if (reapRunning) return { removed: 0 };
    reapRunning = true;
    let removed = 0;
    try {
      const rootDir = config.sessionRootDir;
      for (const entry of readdirSync(rootDir)) {
        if (entry.startsWith(TOMBSTONE_PREFIX)) {
          // Left by a close that stopped between renaming the folder away and deleting it. One that
          // still cannot be deleted waits for the next sweep: every open sweeps first, so an error
          // here would refuse all new sessions.
          const tombMeta = readMeta(join(rootDir, entry, 'meta.json'));
          if (!tombMeta || tombMeta.expiresAtMs <= config.clock.nowMs()) {
            await deleteClosedFolder(join(rootDir, entry));
          }
          continue;
        }
        if (!SESSION_ID_RE.test(entry)) continue;
        const paths = sessionPaths(rootDir, entry);
        const meta = readMeta(paths.metaPath);
        if (!meta || meta.expiresAtMs > config.clock.nowMs()) continue;
        // A session that a command, open, close or export is using (in any process) waits for a later sweep.
        const busy = tryLockBusy(paths, meta.claimEpoch, 'reap');
        if (!busy) continue;
        let outcome: { readonly removed: boolean };
        try {
          try {
            await hooks.stopSession(entry, meta.claimEpoch);
          } catch {
            // best effort
          }
          // A takeover during the stop gives the session a new epoch and expiry; it is not reaped then.
          outcome = await removeSessionDir(
            rootDir,
            paths,
            entry,
            (m) => m.claimEpoch === meta.claimEpoch && m.expiresAtMs <= config.clock.nowMs()
          );
        } finally {
          busy.release();
        }
        if (outcome.removed) {
          removed++;
          if (config.onSessionClosed) {
            const reportedRelayPath = meta.relaySocketProvidedPath ?? meta.relaySocketPath;
            try {
              await config.onSessionClosed({
                sessionId: entry,
                claimEpoch: meta.relaySocketClaimEpoch ?? meta.claimEpoch,
                reason: 'reaped',
                ...(reportedRelayPath !== undefined ? { relaySocketPath: reportedRelayPath } : {}),
              });
            } catch {
              // best effort cleanup
            }
          }
        }
      }
      sweepAbandonedLocks(rootDir);
      try {
        sweepSnapshotPool(config.snapshotPoolDir ?? join(rootDir, '.snapshot-pool'));
      } catch {
        // best effort: the next sweep, or the next new pool entry, tries again
      }
      return { removed };
    } finally {
      reapRunning = false;
    }
  };

  const openSession = async (request: RunnerOpenSessionRequest): Promise<RunnerSessionHandle> => {
    const rootDir = requireSessionRoot();
    if (request.applyArchive !== undefined && request.applyArchives !== undefined) {
      throw sourceInvalid('openSession cannot specify both "applyArchive" and "applyArchives".');
    }
    if (request.applyArchives !== undefined && !Array.isArray(request.applyArchives)) {
      throw sourceInvalid('openSession applyArchives must be an array of RunnerSessionArchive objects.');
    }
    if (
      request.archiveConflictStrategy !== undefined &&
      request.archiveConflictStrategy !== 'fail' &&
      request.archiveConflictStrategy !== 'text-merge-3way' &&
      request.archiveConflictStrategy !== 'ast-merge-3way'
    ) {
      throw sourceInvalid(
        `openSession archiveConflictStrategy must be "fail", "text-merge-3way", or "ast-merge-3way" (got "${String(request.archiveConflictStrategy)}").`
      );
    }
    const archivesToApply: readonly RunnerSessionArchive[] =
      request.applyArchive !== undefined
        ? [request.applyArchive]
        : (request.applyArchives ?? []);
    // An archive applies to a fresh snapshot of its base; an adopted session keeps a tree that has
    // moved on, so the two cannot be combined (refused before any takeover side effect).
    if (archivesToApply.length > 0 && request.onTakeover === 'adopt') {
      throw sourceInvalid('applyArchive/applyArchives needs a fresh session tree and cannot be combined with onTakeover "adopt".');
    }
    await reapExpiredSessions();

    const tenantId = request.tenantId?.trim() ?? '';
    if (tenantId.length === 0) {
      throw new Error('openSession requires a non-empty tenantId.');
    }
    if (typeof request.sessionKey !== 'string' || request.sessionKey.trim().length === 0 || request.sessionKey.length > 256) {
      throw new Error('openSession requires a non-empty sessionKey (at most 256 characters).');
    }
    assertPositiveEpoch(request.claimEpoch);
    if (request.workspace !== undefined && request.baseDir !== undefined) {
      throw sourceInvalid('openSession cannot specify both "workspace" and "baseDir".');
    }
    if (request.relaySocketPath !== undefined && config.relaySocketProvider !== undefined) {
      throw sourceInvalid(
        'openSession cannot specify both an explicit "relaySocketPath" and a configured "relaySocketProvider".'
      );
    }

    const allowedRealRoots = resolveRealDirs(config.allowedMountRoots);
    let wsSpec: RunnerWorkspaceSpec | undefined;
    let effectiveBaseDir: string | undefined;
    if (request.workspace !== undefined) {
      const workspace = request.workspace;
      withCode(CODE_SESSION_SOURCE_INVALID, () => assertSafeWorkspaceName(workspace));
      wsSpec = config.workspaces[workspace];
      if (!wsSpec) {
        throw Object.assign(new Error(`Unknown sandbox workspace "${workspace}".`), {
          code: CODE_UNKNOWN_RUNNER_WORKSPACE,
        });
      }
      effectiveBaseDir = resolveAllowedDir(wsSpec.baseDir, allowedRealRoots, false);
    } else if (request.baseDir !== undefined) {
      effectiveBaseDir = resolveAllowedDir(request.baseDir, allowedRealRoots, true);
    }

    const effectiveImage = request.image?.trim() || wsSpec?.image?.trim() || config.defaultImage;
    withCode(CODE_RUNNER_IMAGE_NOT_ALLOWED, () => assertSafeImageRef(effectiveImage, 'Docker'));
    if (config.allowedImages && !config.allowedImages.has(effectiveImage)) {
      throw Object.assign(new Error(`Runner image "${effectiveImage}" is not on the allowedImages list.`), {
        code: CODE_RUNNER_IMAGE_NOT_ALLOWED,
      });
    }

    const validatedMounts: RunnerMountSpec[] = [];
    const relativeMountTargets = new Set<string>();
    const seenTargets = new Set<string>();
    const registerMounts = (given: readonly RunnerMountSpec[] | undefined, requireRootCheck: boolean): void => {
      // Each mount is read once (readMountSpecs): the targets checked here are the ones the tree is
      // laid out at, and the session folder deletes and copies into, on the host.
      const list = given === undefined ? undefined : readMountSpecs(given);
      const validateMounts = config.validateMounts;
      if (list && validateMounts) {
        withCode(CODE_SESSION_SOURCE_INVALID, () => validateMounts(list, requireRootCheck));
      }
      for (const m of list ?? []) {
        withCode(CODE_SESSION_SOURCE_INVALID, () => assertSafeMountTarget(m.target));
        const containerTarget = m.target.startsWith('/') ? m.target : `/workspace/${m.target}`;
        if (seenTargets.has(containerTarget)) {
          throw sourceInvalid(`Duplicate sandbox mount target "${m.target}".`);
        }
        seenTargets.add(containerTarget);
        const readOnly = m.readOnly !== false;
        if (m.strategy !== undefined && m.strategy !== 'copy' && m.strategy !== 'link') {
          throw sourceInvalid(`Invalid sandbox mount strategy "${String(m.strategy)}".`);
        }
        if (m.strategy === 'link' && !readOnly) {
          throw sourceInvalid('Sandbox mount strategy "link" requires readOnly: true.');
        }
        if (!readOnly && !config.allowWritableMounts) {
          throw sourceInvalid('Writable sandbox mounts require allowWritableMounts: true.');
        }
        const realHost = resolveAllowedDir(m.hostPath, allowedRealRoots, requireRootCheck);
        validatedMounts.push({
          hostPath: realHost,
          target: m.target,
          readOnly,
          ...(m.strategy !== undefined ? { strategy: m.strategy } : {}),
        });
        if (!m.target.startsWith('/')) {
          relativeMountTargets.add(m.target);
        }
      }
    };
    registerMounts(wsSpec?.mounts, false);
    registerMounts(request.mounts, true);

    const sessionId = deriveSessionId(tenantId, request.sessionKey);
    const paths = sessionPaths(rootDir, sessionId);

    const notifySessionClosedBestEffort = async (
      sid: string,
      claimEpoch: number,
      reason: RelaySocketCloseReason,
      relaySocketPath?: string
    ): Promise<void> => {
      if (!config.onSessionClosed) return;
      try {
        await config.onSessionClosed({
          sessionId: sid,
          claimEpoch,
          reason,
          ...(relaySocketPath !== undefined ? { relaySocketPath } : {}),
        });
      } catch {
        // best effort cleanup
      }
    };

    const resolveSessionRelaySocket = async (): Promise<{
      readonly resolved?: string;
      readonly provided?: string;
      readonly allocatedByProvider?: string;
    }> => {
      let allocatedByProvider: string | undefined;
      let candidate: string | undefined;
      if (request.relaySocketPath !== undefined) {
        candidate = request.relaySocketPath;
      } else if (config.relaySocketProvider !== undefined) {
        allocatedByProvider = await config.relaySocketProvider({
          sessionId,
          tenantId,
          sessionKey: request.sessionKey,
          claimEpoch: request.claimEpoch,
          ...(request.runId !== undefined ? { runId: request.runId } : {}),
          ...(request.taskId !== undefined ? { taskId: request.taskId } : {}),
          ...(request.budgetScopeId !== undefined ? { budgetScopeId: request.budgetScopeId } : {}),
          ...(request.traceId !== undefined ? { traceId: request.traceId } : {}),
        });
        candidate = allocatedByProvider;
      }
      if (candidate === undefined) return {};
      try {
        const resolved = resolveAllowedRelaySocket(candidate, config.allowedRelaySocketDirs);
        return {
          resolved,
          provided: candidate,
          ...(allocatedByProvider !== undefined ? { allocatedByProvider } : {}),
        };
      } catch (err) {
        if (allocatedByProvider !== undefined) {
          await notifySessionClosedBestEffort(sessionId, request.claimEpoch, 'open_failed', allocatedByProvider);
        }
        throw err;
      }
    };

    const baseExcludes = config.defaultExcludeDirs ?? DEFAULT_EXCLUDE_DIRS;
    const basePatchIgnores = config.defaultPatchIgnoreDirs ?? DEFAULT_PATCH_IGNORE_DIRS;
    const useBaseExcludes = request.replaceDefaultExcludes !== true && wsSpec?.replaceDefaultExcludes !== true;
    const excludeDirs = [
      ...new Set([
        ...(useBaseExcludes ? baseExcludes : []),
        ...(wsSpec?.excludeDirs ?? []),
        ...(request.excludeDirs ?? []),
      ]),
    ];
    const excludePatterns = [
      ...(config.extraSecretFilePatterns ?? []),
      ...(wsSpec?.excludePatterns ?? []),
      ...(request.excludePatterns ?? []),
    ];
    const wsPatchIgnores =
      wsSpec?.replaceDefaultPatchIgnores === true
        ? (wsSpec.patchIgnoreDirs ?? [])
        : [...basePatchIgnores, ...(wsSpec?.patchIgnoreDirs ?? [])];
    const effectiveVcsMode: RunnerVcsMode = request.vcsMode ?? wsSpec?.vcsMode ?? 'none';
    if (effectiveVcsMode !== 'none' && effectiveVcsMode !== 'jj') {
      throw sourceInvalid(`openSession vcsMode must be "none" or "jj" (got "${String(effectiveVcsMode)}").`);
    }
    const runVcs: SessionVcsExecFn = config.vcsExecFn ?? runVcsCommand;

    const exportIgnoreDirs = [
      ...new Set([
        ...(request.exportIgnoreDirs ?? wsPatchIgnores),
        ...excludeDirs,
        ...(effectiveVcsMode === 'jj' ? ['.jj', '.git'] : []),
      ]),
    ];

    const ttlMs = Math.max(1, Math.min(finiteOr(request.ttlMs, config.sessionTtlMs), config.sessionTtlMs));
    const nowMs = config.clock.nowMs();
    const expiresAtMs = nowMs + ttlMs;

    /** A meta's handle, for an open that finds the session already held at its epoch. */
    const handleOf = (m: StoredSessionMeta): RunnerSessionHandle => ({
      sessionId: m.sessionId,
      sessionKey: m.sessionKey,
      claimEpoch: m.claimEpoch,
      baseDigestSha256: m.baseDigestSha256,
      expiresAtMs: m.expiresAtMs,
    });

    /** Claims a session that does not exist yet: a pending meta with no tree (empty base digest). */
    const claimNewSession = (): { readonly existing?: StoredSessionMeta; readonly held?: StoredSessionMeta } => {
      mkdirSync(paths.dir, { recursive: true });
      writeJsonAtomic(paths.metaPath, {
        sessionId,
        tenantId,
        sessionKey: request.sessionKey,
        claimEpoch: request.claimEpoch,
        baseDigestSha256: '',
        image: effectiveImage,
        excludeDirs,
        excludePatterns,
        exportIgnoreDirs,
        mounts: validatedMounts,
        relativeMountTargets: [...relativeMountTargets],
        ...(effectiveVcsMode !== 'none' ? { vcsMode: effectiveVcsMode } : {}),
        expiresAtMs,
        createdAtMs: nowMs,
        takeoverPending: true,
      } satisfies StoredSessionMeta);
      return {};
    };

    // Claim first, before any other await: from this write on, every call of an older epoch is
    // refused, including a close that is already past its own check (it re-checks before deleting
    // anything). Reading the meta and writing the claim is one step under the claim lock, so a
    // process claiming a higher epoch in between can never be overwritten by this lower one. A new
    // session is claimed the same way, so two processes never both build it.
    const claim = await withClaimLock(paths, sessionId, () => {
      const found = readMeta(paths.metaPath);
      if (!found) return claimNewSession();
      if (request.claimEpoch < found.claimEpoch) {
        throw staleEpochError(sessionId, found.claimEpoch, request.claimEpoch);
      }
      if (request.claimEpoch === found.claimEpoch && found.takeoverPending !== true) {
        return { held: found };
      }
      // Higher epoch takeover (or finishing one that did not complete).
      if (request.claimEpoch > found.claimEpoch) {
        try {
          writeJsonAtomic(paths.metaPath, {
            ...found,
            claimEpoch: request.claimEpoch,
            expiresAtMs,
            takeoverPending: true,
          } satisfies StoredSessionMeta);
        } catch (err) {
          // The old holder's close renamed the folder away first: there is no session to take over.
          if ((err as { code?: unknown }).code !== 'ENOENT') throw err;
          return claimNewSession();
        }
      }
      return { existing: found };
    });
    if (claim.held) return handleOf(claim.held);
    /** The meta this open took over; `undefined` when this open creates the session. */
    const existing = claim.existing;

    /** The meta, while it is still claimed at this open's epoch (read under the claim lock). */
    const readOwnClaim = (): StoredSessionMeta => {
      const claimed = readMeta(paths.metaPath);
      if (!claimed) {
        throw sessionNotFoundError(sessionId, existing ? ' (closed while being taken over)' : ' (closed while being opened)');
      }
      if (claimed.claimEpoch !== request.claimEpoch) {
        throw staleEpochError(sessionId, claimed.claimEpoch, request.claimEpoch);
      }
      return claimed;
    };

    let resolvedRelaySocket: string | undefined;
    let providedRelaySocket: string | undefined;
    let allocatedByProvider: string | undefined;
    const priorRelayResolved = existing?.relaySocketPath;
    const priorRelayReported = existing?.relaySocketProvidedPath ?? existing?.relaySocketPath;
    const priorRelayEpoch = existing?.relaySocketClaimEpoch ?? existing?.claimEpoch;
    let busy: HeldFileLock | undefined;

    try {
      ({
        resolved: resolvedRelaySocket,
        provided: providedRelaySocket,
        allocatedByProvider,
      } = await resolveSessionRelaySocket());
      if (existing) {
        // Stop the old epochs' containers/processes; their commands then unwind wherever they run.
        await hooks.stopSession(sessionId, request.claimEpoch - 1);
      }
      // Wait for an in-flight command (or an open still building the tree) to let go of the files,
      // in whichever process it runs; a still newer holder ends the wait.
      busy = await waitLockBusy(paths, request.claimEpoch, 'open', () => {
        readOwnClaim();
      });
      // A still newer holder, or a close at this very epoch, may have run during the awaits.
      const claimed = await withClaimLock(paths, sessionId, readOwnClaim);
      // Another open at this epoch finished the claim while this one waited.
      if (claimed.takeoverPending !== true) {
        if (allocatedByProvider !== undefined && allocatedByProvider !== claimed.relaySocketProvidedPath) {
          await notifySessionClosedBestEffort(sessionId, request.claimEpoch, 'open_failed', allocatedByProvider);
        }
        return handleOf(claimed);
      }
      if (existing) {
        const takeover = request.onTakeover ?? 'reset';
        // A claim whose tree was never built (empty base digest) has nothing to adopt: it is reset.
        if (takeover === 'adopt' && claimed.baseDigestSha256 !== '') {
          const adopted = await withClaimLock(paths, sessionId, () => {
            const { takeoverPending: _pending, ...kept } = readOwnClaim();
            const next: StoredSessionMeta = {
              ...kept,
              expiresAtMs,
              ...(resolvedRelaySocket !== undefined
                ? {
                    relaySocketPath: resolvedRelaySocket,
                    ...(providedRelaySocket !== undefined ? { relaySocketProvidedPath: providedRelaySocket } : {}),
                    relaySocketClaimEpoch: request.claimEpoch,
                  }
                : {}),
            };
            writeJsonAtomic(paths.metaPath, next);
            return next;
          });
          if (
            priorRelayResolved !== undefined &&
            adopted.relaySocketPath !== priorRelayResolved &&
            priorRelayEpoch !== undefined
          ) {
            await notifySessionClosedBestEffort(sessionId, priorRelayEpoch, 'takeover', priorRelayReported);
          }
          return handleOf(adopted);
        }
        // Fast jj operation restore on reset when jjInitialOpId exists and no expectedBaseDigest / archive re-apply is needed
        if (
          effectiveVcsMode === 'jj' &&
          claimed.vcsMode === 'jj' &&
          claimed.jjInitialOpId !== undefined &&
          request.expectedBaseDigestSha256 === undefined &&
          archivesToApply.length === 0 &&
          existsSync(paths.workDir)
        ) {
          const restoreRes = await runVcs('jj', ['op', 'restore', claimed.jjInitialOpId], paths.workDir);
          if (restoreRes.status === 0) {
            const restoredMeta = await withClaimLock(paths, sessionId, () => {
              const { takeoverPending: _pending, ...kept } = readOwnClaim();
              const next: StoredSessionMeta = {
                ...kept,
                expiresAtMs,
                ...(resolvedRelaySocket !== undefined
                  ? {
                      relaySocketPath: resolvedRelaySocket,
                      ...(providedRelaySocket !== undefined ? { relaySocketProvidedPath: providedRelaySocket } : {}),
                      relaySocketClaimEpoch: request.claimEpoch,
                    }
                  : {}),
              };
              writeJsonAtomic(paths.metaPath, next);
              return next;
            });
            return handleOf(restoredMeta);
          }
        }
      }
      // Reset: wipe work/ and re-snapshot from base (a new session's work/ may hold a crashed open's
      // partial tree). Until the new meta is written the claim stays pending, so a failed reset is
      // finished by opening again at this epoch.
      rmSync(paths.workDir, { recursive: true, force: true });

      mkdirSync(paths.workDir, { recursive: true });
      const snapshotAndPersist = async (): Promise<RunnerSessionHandle> => {
        let poolResult: ReturnType<typeof materializeFromSnapshotPool> | undefined;
        if (effectiveBaseDir !== undefined) {
          const strategy = config.snapshotStrategy ?? 'copy';
          if (strategy === 'cow' || strategy === 'auto') {
            poolResult = materializeFromSnapshotPool(effectiveBaseDir, paths.workDir, {
              strategy,
              poolDir: config.snapshotPoolDir ?? join(rootDir, '.snapshot-pool'),
              maxEntries: Math.max(1, Math.min(config.snapshotPoolMaxEntries ?? 8, 64)),
              excludeDirs: new Set(excludeDirs),
              excludePatterns,
              relativeMountTargets,
              maxFiles: config.maxSessionFiles,
            });
          } else {
            snapshotTree(effectiveBaseDir, paths.workDir, {
              excludeDirs: new Set(excludeDirs),
              excludePatterns,
              relativeMountTargets,
              maxFiles: config.maxSessionFiles,
            });
          }
        }
        for (const relTarget of relativeMountTargets) {
          rmSync(join(paths.workDir, relTarget), { recursive: true, force: true });
          mkdirSync(join(paths.workDir, relTarget), { recursive: true });
        }
        if (hooks.prepareRelativeMounts) {
          hooks.prepareRelativeMounts(paths.workDir, validatedMounts, {
            snapshotStrategy: config.snapshotStrategy ?? 'copy',
          });
        }
        const exportIgnoreSet = new Set(exportIgnoreDirs);
        let baseEntries: readonly RunnerTreeEntry[];
        let baseDigestSha256: string;
        if (poolResult !== undefined && relativeMountTargets.size === 0) {
          // The same tree `scanTree` gives: nothing under an ignored folder, and no link named like one.
          const filtered = poolResult.entries.filter((e) => {
            const segs = e.path.split('/');
            for (let i = 0; i < segs.length - 1; i++) {
              if (exportIgnoreSet.has(segs[i]!)) return false;
            }
            return !(e.kind === 'symlink' && isIgnoredSymlinkName(segs[segs.length - 1]!, exportIgnoreSet));
          });
          baseEntries = filtered;
          baseDigestSha256 =
            filtered.length === poolResult.entries.length ? poolResult.digestSha256 : computeTreeDigest(filtered);
        } else {
          baseEntries = scanTree(paths.workDir, {
            ignoreDirs: exportIgnoreSet,
            relativeMountTargets,
            maxFiles: config.maxSessionFiles,
          });
          baseDigestSha256 = computeTreeDigest(baseEntries);
        }
        if (
          request.expectedBaseDigestSha256 !== undefined &&
          baseDigestSha256 !== request.expectedBaseDigestSha256
        ) {
          throw Object.assign(
            new Error(
              `Session base digest changed: expected "${request.expectedBaseDigestSha256}", got "${baseDigestSha256}".`
            ),
            { code: CODE_SESSION_BASE_CHANGED }
          );
        }
        let appliedResultDigestSha256: string | undefined;
        if (archivesToApply.length > 0) {
          withCode(CODE_SESSION_SOURCE_INVALID, () => {
            for (const archive of archivesToApply) validateSessionArchive(archive);
          });
          if (archivesToApply[0]!.baseDigestSha256 !== baseDigestSha256) {
            throw Object.assign(
              new Error(
                `Session base digest changed: archive expects "${archivesToApply[0]!.baseDigestSha256}", got "${baseDigestSha256}".`
              ),
              { code: CODE_SESSION_BASE_CHANGED }
            );
          }
          appliedResultDigestSha256 = withCode(
            CODE_SESSION_SOURCE_INVALID,
            () =>
              applySessionArchivesToDir(paths.workDir, baseEntries, archivesToApply, {
                ignoreDirs: new Set(exportIgnoreDirs),
                relativeMountTargets,
                ...(request.archiveConflictStrategy !== undefined
                  ? { conflictStrategy: request.archiveConflictStrategy }
                  : {}),
                ...(config.externalMerger !== undefined ? { externalMerger: config.externalMerger } : {}),
              }).resultDigestSha256
          );
        }
        let jjInitialOpId: string | undefined;
        if (effectiveVcsMode === 'jj') {
          const ver = await runVcs('jj', ['--version'], paths.workDir);
          if (ver.status !== 0) {
            throw Object.assign(
              new Error(`Jujutsu ("jj") binary is unavailable for vcsMode "jj": ${ver.stderr || ver.errorCode || 'not found'}`),
              { code: CODE_RUNNER_VCS_UNAVAILABLE }
            );
          }
          const initRes = await runVcs('jj', ['git', 'init', '--colocate'], paths.workDir);
          if (initRes.status !== 0) {
            throw Object.assign(
              new Error(`Failed to initialize jj workspace in session "${sessionId}": ${initRes.stderr}`),
              { code: CODE_RUNNER_VCS_UNAVAILABLE }
            );
          }
          const opLogRes = await runVcs('jj', ['op', 'log', '--no-graph', '-T', 'id ++ "\\n"', '-n', '1'], paths.workDir);
          if (opLogRes.status === 0) {
            const firstLine = opLogRes.stdout.trim().split(/\r?\n/)[0]?.trim();
            if (firstLine) jjInitialOpId = firstLine;
          }
        }
        const meta: StoredSessionMeta = {
          sessionId,
          tenantId,
          sessionKey: request.sessionKey,
          claimEpoch: request.claimEpoch,
          baseDigestSha256,
          image: effectiveImage,
          excludeDirs,
          excludePatterns,
          exportIgnoreDirs,
          mounts: validatedMounts,
          relativeMountTargets: [...relativeMountTargets],
          ...(effectiveVcsMode !== 'none' ? { vcsMode: effectiveVcsMode } : {}),
          ...(jjInitialOpId !== undefined ? { jjInitialOpId } : {}),
          ...(resolvedRelaySocket !== undefined
            ? {
                relaySocketPath: resolvedRelaySocket,
                ...(providedRelaySocket !== undefined ? { relaySocketProvidedPath: providedRelaySocket } : {}),
                relaySocketClaimEpoch: request.claimEpoch,
              }
            : {}),
          expiresAtMs,
          createdAtMs: existing?.createdAtMs ?? nowMs,
        };
        await withClaimLock(paths, sessionId, () => {
          // A newer epoch may have claimed the session while its tree was built (it waits for this
          // open to finish): checked again here, so this write never replaces the newer claim.
          readOwnClaim();
          writeJsonAtomic(paths.basePath, baseEntries);
          writeJsonAtomic(paths.metaPath, meta);
        });
        return {
          sessionId,
          sessionKey: meta.sessionKey,
          claimEpoch: meta.claimEpoch,
          baseDigestSha256,
          ...(appliedResultDigestSha256 !== undefined ? { appliedResultDigestSha256 } : {}),
          expiresAtMs,
        };
      };

      const handle = await snapshotAndPersist();
      if (
        priorRelayResolved !== undefined &&
        resolvedRelaySocket !== priorRelayResolved &&
        priorRelayEpoch !== undefined
      ) {
        await notifySessionClosedBestEffort(sessionId, priorRelayEpoch, 'takeover', priorRelayReported);
      }
      return handle;
    } catch (err) {
      // A refused, half-built or half-applied new session must not leave a session tree behind; it
      // is removed while this open still holds the claim (never a newer holder's folder). A
      // takeover keeps its pending claim, so opening again at this epoch finishes it.
      if (!existing) {
        try {
          await removeSessionDir(rootDir, paths, sessionId, (m) => m.claimEpoch === request.claimEpoch);
        } catch {
          // best effort: the reaper removes an expired leftover
        }
      }
      if (allocatedByProvider !== undefined) {
        await notifySessionClosedBestEffort(sessionId, request.claimEpoch, 'open_failed', allocatedByProvider);
      }
      throw err;
    } finally {
      busy?.release();
    }
  };

  const execInSession = async (request: RunnerSessionExecRequest): Promise<RunnerExecResult> => {
    if (typeof request.command !== 'string' || request.command.trim().length === 0) {
      throw new Error('execInSession command must be a non-empty string.');
    }
    if (request.cwd !== undefined) {
      assertSafeRelativePath(request.cwd);
    }
    const { meta, paths } = loadAuthorizedSession(request.tenantId, request.sessionId, request.claimEpoch);
    const busy = tryLockBusy(paths, meta.claimEpoch, 'exec');
    if (!busy) {
      throw sessionBusyError(`Session "${meta.sessionId}" already has a command running.`);
    }
    try {
      if (request.cwd !== undefined) {
        const cwdPath = join(paths.workDir, request.cwd);
        if (!existsSync(cwdPath) || !statSync(cwdPath).isDirectory()) {
          throw new Error(`Session cwd "${request.cwd}" does not exist as a directory.`);
        }
      }
      return await hooks.execCommand(meta, paths.workDir, request, () =>
        assertStillHeld(paths, meta.sessionId, meta.claimEpoch)
      );
    } finally {
      busy.release();
    }
  };

  const spawnInSession = async (request: RunnerSessionSpawnRequest): Promise<RunnerSessionProcess> => {
    if (!hooks.spawnCommand) {
      throw new Error('This runner driver does not support interactive sessions (spawnInSession).');
    }
    if (typeof request.command !== 'string' || request.command.trim().length === 0) {
      throw new Error('spawnInSession command must be a non-empty string.');
    }
    if (request.cwd !== undefined) {
      assertSafeRelativePath(request.cwd);
    }
    const { meta, paths } = loadAuthorizedSession(request.tenantId, request.sessionId, request.claimEpoch);
    const busy = tryLockBusy(paths, meta.claimEpoch, 'spawn');
    if (!busy) {
      throw sessionBusyError(`Session "${meta.sessionId}" already has a command running.`);
    }
    try {
      if (request.cwd !== undefined) {
        const cwdPath = join(paths.workDir, request.cwd);
        if (!existsSync(cwdPath) || !statSync(cwdPath).isDirectory()) {
          throw new Error(`Session cwd "${request.cwd}" does not exist as a directory.`);
        }
      }
      const proc = await hooks.spawnCommand(meta, paths.workDir, request, () =>
        assertStillHeld(paths, meta.sessionId, meta.claimEpoch)
      );
      const wrappedDone = proc.done.finally(() => {
        busy.release();
      });
      return {
        writeStdin: (chunk) => proc.writeStdin(chunk),
        endStdin: () => proc.endStdin(),
        kill: () => proc.kill(),
        done: wrappedDone,
        ...(proc.cwd !== undefined ? { cwd: proc.cwd } : {}),
      };
    } catch (err) {
      busy.release();
      throw err;
    }
  };

  const exportSessionArchive = async (request: {
    tenantId?: string;
    sessionId: string;
    claimEpoch: number;
  }): Promise<RunnerSessionArchive> => {
    const { meta, paths } = loadAuthorizedSession(request.tenantId, request.sessionId, request.claimEpoch);
    // Held while the tree is read, so no command (in any process) changes it halfway through.
    const busy = tryLockBusy(paths, meta.claimEpoch, 'export');
    if (!busy) {
      throw sessionBusyError(`Cannot export session "${meta.sessionId}" while a command is running.`);
    }
    try {
      const baseEntries = JSON.parse(readFileSync(paths.basePath, 'utf8')) as RunnerTreeEntry[];
      const currentEntries = scanTree(paths.workDir, {
        ignoreDirs: new Set(meta.exportIgnoreDirs),
        relativeMountTargets: new Set(meta.relativeMountTargets),
        maxFiles: config.maxSessionFiles,
      });
      const entries = diffTrees(
        baseEntries,
        currentEntries,
        (relPath, maxRemaining) => readSessionFileNoFollow(join(paths.workDir, relPath), maxRemaining),
        config.maxSessionArchiveBytes
      );
      // Another process may have taken the session over (and reset its files) while it was read.
      assertStillHeld(paths, meta.sessionId, meta.claimEpoch);
      const resultDigestSha256 = computeTreeDigest(currentEntries);
      return {
        format: RUNNER_SESSION_ARCHIVE_FORMAT,
        sessionId: meta.sessionId,
        claimEpoch: meta.claimEpoch,
        baseDigestSha256: meta.baseDigestSha256,
        resultDigestSha256,
        entries,
      };
    } finally {
      busy.release();
    }
  };

  const closeSession = async (request: {
    tenantId?: string;
    sessionId: string;
    claimEpoch: number;
  }): Promise<void> => {
    assertPositiveEpoch(request.claimEpoch);
    const rootDir = requireSessionRoot();
    if (!SESSION_ID_RE.test(request.sessionId)) return;
    const paths = sessionPaths(rootDir, request.sessionId);
    const meta = readMeta(paths.metaPath);
    if (!meta) return;
    const tenantId = request.tenantId ?? '';
    if (meta.tenantId !== tenantId) {
      throw sessionNotFoundError(request.sessionId);
    }
    if (request.claimEpoch !== meta.claimEpoch) {
      throw staleEpochError(request.sessionId, meta.claimEpoch, request.claimEpoch);
    }
    // Only this epoch's containers and older ones: what a newer holder starts while this close is
    // under way is never stopped by it.
    await hooks.stopSession(meta.sessionId, request.claimEpoch);
    // Then wait for a command of this epoch or an older one to unwind, in whichever process it
    // runs. Once a newer epoch claims the session there is nothing left for this close to do.
    const busy = await waitLockBusy(paths, request.claimEpoch, 'close', () => {
      const now = readMeta(paths.metaPath);
      if (now && now.claimEpoch !== request.claimEpoch) {
        throw staleEpochError(request.sessionId, now.claimEpoch, request.claimEpoch);
      }
    });
    let outcome: { readonly removed: boolean; readonly activeEpoch?: number };
    try {
      outcome = await removeSessionDir(
        rootDir,
        paths,
        meta.sessionId,
        (m) => m.tenantId === tenantId && m.claimEpoch === request.claimEpoch
      );
    } finally {
      busy.release();
    }
    if (!outcome.removed && outcome.activeEpoch !== undefined) {
      throw staleEpochError(request.sessionId, outcome.activeEpoch, request.claimEpoch);
    }
    if (outcome.removed && config.onSessionClosed) {
      const reportedRelayPath = meta.relaySocketProvidedPath ?? meta.relaySocketPath;
      try {
        await config.onSessionClosed({
          sessionId: meta.sessionId,
          claimEpoch: meta.relaySocketClaimEpoch ?? meta.claimEpoch,
          reason: 'closed',
          ...(reportedRelayPath !== undefined ? { relaySocketPath: reportedRelayPath } : {}),
        });
      } catch {
        // best effort cleanup
      }
    }
  };


  const readSessionFiles = async (request: {
    tenantId?: string;
    sessionId: string;
    claimEpoch: number;
    paths: readonly string[];
    maxBytesPerFile?: number;
  }): Promise<Readonly<Record<string, string>>> => {
    const { meta, paths } = loadAuthorizedSession(request.tenantId, request.sessionId, request.claimEpoch);
    const maxBytes = Math.max(1, Math.min(finiteOr(request.maxBytesPerFile, 1_048_576), 16 * 1024 * 1024));
    const result: Record<string, string> = {};
    const decoder = new TextDecoder('utf-8', { fatal: true });
    for (const relPath of request.paths) {
      assertSafeRelativePath(relPath);
      const fullPath = join(paths.workDir, relPath);
      try {
        const buf = readSessionFileNoFollow(fullPath, maxBytes);
        if (buf.includes(0)) continue;
        result[relPath] = decoder.decode(buf);
      } catch {
        // Missing, symlink, binary, or oversized files are safely omitted
      }
    }
    assertStillHeld(paths, meta.sessionId, meta.claimEpoch);
    return result;
  };

  return {
    openSession,
    execInSession,
    ...(hooks.spawnCommand ? { spawnInSession } : {}),
    readSessionFiles,
    exportSessionArchive,
    closeSession,
    reapExpiredSessions,
  };
}
