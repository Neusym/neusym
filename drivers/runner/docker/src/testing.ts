// For test suites that need a real Docker daemon, in this package and in others.
import { spawnSync } from 'node:child_process';
import type { RunnerDriver } from '@neusym/contract-runner';

/**
 * Budget for a command a Docker case expects to finish. The runner's 10s default timeout counts
 * `docker run` start-up too, and when the whole repo suite runs every test file at once that alone
 * can take longer than 10s; the command then times out and the case fails on `exitCode` null.
 */
export const LOADED_DAEMON_TIMEOUT_MS = 120_000;

/**
 * The runner with `LOADED_DAEMON_TIMEOUT_MS` as the default for `exec` and `execInSession`. A case
 * that sets its own `timeoutMs` (the timeout case, an abort case) keeps it, so nothing a case
 * asserts changes; only a command that would have finished anyway gets time to start.
 */
export function withLoadTolerantTimeouts(runner: RunnerDriver): RunnerDriver {
  const execInSession = runner.execInSession;
  return {
    ...runner,
    exec: (req) => runner.exec({ ...req, timeoutMs: req.timeoutMs ?? LOADED_DAEMON_TIMEOUT_MS }),
    ...(execInSession !== undefined
      ? {
          execInSession: (req) => execInSession({ ...req, timeoutMs: req.timeoutMs ?? LOADED_DAEMON_TIMEOUT_MS }),
        }
      : {}),
  };
}

/** `docker info` / `docker image inspect` answers within this, even on a loaded machine. */
export const DOCKER_PROBE_TIMEOUT_MS = 30_000;

/** Bounded pull timeout for optional local test runs so offline/uncached daemons fail fast instead of stalling 5+ minutes. */
export const DOCKER_OPTIONAL_PULL_TIMEOUT_MS = 45_000;
export const DOCKER_REQUIRED_PULL_TIMEOUT_MS = 300_000;

export interface DockerSuiteAvailability {
  readonly available: boolean;
  readonly skipReason?: string;
}

/**
 * Probes whether a Docker daemon is reachable and `image` is cached (or pullable within a bounded
 * timeout). Throws when `NEUSYM_REQUIRE_DOCKER=1` or `NEUSYM_FAIL_ON_SKIP=1` is set; otherwise
 * returns `{ available: false, skipReason }` so live Docker suites skip cleanly in offline or
 * uncached environments instead of stalling for 5+ minutes.
 */
export function probeDockerSuite(image: string, suiteLabel: string): DockerSuiteAvailability {
  const required = process.env.NEUSYM_REQUIRE_DOCKER === '1' || process.env.NEUSYM_FAIL_ON_SKIP === '1';
  const info = spawnSync('docker', ['info'], { stdio: 'ignore', timeout: DOCKER_PROBE_TIMEOUT_MS });
  if (info.status !== 0) {
    if (required) {
      throw new Error(
        `${suiteLabel} is required (NEUSYM_REQUIRE_DOCKER / NEUSYM_FAIL_ON_SKIP), but no Docker daemon is reachable.`
      );
    }
    return { available: false, skipReason: 'no Docker daemon' };
  }

  const inspected = spawnSync('docker', ['image', 'inspect', image], {
    stdio: 'ignore',
    timeout: DOCKER_PROBE_TIMEOUT_MS,
  });
  if (inspected.status === 0) {
    return { available: true };
  }

  const envTimeout = Number(process.env.NEUSYM_DOCKER_PULL_TIMEOUT_MS);
  const pullTimeoutMs =
    Number.isFinite(envTimeout) && envTimeout > 0
      ? envTimeout
      : required
        ? DOCKER_REQUIRED_PULL_TIMEOUT_MS
        : DOCKER_OPTIONAL_PULL_TIMEOUT_MS;
  const pulled = spawnSync('docker', ['pull', image], { encoding: 'utf8', timeout: pullTimeoutMs });
  if (pulled.status === 0) {
    return { available: true };
  }

  const detail = pulled.signal
    ? `timed out (${pulled.signal})`
    : pulled.stderr?.trim().split('\n')[0] || `exit ${String(pulled.status)}`;
  if (required) {
    throw new Error(`${suiteLabel} is required, but \`docker pull ${image}\` failed: ${detail}`);
  }
  return { available: false, skipReason: `docker image ${image} unavailable (${detail})` };
}
