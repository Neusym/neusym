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

/** `docker info` answers within this, even on a loaded machine; a slower answer counts as no daemon. */
export const DOCKER_PROBE_TIMEOUT_MS = 30_000;
