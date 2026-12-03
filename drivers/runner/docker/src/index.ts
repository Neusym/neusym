import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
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
  RUNNER_RELAY_SOCKET_TARGET,
  assertSafeImageRef,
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
  type RunnerSnapshotStrategy,
  type RunnerWorkspaceSpec,
} from '@neusym/contract-runner';
import type { Clock, DriverDefinition, DriverManifest } from '@neusym/sdk';
import driverJson from '../driver.json' with { type: 'json' };
import {
  createSessionManager,
  DEFAULT_MAX_SESSION_ARCHIVE_BYTES,
  DEFAULT_MAX_SESSION_FILES,
  DEFAULT_SESSION_TTL_MS,
  type ExternalStructuredMerger,
  type RelaySocketCleanupFn,
  type RelaySocketProvider,
  type SessionVcsExecFn,
} from '@neusym/lib-runner-sessions';

export {
  applySessionArchiveToDir,
  applySessionArchivesToDir,
  diffTrees,
  isRelativeSymlinkWithinTree,
  readSessionFileNoFollow,
  scanTree,
  snapshotTree,
  type ApplySessionArchiveOptions,
  type ApplySessionArchivesOptions,
  type ExternalStructuredMerger,
  type ScanTreeOptions,
  type SnapshotTreeOptions,
} from '@neusym/lib-runner-sessions';
export {
  acquireFileLock,
  breakStaleFileLock,
  isFileLockStale,
  readFileLockOwner,
  tryAcquireFileLock,
  type AcquireFileLockOptions,
  type FileLockOwner,
  type FileLockTiming,
  type HeldFileLock,
} from '@neusym/lib-runner-sessions';
export {
  createSessionManager,
  DEFAULT_MAX_SESSION_ARCHIVE_BYTES,
  DEFAULT_MAX_SESSION_FILES,
  DEFAULT_SESSION_TTL_MS,
  type RelaySocketCleanupFn,
  type RelaySocketCloseContext,
  type RelaySocketCloseReason,
  type RelaySocketContext,
  type RelaySocketProvider,
  type SessionExecutionHooks,
  type SessionManagerConfig,
  type StoredSessionMeta,
} from '@neusym/lib-runner-sessions';

export const DOCKER_RUNNER_MANIFEST: DriverManifest = driverJson as DriverManifest;

const DEFAULT_IMAGE = 'node:22-alpine';
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_OUTPUT_BYTES = 262_144;
const DEFAULT_MAX_PATCH_FILE_BYTES = 1_048_576;
const DEFAULT_MAX_PATCH_TOTAL_BYTES = 4_194_304;
const DEFAULT_MEMORY = '256m';
const DEFAULT_CPUS = 1;
const DEFAULT_PIDS_LIMIT = 128;
const DEFAULT_TMPFS_SIZE = '64m';
/** Non-root fallback UID:GID used when `user: "auto"` runs on a rootful daemon from a UID 0 host process. */
export const DEFAULT_NON_ROOT_USER = '65534:65534';
/** How long a timed-out run waits for `docker rm -f` before it returns anyway. */
const CONTAINER_REMOVAL_WAIT_MS = 30_000;
const SIZE_SPEC_RE = /^[1-9][0-9]*[bBkKmMgG]?$/;
let containerSeq = 0;

export function isRootUserSpec(user: string): boolean {
  const trimmed = user.trim();
  return trimmed === '0' || trimmed === 'root' || trimmed.startsWith('0:') || trimmed.startsWith('root:');
}

/**
 * A container name no other runner on the daemon picks. Workers in separate containers sharing one
 * docker socket often run as the same pid (1), so pid and counter alone collide: the second `docker
 * run --name` fails, and a timed-out run's `docker rm -f <name>` could hit the other worker's container.
 */
export function newContainerName(kind: 'run' | 'ses'): string {
  return `neusym-${kind}-${process.pid}-${++containerSeq}-${randomBytes(4).toString('hex')}`;
}

export interface DockerSpawnResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly stdoutTruncated: boolean;
  readonly stderrTruncated: boolean;
  readonly timedOut: boolean;
}

export type DockerExecFn = (
  dockerArgs: readonly string[],
  options: {
    timeoutMs: number;
    maxOutputBytes: number;
    workDir: string;
    signal?: AbortSignal;
    onStdout?: (chunk: string) => void;
  }
) => Promise<DockerSpawnResult>;

export interface DockerRunnerOptions {
  /** `none`, `bridge`, or a user-defined network's name (see `assertSafeDockerNetwork`). */
  network?: string;
  runtime?: string;
  defaultImage?: string;
  allowedImages?: readonly string[];
  memory?: string;
  cpus?: number;
  pidsLimit?: number;
  tmpfsSize?: string;
  maxTimeoutMs?: number;
  maxPatchFileBytes?: number;
  maxPatchTotalBytes?: number;
  allowedMountRoots?: readonly string[];
  defaultExcludeDirs?: readonly string[];
  defaultPatchIgnoreDirs?: readonly string[];
  extraSecretFilePatterns?: readonly string[];
  allowWritableMounts?: boolean;
  workspaces?: Readonly<Record<string, RunnerWorkspaceSpec>>;
  sessionRootDir?: string;
  sessionTtlMs?: number;
  maxSessionArchiveBytes?: number;
  maxSessionFiles?: number;
  snapshotStrategy?: RunnerSnapshotStrategy;
  snapshotPoolDir?: string;
  snapshotPoolMaxEntries?: number;
  vcsExecFn?: SessionVcsExecFn;
  externalMerger?: ExternalStructuredMerger;
  allowedRelaySocketDirs?: readonly string[];
  /** Optional host-side provider allocating a per-session Unix socket bound to run/claim identity. */
  relaySocketProvider?: RelaySocketProvider;
  /** Optional host-side cleanup hook invoked after a session is closed or reaped. */
  onSessionClosed?: RelaySocketCleanupFn;
  clock?: Clock;
  /** Test seam overriding the detected host `uid:gid` string used by `user: "auto"` / `"host"`. */
  hostUser?: string;
  /**
   * Who the command runs as (review #40):
   * - "auto" (default): the host's uid:gid on a rootful daemon, so files the command writes into the
   *   bind-mounted workspace stay deletable by the host; the image's user on a rootless daemon
   *   (rootless Docker, Podman), where the container's root already is the host user and another
   *   uid would map to a subordinate id that cannot write the workspace.
   * - "host": always this process's uid:gid.
   * - "image": always the image's user.
   * - an explicit "<uid>[:<gid>]".
   */
  user?: string;
  /**
   * Whether the daemon runs rootless, for `user: "auto"`. Defaults to asking the docker CLI once
   * (`docker info`); with a custom `execFn` there is no CLI to ask, so it is taken as rootful.
   */
  detectRootless?: () => Promise<boolean>;
  /** Optional test injection replacing the `docker` CLI subprocess call. */
  execFn?: DockerExecFn;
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

/**
 * Builds hardened `docker run` CLI arguments enforcing offline isolation, dropped capabilities,
 * read-only rootfs, no-new-privileges, bounded tmpfs/memory/CPU/PIDs, explicit env, and validated mounts.
 */
const DOCKER_NETWORK_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/;

/**
 * The network a session container may join: `none`, Docker's `bridge` (open egress), or a network the
 * operator created by name, typically `--internal` with an allowlisting proxy as its only way out.
 * `host` (the host's own network stack) and `container:<id>` (another container's) are refused.
 */
export function assertSafeDockerNetwork(network: string): string {
  if (network === 'none' || network === 'bridge') return network;
  if (network === 'host' || network === 'default' || !DOCKER_NETWORK_RE.test(network)) {
    throw new Error(`runner-docker network "${network}" is not allowed: use "none", "bridge", or a user-defined network name.`);
  }
  return network;
}

/**
 * Writes a runner env to a private file for `docker run --env-file`: a fresh 0700 folder, a 0600
 * file, removed by `cleanup()` once the command has ended. Refuses a name that is not a shell
 * identifier and a value with a line break (an env file cannot carry one).
 */
export function writeDockerEnvFile(env: Readonly<Record<string, string>> | undefined): {
  readonly path: string | undefined;
  cleanup(): void;
} {
  const entries = Object.entries(env ?? {});
  if (entries.length === 0) return { path: undefined, cleanup: () => {} };
  const lines: string[] = [];
  for (const [key, value] of entries) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      throw new Error(`Invalid runner environment variable name "${key}".`);
    }
    if (/[\r\n\0]/.test(value)) {
      throw new Error(`Runner environment variable "${key}" has a line break or NUL, which docker --env-file cannot carry.`);
    }
    lines.push(`${key}=${value}`);
  }
  const dir = mkdtempSync(join(tmpdir(), 'neusym-env-'));
  const path = join(dir, 'env');
  try {
    writeFileSync(path, `${lines.join('\n')}\n`, { mode: 0o600 });
  } catch (err) {
    rmSync(dir, { recursive: true, force: true });
    throw err;
  }
  return { path, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

export function buildDockerRunArgs(params: {
  workDir: string;
  network: string;
  runtime?: string;
  containerName?: string;
  image: string;
  command: string;
  args: readonly string[];
  /** A file of `NAME=value` lines (see `writeDockerEnvFile`): values never reach docker's argv. */
  envFile?: string;
  memory?: string;
  cpus?: number;
  pidsLimit?: number;
  tmpfsSize?: string;
  cwd?: string;
  mounts?: readonly RunnerMountSpec[];
  /** Optional container labels (e.g. `neusym.session`, `neusym.epoch`). */
  labels?: Readonly<Record<string, string>>;
  /** Optional host Unix domain socket mounted read-only at `RUNNER_RELAY_SOCKET_TARGET`. */
  relaySocketPath?: string;
  /** `--user` value ("<uid>[:<gid>]"); omitted, the image's user runs the command. */
  user?: string;
  /** When true, pass `-i` to `docker run` so stdin stays open for bidirectional protocols. */
  interactive?: boolean;
}): readonly string[] {
  const memory = params.memory ?? DEFAULT_MEMORY;
  const cpus = params.cpus ?? DEFAULT_CPUS;
  const pidsLimit = params.pidsLimit ?? DEFAULT_PIDS_LIMIT;
  const tmpfsSize = params.tmpfsSize ?? DEFAULT_TMPFS_SIZE;

  if (typeof memory !== 'string' || !SIZE_SPEC_RE.test(memory)) {
    throw new Error(`Invalid Docker memory limit "${String(memory)}".`);
  }
  if (typeof tmpfsSize !== 'string' || !SIZE_SPEC_RE.test(tmpfsSize)) {
    throw new Error(`Invalid Docker tmpfsSize "${String(tmpfsSize)}".`);
  }
  if (typeof cpus !== 'number' || !Number.isFinite(cpus) || cpus < 0.1 || cpus > 64) {
    throw new Error(`Invalid Docker cpus limit "${String(cpus)}".`);
  }
  if (typeof pidsLimit !== 'number' || !Number.isInteger(pidsLimit) || pidsLimit < 16 || pidsLimit > 16384) {
    throw new Error(`Invalid Docker pidsLimit "${String(pidsLimit)}".`);
  }

  assertSafeImageRef(params.image, 'Docker');
  if (params.cwd !== undefined) {
    assertSafeRelativePath(params.cwd);
  }

  const out: string[] = [
    'run',
    '--rm',
    ...(params.interactive ? ['-i'] : []),
    '--init',
    ...(params.containerName ? ['--name', params.containerName] : []),
    '--network',
    assertSafeDockerNetwork(params.network),
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
    '--read-only',
    '--tmpfs',
    `/tmp:rw,noexec,nosuid,size=${tmpfsSize}`,
    '--pids-limit',
    String(pidsLimit),
    '--memory',
    memory,
    '--cpus',
    String(cpus),
  ];
  if (params.runtime) {
    out.push('--runtime', params.runtime);
  }
  if (params.user !== undefined) {
    if (!/^\d+(:\d+)?$/.test(params.user)) {
      throw new Error(`Invalid Docker user "${params.user}" (expected "<uid>[:<gid>]").`);
    }
    out.push('--user', params.user);
  }
  for (const [k, v] of Object.entries(params.labels ?? {})) {
    if (!/^[A-Za-z0-9._-]+$/.test(k) || v.includes('\0') || v.includes('\n') || v.includes('\r')) {
      throw new Error(`Invalid Docker label "${k}=${v}".`);
    }
    out.push('--label', `${k}=${v}`);
  }
  const containerCwd = params.cwd ? `/workspace/${params.cwd}` : '/workspace';
  out.push('-v', `${params.workDir}:/workspace:rw`, '-w', containerCwd);

  if (params.relaySocketPath !== undefined) {
    assertValidHostMountPath(params.relaySocketPath);
    out.push('-v', `${params.relaySocketPath}:${RUNNER_RELAY_SOCKET_TARGET}:ro`);
  }

  for (const mount of params.mounts ?? []) {
    assertValidHostMountPath(mount.hostPath);
    assertSafeMountTarget(mount.target);
    const containerTarget = mount.target.startsWith('/') ? mount.target : `/workspace/${mount.target}`;
    const mode = mount.readOnly === false ? 'rw' : 'ro';
    out.push('-v', `${mount.hostPath}:${containerTarget}:${mode}`);
  }

  // The session env goes in through a private file, not argv (a value there shows in the host's
  // process list, and a runner env often carries credentials) and not the docker CLI's own
  // environment (proxy or DOCKER_* variables meant for the session would change how the CLI itself
  // reaches its daemon).
  if (params.envFile !== undefined) out.push('--env-file', params.envFile);
  out.push(params.image, params.command, ...params.args);
  return out;
}

function snapshotDirectory(options: {
  srcRoot: string;
  destRoot: string;
  excludeDirs: ReadonlySet<string>;
  excludePatterns: readonly string[];
  relativeMountTargets: ReadonlySet<string>;
  baselineHashes: Map<string, string>;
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
      baselineHashes.set(rel, sha256(buf));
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

/**
 * Asks the docker CLI whether its daemon runs rootless: Docker lists `name=rootless` in its security
 * options, Podman reports `host.security.rootless`. A CLI that cannot answer within 5s, or answers
 * something else, is taken as rootful.
 */
const probeDockerRootless = (): Promise<boolean> =>
  new Promise((resolvePromise) => {
    let out = '';
    let settled = false;
    const done = (rootless: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(rootless);
    };
    const child = spawn('docker', ['info', '--format', '{{json .}}'], { shell: false, stdio: ['ignore', 'pipe', 'ignore'] });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      done(false);
    }, 5_000);
    timer.unref?.();
    child.stdout.on('data', (chunk: Buffer) => {
      if (out.length < 1_000_000) out += chunk.toString('utf8');
    });
    child.on('error', () => done(false));
    child.on('close', (code) => {
      if (code !== 0) return done(false);
      try {
        const info = JSON.parse(out) as {
          SecurityOptions?: unknown;
          host?: { security?: { rootless?: unknown } };
        };
        const dockerRootless =
          Array.isArray(info.SecurityOptions) &&
          info.SecurityOptions.some((o) => typeof o === 'string' && o.split(',').includes('name=rootless'));
        done(dockerRootless || info.host?.security?.rootless === true);
      } catch {
        done(false);
      }
    });
  });

/**
 * Picks, from `docker ps --format '{{.ID}} {{.Label "neusym.epoch"}}'` output, the containers started
 * at `maxEpoch` or an older epoch. A container without a readable epoch label counts as epoch 0 (an
 * older runner started it), so any holder may stop it; one labelled with a newer epoch is never picked.
 */
export function selectSessionContainersUpToEpoch(psOutput: string, maxEpoch: number): readonly string[] {
  const ids: string[] = [];
  for (const line of psOutput.split(/\r?\n/)) {
    const [id, label] = line.trim().split(/\s+/, 2);
    if (!id) continue;
    const epoch = label !== undefined && /^[1-9][0-9]*$/.test(label) ? Number(label) : 0;
    if (epoch <= maxEpoch) ids.push(id);
  }
  return ids;
}

/**
 * Removes the session's containers started at `maxEpoch` or an older epoch (labels `neusym.session` and
 * `neusym.epoch`). Matching on the session label alone let a stale holder's close remove the container
 * a newer holder had started in the meantime.
 */
export const stopDockerSessionContainers = (sessionId: string, maxEpoch: number): Promise<void> =>
  new Promise((resolvePromise) => {
    let out = '';
    const ps = spawn(
      'docker',
      ['ps', '-a', '--filter', `label=neusym.session=${sessionId}`, '--format', '{{.ID}} {{.Label "neusym.epoch"}}'],
      { shell: false, stdio: ['ignore', 'pipe', 'ignore'] }
    );
    const timer = setTimeout(() => {
      ps.kill('SIGKILL');
      resolvePromise();
    }, 10_000);
    timer.unref?.();
    ps.stdout.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8');
    });
    ps.on('error', () => {
      clearTimeout(timer);
      resolvePromise();
    });
    ps.on('close', () => {
      clearTimeout(timer);
      const ids = selectSessionContainersUpToEpoch(out, maxEpoch);
      if (ids.length === 0) {
        resolvePromise();
        return;
      }
      const rm = spawn('docker', ['rm', '-f', ...ids], { shell: false, stdio: 'ignore' });
      const rmTimer = setTimeout(() => {
        rm.kill('SIGKILL');
        resolvePromise();
      }, CONTAINER_REMOVAL_WAIT_MS);
      rmTimer.unref?.();
      rm.once('error', () => {
        clearTimeout(rmTimer);
        resolvePromise();
      });
      rm.once('close', () => {
        clearTimeout(rmTimer);
        resolvePromise();
      });
    });
  });

const defaultDockerExec: DockerExecFn = (dockerArgs, { timeoutMs, maxOutputBytes, signal, onStdout }) =>
  new Promise((resolvePromise, reject) => {
    if (signal?.aborted) {
      resolvePromise({
        exitCode: null,
        stdout: '',
        stderr: '',
        stdoutTruncated: false,
        stderrTruncated: false,
        timedOut: false,
      });
      return;
    }
    const child = spawn('docker', [...dockerArgs], {
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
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
      if (!onStdout || text.length === 0) return;
      try {
        onStdout(text);
      } catch {
        // caller streaming callback errors must not break capture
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

    const nameIdx = dockerArgs.indexOf('--name');
    const containerName = nameIdx >= 0 ? dockerArgs[nameIdx + 1] : undefined;

    // Killing the CLI child does not stop the container: until `docker rm -f` has finished, the
    // container can still write into the bind-mounted workspace. The result (and with it workspace
    // cleanup) waits for the removal, bounded so a hung daemon cannot hold the run forever (review #35).
    let containerGone: Promise<void> = Promise.resolve();
    let killStarted = false;
    const stopContainer = (): void => {
      if (killStarted) return;
      killStarted = true;
      if (containerName) {
        containerGone = new Promise<void>((done) => {
          const bound = setTimeout(done, CONTAINER_REMOVAL_WAIT_MS);
          const finish = (): void => {
            clearTimeout(bound);
            done();
          };
          try {
            const killer = spawn('docker', ['rm', '-f', containerName], {
              shell: false,
              stdio: 'ignore',
            });
            killer.once('error', finish);
            killer.once('close', finish);
          } catch {
            finish();
          }
        });
      }
      child.kill('SIGKILL');
    };

    const timer = setTimeout(() => {
      timedOut = true;
      stopContainer();
    }, timeoutMs);

    const onAbort = (): void => {
      aborted = true;
      stopContainer();
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    const cleanupListeners = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };

    child.once('error', (err) => {
      cleanupListeners();
      reject(err);
    });
    child.once('close', (code) => {
      flushStdout();
      cleanupListeners();
      void containerGone.then(() =>
        resolvePromise({
          exitCode: aborted ? null : code,
          stdout: Buffer.concat(outChunks).toString('utf8'),
          stderr: Buffer.concat(errChunks).toString('utf8'),
          stdoutTruncated,
          stderrTruncated,
          timedOut,
        })
      );
    });
  });

export function createDockerRunnerDriver(options: DockerRunnerOptions = {}): RunnerDriver {
  const network = options.network ?? 'none';
  const runtime = options.runtime;
  const defaultImage = options.defaultImage ?? DEFAULT_IMAGE;
  const allowedImages = options.allowedImages ? new Set(options.allowedImages) : undefined;
  const memory = options.memory ?? DEFAULT_MEMORY;
  const cpus = options.cpus ?? DEFAULT_CPUS;
  const pidsLimit = options.pidsLimit ?? DEFAULT_PIDS_LIMIT;
  const tmpfsSize = options.tmpfsSize ?? DEFAULT_TMPFS_SIZE;
  const maxTimeoutMs = options.maxTimeoutMs ?? DEFAULT_MAX_TIMEOUT_MS;
  const maxPatchFileBytes = options.maxPatchFileBytes ?? DEFAULT_MAX_PATCH_FILE_BYTES;
  const maxPatchTotalBytes = options.maxPatchTotalBytes ?? DEFAULT_MAX_PATCH_TOTAL_BYTES;
  const allowWritableMounts = options.allowWritableMounts === true;
  const defaultExcludeDirs = options.defaultExcludeDirs ?? DEFAULT_EXCLUDE_DIRS;
  const defaultPatchIgnoreDirs = options.defaultPatchIgnoreDirs ?? DEFAULT_PATCH_IGNORE_DIRS;
  const extraSecretFilePatterns = options.extraSecretFilePatterns ?? [];
  const configuredWorkspaces = options.workspaces ?? {};
  const execFn = options.execFn ?? defaultDockerExec;
  const userOption = options.user ?? 'auto';
  const hostUser =
    options.hostUser !== undefined
      ? options.hostUser
      : typeof process.getuid === 'function' && typeof process.getgid === 'function'
        ? `${process.getuid()}:${process.getgid()}`
        : undefined;
  const detectRootless = options.detectRootless ?? (options.execFn !== undefined ? async () => false : probeDockerRootless);
  let rootless: Promise<boolean> | undefined;
  /** The `--user` value for a run, or `undefined` for the image's user. */
  const runAsUser = async (): Promise<string | undefined> => {
    if (userOption === 'image') return undefined;
    if (userOption === 'host') return hostUser;
    if (userOption !== 'auto') return userOption;
    if (hostUser === undefined) return undefined;
    rootless ??= detectRootless().catch(() => false);
    if (await rootless) return undefined;
    return isRootUserSpec(hostUser) ? DEFAULT_NON_ROOT_USER : hostUser;
  };

  const sessionClock: Clock = options.clock ?? {
    nowMs: () => Date.now(),
    nowIso: () => new Date().toISOString(),
  };

  /**
   * The commands this driver has running in containers (one-shot runs, session commands, session
   * processes), each with how to stop it and a promise that settles once its container is gone:
   * `close()` stops them all and waits.
   */
  const activeCommands = new Set<{ readonly stop: () => void; readonly settled: Promise<void> }>();
  const trackCommand = <T>(stop: () => void, running: Promise<T>): Promise<T> => {
    const entry = { stop, settled: running.then(() => undefined, () => undefined) };
    activeCommands.add(entry);
    void entry.settled.then(() => activeCommands.delete(entry));
    return running;
  };

  const sessions = createSessionManager(
    {
      ...(options.sessionRootDir !== undefined ? { sessionRootDir: options.sessionRootDir } : {}),
      sessionTtlMs: options.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS,
      maxSessionArchiveBytes: options.maxSessionArchiveBytes ?? DEFAULT_MAX_SESSION_ARCHIVE_BYTES,
      maxSessionFiles: options.maxSessionFiles ?? DEFAULT_MAX_SESSION_FILES,
      defaultImage,
      ...(allowedImages !== undefined ? { allowedImages } : {}),
      ...(options.allowedMountRoots !== undefined ? { allowedMountRoots: options.allowedMountRoots } : {}),
      ...(options.defaultExcludeDirs !== undefined ? { defaultExcludeDirs: options.defaultExcludeDirs } : {}),
      ...(options.defaultPatchIgnoreDirs !== undefined
        ? { defaultPatchIgnoreDirs: options.defaultPatchIgnoreDirs }
        : {}),
      ...(options.extraSecretFilePatterns !== undefined
        ? { extraSecretFilePatterns: options.extraSecretFilePatterns }
        : {}),
      allowWritableMounts,
      ...(options.allowedRelaySocketDirs !== undefined
        ? { allowedRelaySocketDirs: options.allowedRelaySocketDirs }
        : {}),
      ...(options.relaySocketProvider !== undefined ? { relaySocketProvider: options.relaySocketProvider } : {}),
      ...(options.onSessionClosed !== undefined ? { onSessionClosed: options.onSessionClosed } : {}),
      ...(options.snapshotStrategy !== undefined ? { snapshotStrategy: options.snapshotStrategy } : {}),
      ...(options.snapshotPoolDir !== undefined ? { snapshotPoolDir: options.snapshotPoolDir } : {}),
      ...(options.snapshotPoolMaxEntries !== undefined
        ? { snapshotPoolMaxEntries: options.snapshotPoolMaxEntries }
        : {}),
      ...(options.vcsExecFn !== undefined ? { vcsExecFn: options.vcsExecFn } : {}),
      ...(options.externalMerger !== undefined ? { externalMerger: options.externalMerger } : {}),
      workspaces: configuredWorkspaces,
      clock: sessionClock,
    },
    {
      stopSession: async (sessionId, maxEpoch) => {
        if (options.execFn !== undefined) return;
        await stopDockerSessionContainers(sessionId, maxEpoch);
      },
      execCommand: async (meta, workDir, request, assertStillHeld) => {
        const timeoutMs = Math.max(
          1,
          Math.min(finiteOr(request.timeoutMs, DEFAULT_TIMEOUT_MS), maxTimeoutMs)
        );
        const maxOutputBytes = Math.max(0, finiteOr(request.maxOutputBytes, DEFAULT_MAX_OUTPUT_BYTES));
        const startedMs = Date.now();
        const containerName = newContainerName('ses');
        const runAs = await runAsUser();
        // The await above is a point where the session can be taken over; never start a stale container.
        assertStillHeld();
        const envFile = writeDockerEnvFile(request.env);
        try {
        const dockerArgs = buildDockerRunArgs({
          workDir,
          network,
          containerName,
          ...(runtime !== undefined ? { runtime } : {}),
          image: meta.image,
          command: request.command,
          args: request.args ?? [],
          ...(envFile.path !== undefined ? { envFile: envFile.path } : {}),
          memory,
          cpus,
          pidsLimit,
          tmpfsSize,
          ...(request.cwd !== undefined ? { cwd: request.cwd } : {}),
          ...(meta.mounts.length > 0 ? { mounts: meta.mounts } : {}),
          labels: {
            'neusym.session': meta.sessionId,
            'neusym.epoch': String(meta.claimEpoch),
          },
          ...(meta.relaySocketPath !== undefined ? { relaySocketPath: meta.relaySocketPath } : {}),
          ...(runAs !== undefined ? { user: runAs } : {}),
        });
        // Stopped by the caller's signal or by close(); either way the container is removed.
        const stopRun = new AbortController();
        const onCallerAbort = (): void => stopRun.abort();
        if (request.signal?.aborted) stopRun.abort();
        else request.signal?.addEventListener('abort', onCallerAbort, { once: true });
        try {
          const outcome = await trackCommand(
            () => stopRun.abort(),
            execFn(dockerArgs, {
              timeoutMs,
              maxOutputBytes,
              workDir,
              signal: stopRun.signal,
              ...(request.onStdout !== undefined ? { onStdout: request.onStdout } : {}),
            })
          );
          return {
            ...outcome,
            durationMs: Math.max(0, Date.now() - startedMs),
          };
        } finally {
          request.signal?.removeEventListener('abort', onCallerAbort);
        }
        } finally {
          envFile.cleanup();
        }
      },
      spawnCommand: async (meta, workDir, request, assertStillHeld) => {
        const timeoutMs = Math.max(
          1,
          Math.min(finiteOr(request.timeoutMs, DEFAULT_TIMEOUT_MS), maxTimeoutMs)
        );
        const maxOutputBytes = Math.max(0, finiteOr(request.maxOutputBytes, DEFAULT_MAX_OUTPUT_BYTES));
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
        const containerName = newContainerName('ses');
        const runAs = await runAsUser();
        assertStillHeld();
        const envFile = writeDockerEnvFile(request.env);
        // Until the CLI child runs, nothing else removes the env file: a refusal here (bad limits,
        // an argument spawn rejects) removes it before it propagates.
        const child = (() => {
          try {
            const dockerArgs = buildDockerRunArgs({
          workDir,
          network,
          containerName,
          interactive: true,
          ...(runtime !== undefined ? { runtime } : {}),
          image: meta.image,
          command: request.command,
          args: request.args ?? [],
          ...(envFile.path !== undefined ? { envFile: envFile.path } : {}),
          memory,
          cpus,
          pidsLimit,
          tmpfsSize,
          ...(request.cwd !== undefined ? { cwd: request.cwd } : {}),
          ...(meta.mounts.length > 0 ? { mounts: meta.mounts } : {}),
          labels: {
            'neusym.session': meta.sessionId,
            'neusym.epoch': String(meta.claimEpoch),
          },
          ...(meta.relaySocketPath !== undefined ? { relaySocketPath: meta.relaySocketPath } : {}),
          ...(runAs !== undefined ? { user: runAs } : {}),
            });
            return spawn('docker', [...dockerArgs], {
              shell: false,
              stdio: ['pipe', 'pipe', 'pipe'],
            });
          } catch (err) {
            envFile.cleanup();
            throw err;
          }
        })();
        const outChunks: Buffer[] = [];
        const errChunks: Buffer[] = [];
        let outBytes = 0;
        let errBytes = 0;
        let stdoutTruncated = false;
        let stderrTruncated = false;
        let timedOut = false;
        let aborted = false;
        let killRequested = false;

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
            // ignore
          }
        };
        const emitStderr = (text: string): void => {
          if (!request.onStderr || text.length === 0) return;
          try {
            request.onStderr(text);
          } catch {
            // ignore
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
          // ignore broken pipe
        });

        // Killing the CLI child does not stop the container: until `docker rm -f` has finished, it
        // can still write into the session's work tree. `done`, and with it the session's busy lock,
        // waits for the removal, bounded like a one-shot run's (review #35).
        let containerGone: Promise<void> = Promise.resolve();
        const forceStopContainer = (): void => {
          if (killRequested) return;
          killRequested = true;
          try {
            child.kill('SIGTERM');
          } catch {
            // ignore
          }
          containerGone = new Promise<void>((gone) => {
            const bound = setTimeout(gone, CONTAINER_REMOVAL_WAIT_MS);
            const finish = (): void => {
              clearTimeout(bound);
              gone();
            };
            try {
              const rmChild = spawn('docker', ['rm', '-f', containerName], { shell: false, stdio: 'ignore' });
              rmChild.once('error', finish);
              rmChild.once('close', finish);
            } catch {
              finish();
            }
          });
        };

        const timer = setTimeout(() => {
          timedOut = true;
          forceStopContainer();
        }, timeoutMs);
        timer.unref?.();

        const onAbort = (): void => {
          aborted = true;
          forceStopContainer();
        };
        request.signal?.addEventListener('abort', onAbort, { once: true });

        const cleanup = (): void => {
          clearTimeout(timer);
          request.signal?.removeEventListener('abort', onAbort);
          envFile.cleanup();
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
            void containerGone.then(() =>
              resolvePromise({
                exitCode: aborted ? null : code,
                stdout: Buffer.concat(outChunks).toString('utf8'),
                stderr: Buffer.concat(errChunks).toString('utf8'),
                stdoutTruncated,
                stderrTruncated,
                timedOut: timedOut && !aborted,
                durationMs: Math.max(0, Date.now() - startedMs),
              })
            );
          });
        });

        void trackCommand(forceStopContainer, done);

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
            forceStopContainer();
          },
          done,
        };
      },
    }
  );

  return {
    limits: () => ({ maxTimeoutMs }),
    /**
     * Stops every command this driver has running and waits until their containers are removed
     * (each removal is bounded by CONTAINER_REMOVAL_WAIT_MS, and so is the whole wait).
     */
    async close() {
      const running = [...activeCommands];
      for (const command of running) command.stop();
      let bound: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.all(running.map((command) => command.settled)),
        new Promise<void>((resolve) => {
          bound = setTimeout(resolve, CONTAINER_REMOVAL_WAIT_MS);
        }),
      ]);
      clearTimeout(bound);
    },
    openSession: sessions.openSession,
    execInSession: sessions.execInSession,
    spawnInSession: sessions.spawnInSession!,
    readSessionFiles: sessions.readSessionFiles,
    exportSessionArchive: sessions.exportSessionArchive,
    closeSession: sessions.closeSession,
    reapExpiredSessions: sessions.reapExpiredSessions,
    async exec(request: RunnerExecRequest): Promise<RunnerExecResult> {
      if (typeof request.command !== 'string' || request.command.trim().length === 0) {
        throw new Error('Docker runner exec command must be a non-empty string.');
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

      const effectiveImage = request.image?.trim() || wsSpec?.image?.trim() || defaultImage;
      assertSafeImageRef(effectiveImage, 'Docker');
      if (allowedImages && !allowedImages.has(effectiveImage)) {
        throw new Error(`Docker image "${effectiveImage}" is not on the allowedImages list.`);
      }

      const validatedMounts: RunnerMountSpec[] = [];
      const relativeMountTargets = new Set<string>();
      const seenTargets = new Set<string>();
      const registerMounts = (list: readonly RunnerMountSpec[] | undefined, requireRootCheck: boolean): void => {
        for (const m of list ?? []) {
          assertSafeMountTarget(m.target);
          const containerTarget = m.target.startsWith('/') ? m.target : `/workspace/${m.target}`;
          if (seenTargets.has(containerTarget)) {
            throw new Error(`Duplicate sandbox mount target "${m.target}".`);
          }
          seenTargets.add(containerTarget);
          const readOnly = m.readOnly !== false;
          if (m.strategy !== undefined && m.strategy !== 'copy' && m.strategy !== 'link') {
            throw new Error(`Invalid sandbox mount strategy "${String(m.strategy)}".`);
          }
          if (m.strategy === 'link' && !readOnly) {
            throw new Error('Sandbox mount strategy "link" requires readOnly: true.');
          }
          if (!readOnly && !allowWritableMounts) {
            throw new Error('Writable sandbox mounts require allowWritableMounts: true.');
          }
          const realHost = resolveAllowedHostDir(m.hostPath, allowedRealRoots, requireRootCheck);
          validatedMounts.push({ hostPath: realHost, target: m.target, readOnly });
          if (!m.target.startsWith('/')) {
            relativeMountTargets.add(m.target);
          }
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
      const workDir = mkdtempSync(join(tmpdir(), 'neusym-docker-run-'));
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

        for (const relTarget of relativeMountTargets) {
          rmSync(join(workDir, relTarget), { recursive: true, force: true });
          mkdirSync(join(workDir, relTarget), { recursive: true });
        }

        if (request.cwd !== undefined) {
          const cwdPath = join(workDir, request.cwd);
          if (!existsSync(cwdPath) || !statSync(cwdPath).isDirectory()) {
            throw new Error(`Sandbox cwd "${request.cwd}" does not exist as a directory.`);
          }
        }

        const containerName = newContainerName('run');
        const runAs = await runAsUser();
        const envFile = writeDockerEnvFile(request.env);
        let outcome: DockerSpawnResult;
        try {
          const dockerArgs = buildDockerRunArgs({
            workDir,
            network,
            containerName,
            ...(runtime !== undefined ? { runtime } : {}),
            image: effectiveImage,
            command: request.command,
            args: request.args ?? [],
            ...(envFile.path !== undefined ? { envFile: envFile.path } : {}),
            memory,
            cpus,
            pidsLimit,
            tmpfsSize,
            ...(request.cwd !== undefined ? { cwd: request.cwd } : {}),
            ...(validatedMounts.length > 0 ? { mounts: validatedMounts } : {}),
            ...(runAs !== undefined ? { user: runAs } : {}),
          });
          const stopRun = new AbortController();
          outcome = await trackCommand(
            () => stopRun.abort(),
            execFn(dockerArgs, { timeoutMs, maxOutputBytes, workDir, signal: stopRun.signal })
          );
        } finally {
          envFile.cleanup();
        }
        // A timed-out run's workspace is not trusted for patches: the container may have been
        // stopped mid-write, or not at all if its removal failed (review #35).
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

export const dockerRunnerDriver: DriverDefinition<RunnerDriver> = {
  manifest: DOCKER_RUNNER_MANIFEST,
  contract: RUNNER_CONTRACT,
  create(env, config) {
    const execFn =
      typeof env.runtime?.execFn === 'function' ? (env.runtime.execFn as DockerExecFn) : undefined;
    const relaySocketProvider =
      typeof env.runtime?.relaySocketProvider === 'function'
        ? (env.runtime.relaySocketProvider as RelaySocketProvider)
        : undefined;
    const onSessionClosed =
      typeof env.runtime?.onSessionClosed === 'function'
        ? (env.runtime.onSessionClosed as RelaySocketCleanupFn)
        : undefined;
    const externalMerger =
      typeof env.runtime?.externalMerger === 'function'
        ? (env.runtime.externalMerger as ExternalStructuredMerger)
        : undefined;
    return createDockerRunnerDriver({
      network: assertSafeDockerNetwork(typeof config.network === 'string' ? config.network : 'none'),
      ...(typeof config.runtime === 'string' ? { runtime: config.runtime } : {}),
      ...(typeof config.defaultImage === 'string' ? { defaultImage: config.defaultImage } : {}),
      ...(Array.isArray(config.allowedImages) ? { allowedImages: config.allowedImages as readonly string[] } : {}),
      ...(typeof config.memory === 'string' ? { memory: config.memory } : {}),
      ...(typeof config.cpus === 'number' ? { cpus: config.cpus } : {}),
      ...(typeof config.pidsLimit === 'number' ? { pidsLimit: config.pidsLimit } : {}),
      ...(typeof config.tmpfsSize === 'string' ? { tmpfsSize: config.tmpfsSize } : {}),
      ...(typeof config.maxTimeoutMs === 'number' ? { maxTimeoutMs: config.maxTimeoutMs } : {}),
      ...(typeof config.user === 'string' ? { user: config.user } : {}),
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
      ...(typeof config.allowWritableMounts === 'boolean'
        ? { allowWritableMounts: config.allowWritableMounts }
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
      ...(Array.isArray(config.allowedRelaySocketDirs)
        ? { allowedRelaySocketDirs: config.allowedRelaySocketDirs as readonly string[] }
        : {}),
      ...(relaySocketProvider ? { relaySocketProvider } : {}),
      ...(onSessionClosed ? { onSessionClosed } : {}),
      ...(externalMerger ? { externalMerger } : {}),
      clock: env.clock,
      ...(execFn ? { execFn } : {}),
    });
  },
};

export default dockerRunnerDriver;
