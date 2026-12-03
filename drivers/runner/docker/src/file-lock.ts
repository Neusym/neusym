import { randomBytes } from 'node:crypto';
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeSync,
} from 'node:fs';
import { hostname } from 'node:os';
import { dirname } from 'node:path';

/**
 * Cross-process locks on a shared folder, for state that several runner processes (workers on one
 * host, or containers sharing a volume) read and write: a session's meta, its running command, a
 * snapshot pool.
 *
 * A lock is a file created with O_CREAT|O_EXCL ("wx"), which succeeds for exactly one creator on
 * macOS and Linux, local disks and NFSv3+ alike, and needs no native module. It records its owner
 * (pid, host, a random token). A holder that crashed leaves the file behind, so a lock counts as
 * abandoned (stale) when its owner's process is gone (same host and pid namespace only: a pid from
 * another container means nothing here) or when the file has not been touched for `staleMs`. A
 * long-held lock keeps its file fresh with a heartbeat. Removing a stale lock, and releasing one's
 * own, happen under a short-lived guard file and re-read the owner first, so two processes that
 * both judged a lock stale never remove a lock a third one has just taken.
 */

export interface FileLockOwner {
  readonly pid: number;
  /** The host name and, on Linux, the pid namespace that `pid` belongs to. */
  readonly host: string;
  readonly token: string;
  readonly acquiredAtMs: number;
  readonly data?: Readonly<Record<string, unknown>>;
}

export interface FileLockTiming {
  /** A lock whose file has not been touched for this long is taken as abandoned. */
  readonly staleMs: number;
  /** While held, the file's mtime is refreshed this often (omit for locks held only briefly). */
  readonly heartbeatMs?: number;
}

export interface AcquireFileLockOptions extends FileLockTiming {
  /** Stored with the owner, for waiters to read (for example the claim epoch of a running command). */
  readonly data?: Readonly<Record<string, unknown>>;
  /** Gives up after this long by throwing `onTimeout()`; omitted, waits until the lock is free or stale. */
  readonly waitMs?: number;
  readonly onTimeout?: () => Error;
  /** Runs before every retry with the current owner; throws to stop waiting. */
  readonly check?: (owner: FileLockOwner | undefined) => void;
}

export interface HeldFileLock {
  readonly path: string;
  readonly token: string;
  /** Whether the lock file still names this holder. */
  isHeld(): boolean;
  /** Removes the lock file if it still names this holder. Safe to call more than once. */
  release(): void;
}

/** How long a guard file may exist before it is taken as left by a crashed process. */
const GUARD_STALE_MS = 2_000;
const GUARD_WAIT_MS = 5_000;

let localHostId: string | undefined;

function getLocalHostId(): string {
  if (localHostId === undefined) {
    let pidNamespace = '';
    try {
      pidNamespace = readlinkSync('/proc/self/ns/pid');
    } catch {
      // Not Linux: the host name alone identifies the pid space.
    }
    localHostId = pidNamespace ? `${hostname()}#${pidNamespace}` : hostname();
  }
  return localHostId;
}

function errCode(err: unknown): unknown {
  return (err as { code?: unknown } | null)?.code;
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** The owner recorded in the lock file at `path`; `undefined` when there is no lock file. */
export function readFileLockOwner(path: string): FileLockOwner | undefined {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<FileLockOwner> | null;
    if (
      parsed &&
      typeof parsed.pid === 'number' &&
      typeof parsed.host === 'string' &&
      typeof parsed.token === 'string' &&
      typeof parsed.acquiredAtMs === 'number'
    ) {
      return parsed as FileLockOwner;
    }
  } catch {
    // Being written right now, or damaged: judged by the file's age alone.
  }
  return { pid: 0, host: '', token: '', acquiredAtMs: 0 };
}

function ownerProcessGone(owner: FileLockOwner): boolean {
  if (owner.host !== getLocalHostId() || !Number.isInteger(owner.pid) || owner.pid <= 0) return false;
  if (owner.pid === process.pid) return false;
  try {
    process.kill(owner.pid, 0);
    return false;
  } catch (err) {
    // EPERM: the process exists but belongs to another user.
    return errCode(err) === 'ESRCH';
  }
}

/** Whether the lock at `path`, held by `owner`, was abandoned. */
export function isFileLockStale(path: string, owner: FileLockOwner, staleMs: number): boolean {
  if (ownerProcessGone(owner)) return true;
  try {
    return Date.now() - statSync(path).mtimeMs > staleMs;
  } catch {
    return true;
  }
}

/** Runs `fn` while holding the guard file of `path` (a few system calls at most). */
function withGuard<T>(path: string, fn: () => T): T {
  const guard = `${path}.guard`;
  const deadline = Date.now() + GUARD_WAIT_MS;
  for (;;) {
    try {
      closeSync(openSync(guard, 'wx', 0o600));
      break;
    } catch (err) {
      if (errCode(err) !== 'EEXIST') throw err;
    }
    try {
      if (Date.now() - statSync(guard).mtimeMs > GUARD_STALE_MS) unlinkSync(guard);
    } catch {
      // Removed by its holder meanwhile.
    }
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for the guard of lock "${path}".`);
    }
    sleepSync(1);
  }
  try {
    return fn();
  } finally {
    try {
      unlinkSync(guard);
    } catch {
      // Already gone.
    }
  }
}

/**
 * Removes the lock at `path` if it is still held by the abandoned owner `observed`; a lock taken
 * since by someone else is left alone. Returns whether the path is free now.
 */
export function breakStaleFileLock(path: string, observed: FileLockOwner, staleMs: number): boolean {
  return withGuard(path, () => {
    const current = readFileLockOwner(path);
    if (current === undefined) return true;
    if (current.token !== observed.token || !isFileLockStale(path, current, staleMs)) return false;
    try {
      unlinkSync(path);
    } catch (err) {
      if (errCode(err) !== 'ENOENT') throw err;
    }
    return true;
  });
}

function createLockFile(path: string, owner: FileLockOwner): boolean {
  let fd: number;
  try {
    fd = openSync(path, 'wx', 0o600);
  } catch (err) {
    if (errCode(err) === 'EEXIST') return false;
    throw err;
  }
  try {
    writeSync(fd, JSON.stringify(owner));
  } finally {
    closeSync(fd);
  }
  return true;
}

function holdLock(path: string, owner: FileLockOwner, timing: FileLockTiming): HeldFileLock {
  let released = false;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  if (timing.heartbeatMs !== undefined && timing.heartbeatMs > 0) {
    heartbeat = setInterval(() => {
      if (readFileLockOwner(path)?.token !== owner.token) {
        clearInterval(heartbeat);
        return;
      }
      try {
        const now = new Date();
        utimesSync(path, now, now);
      } catch {
        // Removed meanwhile; the next beat stops.
      }
    }, timing.heartbeatMs);
    heartbeat.unref?.();
  }
  return {
    path,
    token: owner.token,
    isHeld: () => !released && readFileLockOwner(path)?.token === owner.token,
    release: () => {
      if (released) return;
      released = true;
      if (heartbeat !== undefined) clearInterval(heartbeat);
      try {
        withGuard(path, () => {
          if (readFileLockOwner(path)?.token === owner.token) unlinkSync(path);
        });
      } catch {
        // Best effort: a lock left behind is stale once this process is gone or the file ages.
      }
    },
  };
}

/** Takes the lock at `path` if it is free or abandoned; `undefined` when someone holds it. Never waits. */
export function tryAcquireFileLock(
  path: string,
  timing: FileLockTiming,
  data?: Readonly<Record<string, unknown>>
): HeldFileLock | undefined {
  mkdirSync(dirname(path), { recursive: true });
  const owner: FileLockOwner = {
    pid: process.pid,
    host: getLocalHostId(),
    token: randomBytes(12).toString('hex'),
    acquiredAtMs: Date.now(),
    ...(data !== undefined ? { data } : {}),
  };
  for (let attempt = 0; attempt < 3; attempt++) {
    if (createLockFile(path, owner)) return holdLock(path, owner, timing);
    const current = readFileLockOwner(path);
    if (current === undefined) continue;
    if (!isFileLockStale(path, current, timing.staleMs)) return undefined;
    if (!breakStaleFileLock(path, current, timing.staleMs)) return undefined;
  }
  return undefined;
}

/** Takes the lock at `path`, waiting (with backoff) while a live holder has it. */
export async function acquireFileLock(path: string, options: AcquireFileLockOptions): Promise<HeldFileLock> {
  const started = Date.now();
  let delayMs = 2;
  for (;;) {
    const lock = tryAcquireFileLock(path, options, options.data);
    if (lock) return lock;
    if (options.waitMs !== undefined && Date.now() - started >= options.waitMs) {
      throw options.onTimeout?.() ?? new Error(`Timed out waiting for lock "${path}".`);
    }
    await new Promise<void>((resolve) => setTimeout(resolve, delayMs + Math.floor(Math.random() * delayMs)));
    delayMs = Math.min(delayMs * 2, 50);
    options.check?.(readFileLockOwner(path));
  }
}
