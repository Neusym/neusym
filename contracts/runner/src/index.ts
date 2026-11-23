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

export const DEFAULT_EXCLUDE_DIRS = ['.git', 'node_modules'] as const;
export const DEFAULT_PATCH_IGNORE_DIRS = [
  '.git',
  'node_modules',
  'dist',
  'target',
  '.venv',
  '__pycache__',
] as const;

export interface RunnerMountSpec {
  readonly hostPath: string;
  readonly target: string;
  readonly readOnly?: boolean;
}

export interface RunnerWorkspaceSpec {
  readonly baseDir: string;
  readonly image?: string;
  readonly excludeDirs?: readonly string[];
  readonly excludePatterns?: readonly string[];
  readonly mounts?: readonly RunnerMountSpec[];
}

export interface RunnerExecRequest {
  readonly command: string;
  readonly args?: readonly string[];
  /** Operator-configured named workspace directory to snapshot into the sandbox. */
  readonly workspace?: string;
  /** Host directory to snapshot when permitted by `allowedMountRoots` (mutually exclusive with `workspace`). */
  readonly baseDir?: string;
  /** Workspace-relative working directory inside the sandbox (`..` and absolute paths forbidden). */
  readonly cwd?: string;
  /** Additional host mounts (validated against `allowedMountRoots`; read-only unless explicitly allowed). */
  readonly mounts?: readonly RunnerMountSpec[];
  /** Directory names excluded while snapshotting `baseDir` (merged with `DEFAULT_EXCLUDE_DIRS`). */
  readonly excludeDirs?: readonly string[];
  /** Directory names ignored while computing extracted `patches` (merged with `DEFAULT_PATCH_IGNORE_DIRS`). */
  readonly patchIgnoreDirs?: readonly string[];
  /** Relative workspace files materialized before execution (no `..` or absolute paths). */
  readonly files?: Readonly<Record<string, string>>;
  /** Explicit allow-listed env vars; host environment is never inherited implicitly. */
  readonly env?: Readonly<Record<string, string>>;
  /** Hard execution timeout in milliseconds (default 10_000, clamped to engine `maxTimeoutMs`). */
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
  readonly patchesTruncated?: boolean;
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

const SAFE_WORKSPACE_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const SAFE_IMAGE_REF_RE = /^[A-Za-z0-9._:@/-]+$/;
const SAFE_ABS_MOUNT_PREFIX_RE = /^\/(?:cache|opt|mnt)\//;

/** Validates a named sandbox workspace identifier (`[a-z0-9][a-z0-9._-]{0,63}`). */
export function assertSafeWorkspaceName(name: string): void {
  if (typeof name !== 'string' || !SAFE_WORKSPACE_NAME_RE.test(name)) {
    throw new Error(`Unsafe sandbox workspace name "${String(name)}".`);
  }
}

/** Validates a container image reference against option injection and illegal characters. */
export function assertSafeImageRef(image: string, kind = 'container'): void {
  if (typeof image !== 'string' || image.length === 0 || image.startsWith('-') || !SAFE_IMAGE_REF_RE.test(image)) {
    throw new Error(`Invalid ${kind} image reference "${String(image)}".`);
  }
}

/**
 * Validates a mount target inside the sandbox: either a safe relative path under `/workspace` or
 * an absolute subdirectory under `/cache/`, `/opt/`, or `/mnt/` (never `/`, `/etc`, `/workspace`,
 * `/tmp`, `/proc`, `/sys`, or `/dev`).
 */
export function assertSafeMountTarget(target: string): void {
  if (
    typeof target !== 'string' ||
    target.length === 0 ||
    target.includes('\0') ||
    target.includes(':') ||
    target.includes('\\') ||
    target.includes('..') ||
    target.includes('//') ||
    /\s/.test(target)
  ) {
    throw new Error(`Unsafe sandbox mount target "${String(target)}".`);
  }
  if (!target.startsWith('/')) {
    assertSafeRelativePath(target);
    return;
  }
  if (!SAFE_ABS_MOUNT_PREFIX_RE.test(target) || target.endsWith('/')) {
    throw new Error(`Unsafe sandbox mount target "${target}".`);
  }
  const parts = target.slice(1).split('/');
  for (const part of parts) {
    if (part.length === 0 || part === '.' || part === '..' || !/^[A-Za-z0-9._-]+$/.test(part)) {
      throw new Error(`Unsafe sandbox mount target "${target}".`);
    }
  }
}

const ALLOWED_ENV_TEMPLATE_NAMES = new Set(['.env.example', '.env.sample', '.env.template']);

/** Returns true for common credential/key filenames that must be skipped when snapshotting host trees. */
export function isExcludedSecretFileName(relPath: string): boolean {
  const slash = relPath.lastIndexOf('/');
  const base = (slash >= 0 ? relPath.slice(slash + 1) : relPath).toLowerCase();
  if (base === '.env') return true;
  if (base.startsWith('.env.')) return !ALLOWED_ENV_TEMPLATE_NAMES.has(base);
  if (
    base.endsWith('.pem') ||
    base.endsWith('.key') ||
    base.endsWith('.p12') ||
    base.endsWith('.pfx')
  ) {
    return true;
  }
  return base === 'id_rsa' || base === 'id_ed25519';
}

function matchSegmentWildcard(text: string, pattern: string): boolean {
  let ti = 0;
  let pi = 0;
  let starIdx = -1;
  let matchIdx = 0;

  while (ti < text.length) {
    const p = pattern[pi];
    if (p === '*') {
      starIdx = pi++;
      matchIdx = ti;
    } else if (p === text[ti]) {
      pi++;
      ti++;
    } else if (starIdx !== -1 && text[matchIdx] !== '/') {
      pi = starIdx + 1;
      ti = ++matchIdx;
    } else {
      return false;
    }
  }
  while (pi < pattern.length && pattern[pi] === '*') pi++;
  return pi === pattern.length;
}

/**
 * Simple ReDoS-free wildcard matcher for `excludePatterns` (`*` matches within a path segment;
 * patterns without `/` match the file's basename at any depth).
 */
export function matchesSimplePattern(relPath: string, pattern: string): boolean {
  if (typeof pattern !== 'string' || pattern.length === 0) return false;
  if (!pattern.includes('/')) {
    const slash = relPath.lastIndexOf('/');
    const base = slash >= 0 ? relPath.slice(slash + 1) : relPath;
    return matchSegmentWildcard(base, pattern);
  }
  return matchSegmentWildcard(relPath, pattern);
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
    {
      name: 'executes inside staged cwd, rejects unsafe cwd, unknown workspace, and unrooted baseDir',
      run: async () => {
        const fixture = await createFixture();
        try {
          const res = await fixture.runner.exec({
            command: process.execPath,
            args: ['-e', "console.log(require('fs').readFileSync('probe.txt','utf8'))"],
            files: { 'sub/probe.txt': 'ok' },
            cwd: 'sub',
          });
          assert.equal(res.exitCode, 0);
          assert.equal(res.stdout.trim(), 'ok');

          await assert.rejects(
            () =>
              fixture.runner.exec({
                command: process.execPath,
                args: ['-e', 'console.log(1)'],
                cwd: '../escape',
              }),
            /unsafe/i
          );

          await assert.rejects(
            () =>
              fixture.runner.exec({
                command: process.execPath,
                args: ['-e', 'console.log(1)'],
                workspace: 'missing-ws',
              }),
            /workspace/i
          );

          await assert.rejects(
            () =>
              fixture.runner.exec({
                command: process.execPath,
                args: ['-e', 'console.log(1)'],
                baseDir: '/tmp',
              }),
            /allowedMountRoots|mount root/i
          );
        } finally {
          await fixture.cleanup?.();
        }
      },
    },
  ];
}
