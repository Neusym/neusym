import assert from 'node:assert/strict';
import type { EngineInstance, PortContract } from '@nsym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const RUNNER_PORT = 'runner@1' as const;

export const RUNNER_CONTRACT: PortContract = {
  port: RUNNER_PORT,
  kind: 'engine',
  capabilities: contractJson.capabilities,
  members: contractJson.members,
  description: contractJson.description,
};

export interface RunnerExecRequest {
  readonly command: string;
  readonly args?: readonly string[];
  /** Relative workspace files materialized before execution (no `..` or absolute paths). */
  readonly files?: Readonly<Record<string, string>>;
  /** Explicit allow-listed env vars; host environment is never inherited implicitly. */
  readonly env?: Readonly<Record<string, string>>;
  /** Hard execution timeout in milliseconds (default 10_000, max 120_000). */
  readonly timeoutMs?: number;
  /** Maximum stdout/stderr bytes captured per stream (default 262_144). */
  readonly maxOutputBytes?: number;
  /** Container image for container-backed drivers (e.g. `node:22-alpine`). */
  readonly image?: string;
  /** When true, diff workspace files after execution and return `patches`. */
  readonly extractPatch?: boolean;
}

export interface RunnerFilePatch {
  readonly path: string;
  readonly kind: 'added' | 'modified' | 'deleted';
  readonly content?: string;
}

export interface RunnerExecResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly stdoutTruncated: boolean;
  readonly stderrTruncated: boolean;
  readonly timedOut: boolean;
  readonly durationMs: number;
  readonly patches?: readonly RunnerFilePatch[];
}

export interface RunnerEngine extends EngineInstance {
  exec(request: RunnerExecRequest): Promise<RunnerExecResult>;
}

/** Validates that a workspace-relative file path cannot escape the sandbox directory. */
export function assertSafeRelativePath(relPath: string): void {
  if (
    typeof relPath !== 'string' ||
    relPath.length === 0 ||
    relPath.includes('\0') ||
    relPath.includes('\\') ||
    relPath.startsWith('/')
  ) {
    throw new Error(`Unsafe sandbox relative path "${String(relPath)}".`);
  }
  const parts = relPath.split('/');
  for (const part of parts) {
    if (part.length === 0 || part === '.' || part === '..') {
      throw new Error(`Unsafe sandbox relative path "${relPath}".`);
    }
  }
}

export interface RunnerContractFixture {
  runner: RunnerEngine;
  cleanup?: () => Promise<void> | void;
}

export interface RunnerContractCase {
  name: string;
  run(): Promise<void>;
}

export function buildRunnerContractCases(
  createFixture: () => Promise<RunnerContractFixture> | RunnerContractFixture
): readonly RunnerContractCase[] {
  return [
    {
      name: 'executes command in isolated workspace, scrubs host env, and extracts file patches',
      run: async () => {
        const fixture = await createFixture();
        const prevHostSecret = process.env.NSYM_TEST_HOST_SECRET;
        process.env.NSYM_TEST_HOST_SECRET = 'must-never-leak-into-sandbox';
        try {
          const res = await fixture.runner.exec({
            command: process.execPath,
            args: [
              '-e',
              `const fs=require('fs');const s=fs.readFileSync('in.txt','utf8');fs.writeFileSync('out.txt',s.toUpperCase());console.log(JSON.stringify({host:process.env.NSYM_TEST_HOST_SECRET||null,allowed:process.env.ALLOWED_VAR||null}));`,
            ],
            files: { 'in.txt': 'hello' },
            env: { ALLOWED_VAR: 'yes' },
            extractPatch: true,
          });
          assert.equal(res.exitCode, 0);
          assert.equal(res.timedOut, false);
          const parsed = JSON.parse(res.stdout.trim()) as { host: string | null; allowed: string | null };
          assert.equal(parsed.host, null, 'host process.env must never leak into runner');
          assert.equal(parsed.allowed, 'yes');
          assert.ok(res.patches?.some((p) => p.path === 'out.txt' && p.kind === 'added' && p.content === 'HELLO'));
        } finally {
          if (prevHostSecret === undefined) delete process.env.NSYM_TEST_HOST_SECRET;
          else process.env.NSYM_TEST_HOST_SECRET = prevHostSecret;
          await fixture.cleanup?.();
        }
      },
    },
    {
      name: 'rejects path traversal in workspace files and enforces execution timeout',
      run: async () => {
        const fixture = await createFixture();
        try {
          await assert.rejects(
            () =>
              fixture.runner.exec({
                command: process.execPath,
                args: ['-e', 'console.log(1)'],
                files: { '../escape.txt': 'bad' },
              }),
            /unsafe/i
          );

          const timed = await fixture.runner.exec({
            command: process.execPath,
            args: ['-e', 'setTimeout(() => {}, 10000)'],
            timeoutMs: 120,
          });
          assert.equal(timed.timedOut, true);
        } finally {
          await fixture.cleanup?.();
        }
      },
    },
  ];
}
