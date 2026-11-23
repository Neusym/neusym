import { spawn } from 'node:child_process';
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
  DEFAULT_EXCLUDE_DIRS,
  DEFAULT_PATCH_IGNORE_DIRS,
  RUNNER_CONTRACT,
  assertSafeImageRef,
  assertSafeMountTarget,
  assertSafeRelativePath,
  assertSafeWorkspaceName,
  isExcludedSecretFileName,
  matchesSimplePattern,
  type RunnerEngine,
  type RunnerExecRequest,
  type RunnerExecResult,
  type RunnerFilePatch,
  type RunnerMountSpec,
  type RunnerWorkspaceSpec,
} from '@nsym/contract-runner';
import type { EngineDefinition, EngineManifest } from '@nsym/sdk';
import engineJson from '../engine.json' with { type: 'json' };

export const DOCKER_RUNNER_MANIFEST: EngineManifest = engineJson as EngineManifest;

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
/** How long a timed-out run waits for `docker rm -f` before it returns anyway. */
const CONTAINER_REMOVAL_WAIT_MS = 30_000;
const SIZE_SPEC_RE = /^[1-9][0-9]*[bBkKmMgG]?$/;
let containerSeq = 0;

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
  options: { timeoutMs: number; maxOutputBytes: number; workDir: string }
) => Promise<DockerSpawnResult>;

export interface DockerRunnerOptions {
  network?: 'none' | 'bridge';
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
  allowWritableMounts?: boolean;
  workspaces?: Readonly<Record<string, RunnerWorkspaceSpec>>;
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
export function buildDockerRunArgs(params: {
  workDir: string;
  network: 'none' | 'bridge';
  runtime?: string;
  containerName?: string;
  image: string;
  command: string;
  args: readonly string[];
  env?: Readonly<Record<string, string>>;
  memory?: string;
  cpus?: number;
  pidsLimit?: number;
  tmpfsSize?: string;
  cwd?: string;
  mounts?: readonly RunnerMountSpec[];
  /** `--user` value ("<uid>[:<gid>]"); omitted, the image's user runs the command. */
  user?: string;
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
    '--init',
    ...(params.containerName ? ['--name', params.containerName] : []),
    '--network',
    params.network,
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
  const containerCwd = params.cwd ? `/workspace/${params.cwd}` : '/workspace';
  out.push('-v', `${params.workDir}:/workspace:rw`, '-w', containerCwd);

  for (const mount of params.mounts ?? []) {
    assertValidHostMountPath(mount.hostPath);
    assertSafeMountTarget(mount.target);
    const containerTarget = mount.target.startsWith('/') ? mount.target : `/workspace/${mount.target}`;
    const mode = mount.readOnly === false ? 'rw' : 'ro';
    out.push('-v', `${mount.hostPath}:${containerTarget}:${mode}`);
  }

  for (const [key, value] of Object.entries(params.env ?? {})) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      throw new Error(`Invalid runner environment variable name "${key}".`);
    }
    out.push('-e', `${key}=${value}`);
  }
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

const defaultDockerExec: DockerExecFn = (dockerArgs, { timeoutMs, maxOutputBytes }) =>
  new Promise((resolvePromise, reject) => {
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

    const nameIdx = dockerArgs.indexOf('--name');
    const containerName = nameIdx >= 0 ? dockerArgs[nameIdx + 1] : undefined;

    // Killing the CLI child does not stop the container: until `docker rm -f` has finished, the
    // container can still write into the bind-mounted workspace. The result (and with it workspace
    // cleanup) waits for the removal, bounded so a hung daemon cannot hold the run forever (review #35).
    let containerGone: Promise<void> = Promise.resolve();
    const timer = setTimeout(() => {
      timedOut = true;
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
    }, timeoutMs);

    child.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      void containerGone.then(() =>
        resolvePromise({
          exitCode: code,
          stdout: Buffer.concat(outChunks).toString('utf8'),
          stderr: Buffer.concat(errChunks).toString('utf8'),
          stdoutTruncated,
          stderrTruncated,
          timedOut,
        })
      );
    });
  });

export function createDockerRunnerEngine(options: DockerRunnerOptions = {}): RunnerEngine {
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
  const configuredWorkspaces = options.workspaces ?? {};
  const execFn = options.execFn ?? defaultDockerExec;
  const userOption = options.user ?? 'auto';
  const hostUser =
    typeof process.getuid === 'function' && typeof process.getgid === 'function'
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
    return (await rootless) ? undefined : hostUser;
  };

  return {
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
            code: 'UNKNOWN_RUNNER_WORKSPACE',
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
      const workDir = mkdtempSync(join(tmpdir(), 'nsym-docker-run-'));
      const startedMs = Date.now();

      try {
        const baselineHashes = new Map<string, string>();
        const excludeDirs = new Set<string>([
          ...DEFAULT_EXCLUDE_DIRS,
          ...(wsSpec?.excludeDirs ?? []),
          ...(request.excludeDirs ?? []),
        ]);
        const excludePatterns = wsSpec?.excludePatterns ?? [];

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

        const containerName = `nsym-run-${process.pid}-${++containerSeq}`;
        const runAs = await runAsUser();
        const dockerArgs = buildDockerRunArgs({
          workDir,
          network,
          containerName,
          ...(runtime !== undefined ? { runtime } : {}),
          image: effectiveImage,
          command: request.command,
          args: request.args ?? [],
          env: request.env,
          memory,
          cpus,
          pidsLimit,
          tmpfsSize,
          ...(request.cwd !== undefined ? { cwd: request.cwd } : {}),
          ...(validatedMounts.length > 0 ? { mounts: validatedMounts } : {}),
          ...(runAs !== undefined ? { user: runAs } : {}),
        });

        const outcome = await execFn(dockerArgs, { timeoutMs, maxOutputBytes, workDir });
        // A timed-out run's workspace is not trusted for patches: the container may have been
        // stopped mid-write, or not at all if its removal failed (review #35).
        const patchResult =
          request.extractPatch && !outcome.timedOut
          ? collectPatchDiff({
              workDir,
              baselineHashes,
              ignoreDirs: new Set([
                ...DEFAULT_PATCH_IGNORE_DIRS,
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

export const dockerRunnerEngine: EngineDefinition<RunnerEngine> = {
  manifest: DOCKER_RUNNER_MANIFEST,
  contract: RUNNER_CONTRACT,
  create(env, config) {
    const execFn =
      typeof env.runtime?.execFn === 'function' ? (env.runtime.execFn as DockerExecFn) : undefined;
    return createDockerRunnerEngine({
      network: config.network as 'none' | 'bridge',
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
      ...(typeof config.allowWritableMounts === 'boolean'
        ? { allowWritableMounts: config.allowWritableMounts }
        : {}),
      ...(config.workspaces && typeof config.workspaces === 'object' && !Array.isArray(config.workspaces)
        ? { workspaces: config.workspaces as Readonly<Record<string, RunnerWorkspaceSpec>> }
        : {}),
      ...(execFn ? { execFn } : {}),
    });
  },
};

export default dockerRunnerEngine;
