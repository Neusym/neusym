import { spawn } from 'node:child_process';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  RUNNER_CONTRACT,
  assertSafeRelativePath,
  type RunnerEngine,
  type RunnerExecRequest,
  type RunnerExecResult,
  type RunnerFilePatch,
} from '@nsym/contract-runner';
import type { EngineDefinition, EngineManifest } from '@nsym/sdk';
import engineJson from '../engine.json' with { type: 'json' };

export const DOCKER_RUNNER_MANIFEST: EngineManifest = engineJson as EngineManifest;

const DEFAULT_IMAGE = 'node:22-alpine';
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_OUTPUT_BYTES = 262_144;
const MAX_PATCH_FILE_BYTES = 1_048_576;
const MAX_PATCH_TOTAL_BYTES = 4_194_304;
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
  /** Optional test injection replacing the `docker` CLI subprocess call. */
  execFn?: DockerExecFn;
}

/**
 * Builds hardened `docker run` CLI arguments enforcing offline isolation, dropped capabilities,
 * read-only rootfs, no-new-privileges, bounded tmpfs/memory/CPU/PIDs, and explicit env only.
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
}): readonly string[] {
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
    '/tmp:rw,noexec,nosuid,size=64m',
    '--pids-limit',
    '128',
    '--memory',
    '256m',
    '--cpus',
    '1',
  ];
  if (!params.image || params.image.startsWith('-') || !/^[A-Za-z0-9._:@/-]+$/.test(params.image)) {
    throw new Error(`Invalid Docker image reference "${params.image}".`);
  }
  if (params.runtime) {
    out.push('--runtime', params.runtime);
  }
  out.push('-v', `${params.workDir}:/workspace:rw`, '-w', '/workspace');
  for (const [key, value] of Object.entries(params.env ?? {})) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      throw new Error(`Invalid runner environment variable name "${key}".`);
    }
    out.push('-e', `${key}=${value}`);
  }
  out.push(params.image, params.command, ...params.args);
  return out;
}

function walkFiles(
  root: string,
  prefix = '',
  out = new Map<string, string>(),
  budget = { usedBytes: 0 }
): Map<string, string> {
  for (const entry of readdirSync(root)) {
    const full = join(root, entry);
    const rel = prefix ? `${prefix}/${entry}` : entry;
    const st = lstatSync(full);
    if (st.isSymbolicLink()) {
      // Never follow symlinks created inside untrusted workspaces
      continue;
    }
    if (st.isDirectory()) {
      walkFiles(full, rel, out, budget);
    } else if (st.isFile()) {
      if (st.size > MAX_PATCH_FILE_BYTES || budget.usedBytes + st.size > MAX_PATCH_TOTAL_BYTES) {
        continue;
      }
      budget.usedBytes += st.size;
      out.set(rel, readFileSync(full, 'utf8'));
    }
  }
  return out;
}

function diffWorkspace(
  before: Readonly<Record<string, string>>,
  after: ReadonlyMap<string, string>
): readonly RunnerFilePatch[] {
  const patches: RunnerFilePatch[] = [];
  for (const [path, content] of after) {
    if (!Object.hasOwn(before, path)) patches.push({ path, kind: 'added', content });
    else if (before[path] !== content) patches.push({ path, kind: 'modified', content });
  }
  for (const path of Object.keys(before)) {
    if (!after.has(path)) patches.push({ path, kind: 'deleted' });
  }
  return patches.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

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

    const timer = setTimeout(() => {
      timedOut = true;
      if (containerName) {
        try {
          const killer = spawn('docker', ['rm', '-f', containerName], {
            shell: false,
            stdio: 'ignore',
          });
          killer.on('error', () => undefined);
        } catch {
          // Best-effort daemon container cleanup before killing CLI child.
        }
      }
      child.kill('SIGKILL');
    }, timeoutMs);

    child.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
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

export function createDockerRunnerEngine(options: DockerRunnerOptions = {}): RunnerEngine {
  const network = options.network ?? 'none';
  const runtime = options.runtime;
  const defaultImage = options.defaultImage ?? DEFAULT_IMAGE;
  const execFn = options.execFn ?? defaultDockerExec;

  return {
    async exec(request: RunnerExecRequest): Promise<RunnerExecResult> {
      if (typeof request.command !== 'string' || request.command.trim().length === 0) {
        throw new Error('Docker runner exec command must be a non-empty string.');
      }
      const files = request.files ?? {};
      for (const relPath of Object.keys(files)) {
        assertSafeRelativePath(relPath);
      }

      const timeoutMs = Math.max(1, Math.min(request.timeoutMs ?? DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS));
      const maxOutputBytes = Math.max(0, request.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES);
      const workDir = mkdtempSync(join(tmpdir(), 'nsym-docker-run-'));
      const startedMs = Date.now();

      try {
        for (const [relPath, content] of Object.entries(files)) {
          const full = join(workDir, relPath);
          mkdirSync(dirname(full), { recursive: true });
          writeFileSync(full, content, 'utf8');
        }

        const containerName = `nsym-run-${process.pid}-${++containerSeq}`;
        const dockerArgs = buildDockerRunArgs({
          workDir,
          network,
          containerName,
          ...(runtime !== undefined ? { runtime } : {}),
          image: request.image?.trim() || defaultImage,
          command: request.command,
          args: request.args ?? [],
          env: request.env,
        });

        const outcome = await execFn(dockerArgs, { timeoutMs, maxOutputBytes, workDir });
        const patches = request.extractPatch ? diffWorkspace(files, walkFiles(workDir)) : undefined;

        return {
          ...outcome,
          durationMs: Math.max(0, Date.now() - startedMs),
          ...(patches !== undefined ? { patches } : {}),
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
      ...(execFn ? { execFn } : {}),
    });
  },
};

export default dockerRunnerEngine;
