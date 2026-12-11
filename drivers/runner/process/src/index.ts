import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_EXCLUDE_DIRS,
  DEFAULT_PATCH_IGNORE_DIRS,
  RUNNER_CONTRACT,
  type RunnerDriver,
  type RunnerExecRequest,
  type RunnerExecResult,
  type RunnerSnapshotStrategy,
  type RunnerWorkspaceSpec,
} from '@neusym/contract-runner';
import {
  captureOutput,
  commandMaxOutputBytes,
  commandTimeoutMs,
  copyRelativeMounts,
  createSessionManager,
  DEFAULT_MAX_PATCH_FILE_BYTES,
  DEFAULT_MAX_PATCH_TOTAL_BYTES,
  DEFAULT_MAX_SESSION_ARCHIVE_BYTES,
  DEFAULT_MAX_SESSION_FILES,
  DEFAULT_MAX_TIMEOUT_MS,
  DEFAULT_SESSION_TTL_MS,
  killProcessTree,
  notStartedProcess,
  notStartedResult,
  planOneShotRun,
  prepareOneShotWorkDir,
  type CommandOutcome,
  type ExternalStructuredMerger,
  type OneShotSettings,
} from '@neusym/lib-runner-sessions';
import type { Clock, DriverDefinition, DriverManifest } from '@neusym/sdk';
import driverJson from '../driver.json' with { type: 'json' };

export const PROCESS_RUNNER_MANIFEST: DriverManifest = driverJson as DriverManifest;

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

export function createProcessRunnerDriver(options: ProcessRunnerOptions = {}): RunnerDriver {
  if (options.testOnly === false) {
    throw new Error('runner-process is test-only and requires testOnly: true.');
  }
  const maxTimeoutMs = options.maxTimeoutMs ?? DEFAULT_MAX_TIMEOUT_MS;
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
  const sessionClock: Clock = options.clock ?? {
    nowMs: () => Date.now(),
    nowIso: () => new Date().toISOString(),
  };

  let ephemeralSessionRoot: string | undefined;
  /** Running session commands per session, each with the claim epoch that started it. */
  const activeChildren = new Map<string, Map<ChildProcess, number>>();
  /** How to stop each running one-shot `exec()` command: `close()` stops them like session commands. */
  const oneShotStops = new Set<() => void>();
  /** Forgets a session command that ended, and the session's entry once it has none left. */
  const untrackSessionChild = (sessionId: string, child: ChildProcess): void => {
    const running = activeChildren.get(sessionId);
    if (!running) return;
    running.delete(child);
    if (running.size === 0) activeChildren.delete(sessionId);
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
            killProcessTree(ch);
            children.delete(ch);
          }
          if (children.size === 0) activeChildren.delete(sessionId);
        },
        prepareRelativeMounts: copyRelativeMounts,
        execCommand: async (meta, workDir, request, assertStillHeld) => {
          const timeoutMs = commandTimeoutMs(request.timeoutMs, maxTimeoutMs);
          const maxOutputBytes = commandMaxOutputBytes(request.maxOutputBytes);
          const execCwd = request.cwd !== undefined ? join(workDir, request.cwd) : workDir;
          const cleanEnv: Record<string, string> = {
            PATH: process.env.PATH ?? '/usr/bin:/bin',
            ...(request.env ?? {}),
          };
          const startedMs = Date.now();
          if (request.signal?.aborted) return notStartedResult();
          assertStillHeld();
          const outcome = await new Promise<CommandOutcome>((resolvePromise, reject) => {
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

            const output = captureOutput(maxOutputBytes, { onStdout: request.onStdout });
            child.stdout.on('data', output.stdout);
            child.stderr.on('data', output.stderr);
            let timedOut = false;
            let aborted = false;

            const timer = setTimeout(() => {
              timedOut = true;
              killProcessTree(child);
            }, timeoutMs);

            const onAbort = (): void => {
              aborted = true;
              killProcessTree(child);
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
              output.flush();
              cleanup();
              resolvePromise({
                exitCode: aborted ? null : code,
                ...output.result(),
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
          const timeoutMs = commandTimeoutMs(request.timeoutMs, maxTimeoutMs);
          const maxOutputBytes = commandMaxOutputBytes(request.maxOutputBytes);
          const execCwd = request.cwd !== undefined ? join(workDir, request.cwd) : workDir;
          const cleanEnv: Record<string, string> = {
            PATH: process.env.PATH ?? '/usr/bin:/bin',
            ...(request.env ?? {}),
          };
          const startedMs = Date.now();
          if (request.signal?.aborted) return notStartedProcess();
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

          const output = captureOutput(maxOutputBytes, { onStdout: request.onStdout, onStderr: request.onStderr });
          child.stdout.on('data', output.stdout);
          child.stderr.on('data', output.stderr);
          child.stdin.on('error', () => {
            // ignore broken pipe after exit/kill
          });
          let timedOut = false;
          let aborted = false;

          const timer = setTimeout(() => {
            timedOut = true;
            killProcessTree(child);
          }, timeoutMs);
          timer.unref?.();

          const onAbort = (): void => {
            aborted = true;
            killProcessTree(child);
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
              output.flush();
              resolvePromise({
                exitCode: aborted ? null : code,
                ...output.result(),
                timedOut: timedOut && !aborted,
                durationMs: Math.max(0, Date.now() - startedMs),
              });
            });
          });

          return {
            // The real path: a process that resolves links (macOS /var -> /private/var) names the same folder.
            cwd: realpathSync(execCwd),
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
              killProcessTree(child);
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
        for (const ch of children.keys()) killProcessTree(ch);
      }
      activeChildren.clear();
      for (const stop of oneShotStops) stop();
      oneShotStops.clear();
      if (ephemeralSessionRoot) {
        rmSync(ephemeralSessionRoot, { recursive: true, force: true });
        ephemeralSessionRoot = undefined;
      }
    },
    async exec(request: RunnerExecRequest): Promise<RunnerExecResult> {
      const plan = planOneShotRun(request, oneShot, {
        name: 'Runner',
        checkMount: (m) => {
          if (m.readOnly === false) {
            throw new Error('runner-process does not support writable mounts.');
          }
          if (m.target.startsWith('/')) {
            throw new Error('runner-process supports only workspace-relative read-only mounts.');
          }
        },
      });
      if (plan.signal?.aborted) return notStartedResult();
      const work = prepareOneShotWorkDir(plan, oneShot, {
        prefix: 'neusym-proc-run-',
        relativeMounts: 'private-copies',
      });

      try {
        const execCwd = plan.cwd !== undefined ? join(work.workDir, plan.cwd) : work.workDir;

        // Clean allow-listed env only — NEVER inherit host process.env secrets
        const cleanEnv: Record<string, string> = {
          PATH: process.env.PATH ?? '/usr/bin:/bin',
          ...(plan.env ?? {}),
        };

        let stopped = false;
        const outcome = await new Promise<CommandOutcome>((resolvePromise, reject) => {
          // review #38: the command runs as the leader of its own process group, so a timeout kills
          // everything it started; killing the direct child alone left grandchildren holding the
          // output pipes open, and the result waited for them.
          const groupKill = process.platform !== 'win32';
          const child = spawn(plan.command, [...plan.args], {
            cwd: execCwd,
            env: cleanEnv,
            shell: false,
            stdio: ['ignore', 'pipe', 'pipe'],
            detached: groupKill,
          });

          const output = captureOutput(plan.maxOutputBytes);
          child.stdout.on('data', output.stdout);
          child.stderr.on('data', output.stderr);
          let timedOut = false;

          const timer = setTimeout(() => {
            timedOut = true;
            killProcessTree(child, groupKill);
          }, plan.timeoutMs);

          // Stopped by the caller's signal or by close(): the whole group is killed, and the run
          // reports a null exit code and no patches.
          const stop = (): void => {
            stopped = true;
            killProcessTree(child, groupKill);
          };
          oneShotStops.add(stop);
          plan.signal?.addEventListener('abort', stop, { once: true });

          const cleanup = (): void => {
            clearTimeout(timer);
            oneShotStops.delete(stop);
            plan.signal?.removeEventListener('abort', stop);
          };

          child.once('error', (err) => {
            cleanup();
            reject(err);
          });

          child.once('close', (code) => {
            cleanup();
            resolvePromise({
              exitCode: stopped ? null : code,
              ...output.result(),
              timedOut: timedOut && !stopped,
            });
          });
        });

        return work.finish(outcome, { stopped });
      } finally {
        work.dispose();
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
