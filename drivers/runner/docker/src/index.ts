import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_EXCLUDE_DIRS,
  DEFAULT_PATCH_IGNORE_DIRS,
  CODE_RUNNER_IMAGE_UNAVAILABLE,
  CODE_RUNNER_UNAVAILABLE,
  RUNNER_CONTRACT,
  RUNNER_RELAY_SOCKET_TARGET,
  assertSafeImageRef,
  assertSafeMountTarget,
  assertSafeRelativePath,
  type RunnerDriver,
  type RunnerExecRequest,
  type RunnerExecResult,
  type RunnerMountSpec,
  type RunnerSnapshotStrategy,
  type RunnerWorkspaceSpec,
} from '@neusym/contract-runner';
import type { Clock, DriverDefinition, DriverManifest } from '@neusym/sdk';
import driverJson from '../driver.json' with { type: 'json' };
import {
  assertValidHostMountPath,
  captureOutput,
  commandMaxOutputBytes,
  commandTimeoutMs,
  createSessionManager,
  DEFAULT_MAX_PATCH_FILE_BYTES,
  DEFAULT_MAX_PATCH_TOTAL_BYTES,
  DEFAULT_MAX_SESSION_ARCHIVE_BYTES,
  DEFAULT_MAX_SESSION_FILES,
  DEFAULT_MAX_TIMEOUT_MS,
  DEFAULT_SESSION_TTL_MS,
  notStartedProcess,
  notStartedResult,
  planOneShotRun,
  prepareOneShotWorkDir,
  type ExternalStructuredMerger,
  type OneShotSettings,
  type RelaySocketCleanupFn,
  type RelaySocketProvider,
  type SessionVcsExecFn,
} from '@neusym/lib-runner-sessions';

export const DOCKER_RUNNER_MANIFEST: DriverManifest = driverJson as DriverManifest;

const DEFAULT_IMAGE = 'node:22-alpine';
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

/** Where a session command runs inside its container: the work tree is mounted at `/workspace`. */
function containerCwdFor(cwd: string | undefined): string {
  return cwd ? `/workspace/${cwd}` : '/workspace';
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
  out.push('-v', `${params.workDir}:/workspace:rw`, '-w', containerCwdFor(params.cwd));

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

/** `docker run`'s own exit code when the docker CLI or daemon failed, before any command ran. */
const DOCKER_RUN_FAILED_EXIT = 125;
/** The daemon is not reachable (stopped, or its socket is gone). */
const DOCKER_DAEMON_DOWN_RE =
  /Cannot connect to the Docker daemon|Is the docker daemon running|error during connect|docker daemon is not running|docker\.sock: connect:/i;
/** The image is not here and the daemon could not pull it. */
const DOCKER_IMAGE_MISSING_RE = /Unable to find image|No such image|pull access denied|manifest unknown|failed to resolve reference/i;

/**
 * Refuses a `docker run` that never ran its command: exit 125 with the daemon's own message that it
 * is down (`RUNNER_UNAVAILABLE`, retryable) or that the image is missing (`RUNNER_IMAGE_UNAVAILABLE`).
 * Returned as a result, it read as the command failing (a verify step's "tests failed"). A command
 * that itself exits 125 without such a message is left as its result.
 */
export function refuseDockerStartFailure(outcome: Pick<RunnerExecResult, 'exitCode' | 'stderr'>): void {
  if (outcome.exitCode !== DOCKER_RUN_FAILED_EXIT) return;
  const stderr = outcome.stderr.slice(0, 4096);
  const firstLine = stderr.trim().split('\n', 1)[0]?.slice(0, 300) ?? '';
  if (DOCKER_DAEMON_DOWN_RE.test(stderr)) {
    throw Object.assign(new Error(`The Docker daemon is not reachable, so the command did not run: ${firstLine}`), {
      code: CODE_RUNNER_UNAVAILABLE,
    });
  }
  if (DOCKER_IMAGE_MISSING_RE.test(stderr)) {
    throw Object.assign(new Error(`The command's image is not available to the Docker daemon, so the command did not run: ${firstLine}`), {
      code: CODE_RUNNER_IMAGE_UNAVAILABLE,
    });
  }
}

/** The ids of the session's containers started at `maxEpoch` or an older epoch; undefined when `docker ps` fails or hangs. */
const listSessionContainersUpToEpoch = (sessionId: string, maxEpoch: number): Promise<readonly string[] | undefined> =>
  new Promise((resolvePromise) => {
    let out = '';
    const ps = spawn(
      'docker',
      ['ps', '-a', '--filter', `label=neusym.session=${sessionId}`, '--format', '{{.ID}} {{.Label "neusym.epoch"}}'],
      { shell: false, stdio: ['ignore', 'pipe', 'ignore'] }
    );
    const timer = setTimeout(() => {
      ps.kill('SIGKILL');
      resolvePromise(undefined);
    }, 10_000);
    timer.unref?.();
    ps.stdout.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8');
    });
    ps.on('error', () => {
      clearTimeout(timer);
      resolvePromise(undefined);
    });
    ps.on('close', (code) => {
      clearTimeout(timer);
      resolvePromise(code === 0 ? selectSessionContainersUpToEpoch(out, maxEpoch) : undefined);
    });
  });

/** How long a stopped command's removal keeps watching for a container whose creation was under way. */
const LATE_CONTAINER_WATCH_MS = 5_000;

interface DockerCliResult {
  /** Undefined when the CLI failed to start or ran past its wait. */
  readonly code: number | undefined;
  readonly out: string;
  /** It gave no answer within its wait: the daemon hangs, or is busy. */
  readonly timedOut?: true;
}

/** Runs the docker CLI with `args` for at most `waitMs`. */
const runDockerCli = (args: readonly string[], waitMs: number): Promise<DockerCliResult> =>
  new Promise((resolvePromise) => {
    let out = '';
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn('docker', [...args], { shell: false, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      resolvePromise({ code: undefined, out });
      return;
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolvePromise({ code: undefined, out, timedOut: true });
    }, Math.max(1, waitMs));
    timer.unref?.();
    child.stdout?.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8');
    });
    child.once('error', () => {
      clearTimeout(timer);
      resolvePromise({ code: undefined, out });
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      resolvePromise({ code: code ?? undefined, out });
    });
  });

/**
 * Removes the container a stopped command ran (or was about to run) in, by name. When it is listed
 * before the removal, its creation was over, so once removed it is gone for good. When it is not,
 * the stop may have come while `docker run` was still creating it: the CLI is killed, and the daemon
 * finishes the creation after the removal. That container would stay behind, created and never
 * started, so the removal keeps looking for it for a few seconds and removes it if it appears.
 * (`docker rm -f` exits 0 for a name it does not find, so its exit code cannot tell.) A daemon that
 * does not answer is the likeliest to finish a creation late, so the few seconds count from its
 * first answer; one that is down creates nothing, and is not waited for. Bounded by
 * `CONTAINER_REMOVAL_WAIT_MS` in all.
 */
export const removeStoppedContainer = async (containerName: string, watchMs = LATE_CONTAINER_WATCH_MS): Promise<void> => {
  const deadline = Date.now() + CONTAINER_REMOVAL_WAIT_MS;
  const left = (): number => Math.max(0, deadline - Date.now());
  const look = async (): Promise<'listed' | 'absent' | 'no_answer' | 'down'> => {
    // Bounded on its own, so a hung `ps` never takes the removal's time.
    const ps = await runDockerCli(
      ['ps', '-a', '--filter', `name=^/${containerName}$`, '--format', '{{.ID}}'],
      Math.min(watchMs, left())
    );
    if (ps.timedOut) return 'no_answer';
    if (ps.code !== 0) return 'down';
    return ps.out.trim().length > 0 ? 'listed' : 'absent';
  };
  const before = await look();
  // With no answer to `ps`, the removal may hang as well: it leaves time to look again.
  await runDockerCli(['rm', '-f', containerName], before === 'no_answer' ? Math.min(2 * watchMs, left()) : left());
  if (before === 'listed' || before === 'down') return;
  let watchUntil = Math.min(deadline, Date.now() + watchMs);
  while (Date.now() < watchUntil) {
    await new Promise((r) => setTimeout(r, 250));
    const now = await look();
    if (now === 'down') return;
    if (now === 'listed') {
      await runDockerCli(['rm', '-f', containerName], left());
      return;
    }
    if (now === 'no_answer') watchUntil = Math.min(deadline, Date.now() + watchMs);
  }
};

/** `docker rm -f` of `ids`, settled when it exits or after `waitMs`. */
const forceRemoveContainers = (ids: readonly string[], waitMs: number): Promise<void> =>
  new Promise((resolvePromise) => {
    const rm = spawn('docker', ['rm', '-f', ...ids], { shell: false, stdio: 'ignore' });
    const rmTimer = setTimeout(() => {
      rm.kill('SIGKILL');
      resolvePromise();
    }, waitMs);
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

/**
 * Removes the session's containers started at `maxEpoch` or an older epoch (labels `neusym.session` and
 * `neusym.epoch`). Matching on the session label alone let a stale holder's close remove the container
 * a newer holder had started in the meantime.
 *
 * Returns once none of them is listed any more, or after `CONTAINER_REMOVAL_WAIT_MS`. A command's
 * container runs with `--rm`, so the daemon may still be removing it when its command has returned,
 * and `docker rm -f` of a container whose removal is under way returns at once. Until it is gone it
 * holds its bind mounts: a session folder renamed for closing then keeps the mountpoint a mount made
 * inside it, which Docker Desktop marks "deny delete" until it releases it, and nobody can delete
 * that folder afterwards.
 */
export const stopDockerSessionContainers = async (sessionId: string, maxEpoch: number): Promise<void> => {
  const deadline = Date.now() + CONTAINER_REMOVAL_WAIT_MS;
  for (let round = 0; ; round++) {
    const ids = await listSessionContainersUpToEpoch(sessionId, maxEpoch);
    if (ids === undefined || ids.length === 0) return;
    if (round > 0) await new Promise((r) => setTimeout(r, Math.min(250, Math.max(0, deadline - Date.now()))));
    const left = deadline - Date.now();
    if (left <= 0) return;
    await forceRemoveContainers(ids, left);
  }
};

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
    const output = captureOutput(maxOutputBytes, { onStdout });
    child.stdout.on('data', output.stdout);
    child.stderr.on('data', output.stderr);
    let timedOut = false;
    let aborted = false;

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
      if (containerName) containerGone = removeStoppedContainer(containerName);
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
      output.flush();
      cleanupListeners();
      void containerGone.then(() =>
        resolvePromise({
          exitCode: aborted ? null : code,
          ...output.result(),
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
  const allowWritableMounts = options.allowWritableMounts === true;
  const configuredWorkspaces = options.workspaces ?? {};
  const oneShot: OneShotSettings = {
    workspaces: configuredWorkspaces,
    ...(options.allowedMountRoots !== undefined ? { allowedMountRoots: options.allowedMountRoots } : {}),
    maxTimeoutMs,
    defaultExcludeDirs: options.defaultExcludeDirs ?? DEFAULT_EXCLUDE_DIRS,
    defaultPatchIgnoreDirs: options.defaultPatchIgnoreDirs ?? DEFAULT_PATCH_IGNORE_DIRS,
    extraSecretFilePatterns: options.extraSecretFilePatterns ?? [],
    maxPatchFileBytes: options.maxPatchFileBytes ?? DEFAULT_MAX_PATCH_FILE_BYTES,
    maxPatchTotalBytes: options.maxPatchTotalBytes ?? DEFAULT_MAX_PATCH_TOTAL_BYTES,
  };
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
        const timeoutMs = commandTimeoutMs(request.timeoutMs, maxTimeoutMs);
        const maxOutputBytes = commandMaxOutputBytes(request.maxOutputBytes);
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
          refuseDockerStartFailure(outcome);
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
        const timeoutMs = commandTimeoutMs(request.timeoutMs, maxTimeoutMs);
        const maxOutputBytes = commandMaxOutputBytes(request.maxOutputBytes);
        const startedMs = Date.now();
        if (request.signal?.aborted) return notStartedProcess();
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
        const output = captureOutput(maxOutputBytes, { onStdout: request.onStdout, onStderr: request.onStderr });
        child.stdout.on('data', output.stdout);
        child.stderr.on('data', output.stderr);
        let timedOut = false;
        let aborted = false;
        let killRequested = false;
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
          containerGone = removeStoppedContainer(containerName);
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
            output.flush();
            void containerGone.then(() =>
              resolvePromise({
                exitCode: aborted ? null : code,
                ...output.result(),
                timedOut: timedOut && !aborted,
                durationMs: Math.max(0, Date.now() - startedMs),
              })
            );
          });
        });

        void trackCommand(forceStopContainer, done);

        return {
          cwd: containerCwdFor(request.cwd),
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
      const plan = planOneShotRun(request, oneShot, {
        name: 'Docker runner',
        checkMount: (m, readOnly) => {
          if (m.strategy === 'link' && !readOnly) {
            throw new Error('Sandbox mount strategy "link" requires readOnly: true.');
          }
          if (!readOnly && !allowWritableMounts) {
            throw new Error('Writable sandbox mounts require allowWritableMounts: true.');
          }
        },
      });

      const effectiveImage = plan.image?.trim() || plan.workspace?.image?.trim() || defaultImage;
      assertSafeImageRef(effectiveImage, 'Docker');
      if (allowedImages && !allowedImages.has(effectiveImage)) {
        throw new Error(`Docker image "${effectiveImage}" is not on the allowedImages list.`);
      }
      if (plan.signal?.aborted) return notStartedResult();

      // Relative mount targets are empty folders in the work tree; docker binds the host folders there.
      const work = prepareOneShotWorkDir(plan, oneShot, {
        prefix: 'neusym-docker-run-',
        relativeMounts: 'mount-points',
      });
      // Stopped by the caller's signal or by close(); either way the container is removed.
      const stopRun = new AbortController();
      const onCallerAbort = (): void => stopRun.abort();
      plan.signal?.addEventListener('abort', onCallerAbort, { once: true });

      try {
        const containerName = newContainerName('run');
        const runAs = await runAsUser();
        const envFile = writeDockerEnvFile(plan.env);
        let outcome: DockerSpawnResult;
        try {
          const dockerArgs = buildDockerRunArgs({
            workDir: work.workDir,
            network,
            containerName,
            ...(runtime !== undefined ? { runtime } : {}),
            image: effectiveImage,
            command: plan.command,
            args: plan.args,
            ...(envFile.path !== undefined ? { envFile: envFile.path } : {}),
            memory,
            cpus,
            pidsLimit,
            tmpfsSize,
            ...(plan.cwd !== undefined ? { cwd: plan.cwd } : {}),
            ...(plan.mounts.length > 0 ? { mounts: plan.mounts } : {}),
            ...(runAs !== undefined ? { user: runAs } : {}),
          });
          outcome = await trackCommand(
            () => stopRun.abort(),
            execFn(dockerArgs, {
              timeoutMs: plan.timeoutMs,
              maxOutputBytes: plan.maxOutputBytes,
              workDir: work.workDir,
              signal: stopRun.signal,
            })
          );
        } finally {
          envFile.cleanup();
        }
        refuseDockerStartFailure(outcome);
        return work.finish(outcome, { stopped: stopRun.signal.aborted });
      } finally {
        plan.signal?.removeEventListener('abort', onCallerAbort);
        work.dispose();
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
