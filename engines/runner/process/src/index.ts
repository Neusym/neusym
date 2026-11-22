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

export const PROCESS_RUNNER_MANIFEST: EngineManifest = engineJson as EngineManifest;

const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_OUTPUT_BYTES = 262_144;

function walkFiles(root: string, prefix = '', out = new Map<string, string>()): Map<string, string> {
  for (const entry of readdirSync(root)) {
    const full = join(root, entry);
    const rel = prefix ? `${prefix}/${entry}` : entry;
    const st = lstatSync(full);
    if (st.isSymbolicLink()) {
      // Never follow symlinks created inside untrusted workspaces
      continue;
    }
    if (st.isDirectory()) {
      walkFiles(full, rel, out);
    } else if (st.isFile()) {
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
    if (!Object.hasOwn(before, path)) {
      patches.push({ path, kind: 'added', content });
    } else if (before[path] !== content) {
      patches.push({ path, kind: 'modified', content });
    }
  }
  for (const path of Object.keys(before)) {
    if (!after.has(path)) {
      patches.push({ path, kind: 'deleted' });
    }
  }
  return patches.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

export interface ProcessRunnerOptions {
  testOnly?: boolean;
}

export function createProcessRunnerEngine(options: ProcessRunnerOptions = {}): RunnerEngine {
  if (options.testOnly === false) {
    throw new Error('runner-process is test-only and requires testOnly: true.');
  }

  return {
    async exec(request: RunnerExecRequest): Promise<RunnerExecResult> {
      if (typeof request.command !== 'string' || request.command.trim().length === 0) {
        throw new Error('Runner exec command must be a non-empty string.');
      }
      const files = request.files ?? {};
      for (const relPath of Object.keys(files)) {
        assertSafeRelativePath(relPath);
      }

      const timeoutMs = Math.max(1, Math.min(request.timeoutMs ?? DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS));
      const maxOutputBytes = Math.max(0, request.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES);
      const workDir = mkdtempSync(join(tmpdir(), 'nsym-proc-run-'));
      const startedMs = Date.now();

      try {
        for (const [relPath, content] of Object.entries(files)) {
          const full = join(workDir, relPath);
          mkdirSync(dirname(full), { recursive: true });
          writeFileSync(full, content, 'utf8');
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
          const child = spawn(request.command, [...(request.args ?? [])], {
            cwd: workDir,
            env: cleanEnv,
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

          const timer = setTimeout(() => {
            timedOut = true;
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

export const processRunnerEngine: EngineDefinition<RunnerEngine> = {
  manifest: PROCESS_RUNNER_MANIFEST,
  contract: RUNNER_CONTRACT,
  create(_env, config) {
    return createProcessRunnerEngine({ testOnly: config.testOnly as boolean });
  },
};

export default processRunnerEngine;
