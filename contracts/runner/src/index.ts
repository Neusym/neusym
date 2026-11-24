import assert from 'node:assert/strict';
import type { EngineInstance, PortContract } from '@nsym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const RUNNER_PORT = 'runner@1' as const;

export const RUNNER_CONTRACT: PortContract = {
  port: RUNNER_PORT,
  kind: 'engine',
  capabilities: contractJson.capabilities,
  members: contractJson.members,
  readMembers: contractJson.readMembers,
  tenantBinding: contractJson.tenantBinding as PortContract['tenantBinding'],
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

/** Credential files of common CLIs and tools, by exact (lowercased) file name (review #16). */
const SECRET_FILE_NAMES = new Set([
  'id_rsa',
  'id_dsa',
  'id_ecdsa',
  'id_ed25519',
  'id_ecdsa_sk',
  'id_ed25519_sk',
  '.npmrc',
  '.yarnrc.yml',
  '.pypirc',
  '.netrc',
  '_netrc',
  '.git-credentials',
  '.pgpass',
  '.my.cnf',
  '.htpasswd',
  '.dockercfg',
  'credentials.json',
  'client_secret.json',
  'service-account.json',
  'kubeconfig',
]);

/** Credential files that are only secret inside a tool's own directory (`.aws/credentials`). */
const SECRET_FILES_IN_DIR: ReadonlyArray<readonly [string, string]> = [
  ['.aws', 'credentials'],
  ['.aws', 'config'],
  ['.docker', 'config.json'],
  ['.kube', 'config'],
  ['.ssh', 'id_rsa'],
  ['gcloud', 'application_default_credentials.json'],
  ['.config/gh', 'hosts.yml'],
];

/** Returns true for common credential/key filenames that must be skipped when snapshotting host trees. */
export function isExcludedSecretFileName(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  const slash = lower.lastIndexOf('/');
  const base = slash >= 0 ? lower.slice(slash + 1) : lower;
  const dir = slash >= 0 ? lower.slice(0, slash) : '';
  if (base === '.env') return true;
  if (base.startsWith('.env.')) return !ALLOWED_ENV_TEMPLATE_NAMES.has(base);
  if (
    base.endsWith('.pem') ||
    base.endsWith('.key') ||
    base.endsWith('.p12') ||
    base.endsWith('.pfx') ||
    base.endsWith('.jks') ||
    base.endsWith('.keystore') ||
    base.endsWith('.ppk') ||
    base.endsWith('.kdbx')
  ) {
    return true;
  }
  if (SECRET_FILE_NAMES.has(base)) return true;
  // GCP service-account keys are usually named after the account: "<project>-<hash>.json" files
  // holding "private_key"; catch the conventional names.
  if (base.endsWith('.json') && (base.includes('service-account') || base.includes('serviceaccount'))) return true;
  return SECRET_FILES_IN_DIR.some(([d, f]) => base === f && (dir === d || dir.endsWith(`/${d}`)));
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
  /**
   * The Node.js program inside the runner's environment (contract review #27): the host's
   * `process.execPath` for a process runner, `node` for a container image that has it. Default
   * `process.execPath`, so a container engine can run the same suite.
   */
  nodeCommand?: string;
  /** Container image the cases run in, for container-backed drivers. */
  image?: string;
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
            command: fixture.nodeCommand ?? process.execPath,
            ...(fixture.image !== undefined ? { image: fixture.image } : {}),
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
                command: fixture.nodeCommand ?? process.execPath,
            ...(fixture.image !== undefined ? { image: fixture.image } : {}),
                args: ['-e', 'console.log(1)'],
                files: { '../escape.txt': 'bad' },
              }),
            /unsafe/i
          );

          const timed = await fixture.runner.exec({
            command: fixture.nodeCommand ?? process.execPath,
            ...(fixture.image !== undefined ? { image: fixture.image } : {}),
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
            command: fixture.nodeCommand ?? process.execPath,
            ...(fixture.image !== undefined ? { image: fixture.image } : {}),
            args: ['-e', "console.log(require('fs').readFileSync('probe.txt','utf8'))"],
            files: { 'sub/probe.txt': 'ok' },
            cwd: 'sub',
          });
          assert.equal(res.exitCode, 0);
          assert.equal(res.stdout.trim(), 'ok');

          await assert.rejects(
            () =>
              fixture.runner.exec({
                command: fixture.nodeCommand ?? process.execPath,
            ...(fixture.image !== undefined ? { image: fixture.image } : {}),
                args: ['-e', 'console.log(1)'],
                cwd: '../escape',
              }),
            /unsafe/i
          );

          await assert.rejects(
            () =>
              fixture.runner.exec({
                command: fixture.nodeCommand ?? process.execPath,
            ...(fixture.image !== undefined ? { image: fixture.image } : {}),
                args: ['-e', 'console.log(1)'],
                workspace: 'missing-ws',
              }),
            /workspace/i
          );

          await assert.rejects(
            () =>
              fixture.runner.exec({
                command: fixture.nodeCommand ?? process.execPath,
            ...(fixture.image !== undefined ? { image: fixture.image } : {}),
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
    {
      name: 'contract review #27: bounds inline output at maxOutputBytes and says it did',
      run: async () => {
        const fixture = await createFixture();
        try {
          const res = await fixture.runner.exec({
            command: fixture.nodeCommand ?? process.execPath,
            ...(fixture.image !== undefined ? { image: fixture.image } : {}),
            args: ['-e', 'process.stdout.write("x".repeat(10000)); process.stderr.write("e".repeat(10000));'],
            maxOutputBytes: 100,
          });
          assert.equal(res.exitCode, 0);
          assert.equal(res.stdoutTruncated, true);
          assert.equal(res.stderrTruncated, true);
          assert.ok(Buffer.byteLength(res.stdout) <= 100, `stdout kept ${Buffer.byteLength(res.stdout)} bytes`);
          assert.ok(Buffer.byteLength(res.stderr) <= 100, `stderr kept ${Buffer.byteLength(res.stderr)} bytes`);

          const small = await fixture.runner.exec({
            command: fixture.nodeCommand ?? process.execPath,
            ...(fixture.image !== undefined ? { image: fixture.image } : {}),
            args: ['-e', 'process.stdout.write("short")'],
            maxOutputBytes: 100,
          });
          assert.equal(small.stdout, 'short');
          assert.equal(small.stdoutTruncated, false);
        } finally {
          await fixture.cleanup?.();
        }
      },
    },
  ];
}

// Zero-secret sandbox input checks, shared by every kit that hands caller input to runner@1
// (sandbox.exec, simulation evaluators).

/**
 * Words that name a secret, as a whole word of a variable name or the end of one (`PGPASSWORD`,
 * `ACCESSTOKEN`). `TOKENS` is not among them: `MAX_TOKENS` is a model setting, not a secret.
 */
const SECRET_WORDS: readonly string[] = [
  'SECRET',
  'SECRETS',
  'TOKEN',
  'PASSWORD',
  'PASSWORDS',
  'PASSWD',
  'PWD',
  'PASSPHRASE',
  'APIKEY',
  'APIKEYS',
  'PRIVATEKEY',
  'CREDENTIAL',
  'CREDENTIALS',
  'AUTHORIZATION',
  'COOKIE',
  'COOKIES',
  'DSN',
];
/** Two consecutive words that name a secret or a connection string carrying one. */
const SECRET_WORD_PAIRS: readonly (readonly [string, string])[] = [
  ['API', 'KEY'],
  ['API', 'KEYS'],
  ['PRIVATE', 'KEY'],
  ['ACCESS', 'KEY'],
  ['SECRET', 'KEY'],
  ['SESSION', 'KEY'],
  ['SIGNING', 'KEY'],
  ['CONNECTION', 'STRING'],
  ['DATABASE', 'URL'],
  ['DB', 'URL'],
  ['REDIS', 'URL'],
  ['MONGO', 'URL'],
  ['MONGODB', 'URL'],
  ['POSTGRES', 'URL'],
  ['POSTGRESQL', 'URL'],
  ['PG', 'URL'],
  ['MYSQL', 'URL'],
  ['AMQP', 'URL'],
  ['RABBITMQ', 'URL'],
];
/** Whole names that only look like secrets: POSIX's current and previous directory. */
const NOT_SECRET_NAMES: ReadonlySet<string> = new Set(['PWD', 'OLDPWD']);

/** A variable name's words, upper case: camelCase, kebab-case and dotted names split like snake_case. */
function envNameWords(name: string): string[] {
  return name
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toUpperCase()
    .split(/[^A-Z0-9]+/)
    .filter((w) => w.length > 0);
}

/**
 * Returns `true` when an environment variable name looks like a credential, token, secret, or
 * connection string that must never be injected into an untrusted sandbox runner (zero-secret
 * sandbox boundary). The name is split into words (`accessToken`, `X-API-KEY`, `PROD_DATABASE_URL`
 * all count), a secret word may end a longer word (`PGPASSWORD`, `MYSQL_PWD`), and common
 * two-word names are caught (contract review #17). It fails closed: a false alarm costs a renamed
 * variable, a miss costs a leaked credential.
 */
export function isForbiddenSecretEnvName(name: string): boolean {
  const words = envNameWords(name);
  if (words.length === 0) return false;
  if (NOT_SECRET_NAMES.has(words.join('_'))) return false;
  if (words.some((w) => SECRET_WORDS.some((s) => w === s || (w.length > s.length && w.endsWith(s))))) return true;
  for (let i = 0; i + 1 < words.length; i++) {
    if (SECRET_WORD_PAIRS.some(([a, b]) => words[i] === a && words[i + 1] === b)) return true;
  }
  return false;
}

export interface SandboxInputHygieneOptions {
  /** The program to run; checked for leased secret values like every argument. */
  readonly command?: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly files?: Readonly<Record<string, string>>;
  /** Optional `secrets@1` redactor used to detect leased secret values before sandbox execution. */
  readonly redactText?: (text: string) => string;
  /**
   * Also rejects leased secret values in the command, `args`, and `files` (paths and contents).
   * Default `true` (contract review #17): a value passed as an argument or a staged file reaches the
   * sandbox as surely as one passed in `env`. `false` checks `env` only.
   */
  readonly checkArgsAndFiles?: boolean;
}

function secretInputForbidden(message: string): Error {
  return Object.assign(new Error(message), { code: 'SANDBOX_SECRET_INPUT_FORBIDDEN' });
}

/**
 * Enforces the zero-secret sandbox environment boundary before `runner.exec` is invoked:
 * 1. Rejects credential/token/secret environment variable names (`SANDBOX_SECRET_ENV_FORBIDDEN`).
 * 2. When `redactText` is bound, rejects any leased secret value in an environment variable's name
 *    or value, the command, an argument, a staged file's path or content
 *    (`SANDBOX_SECRET_INPUT_FORBIDDEN`). Exact-match output redaction cannot catch a value the
 *    sandbox re-encodes (`base64`, say), so the value must not get in at all.
 */
export function assertZeroSecretSandboxInputs(input: SandboxInputHygieneOptions): void {
  const { command, args = [], env, files, redactText, checkArgsAndFiles = true } = input;
  const carriesSecret = (text: string): boolean => redactText !== undefined && redactText(text) !== text;

  if (env) {
    for (const [key, value] of Object.entries(env)) {
      if (isForbiddenSecretEnvName(key)) {
        throw Object.assign(
          new Error(`Sandbox environment variable "${key}" is forbidden by the zero-secret sandbox boundary.`),
          { code: 'SANDBOX_SECRET_ENV_FORBIDDEN' }
        );
      }
      if (carriesSecret(key) || carriesSecret(value)) {
        throw secretInputForbidden(`Sandbox environment variable "${key}" contains a leased secret value.`);
      }
    }
  }

  if (!redactText || !checkArgsAndFiles) return;
  if (command !== undefined && carriesSecret(command)) {
    throw secretInputForbidden('Sandbox command contains a leased secret value.');
  }
  for (const arg of args) {
    if (carriesSecret(arg)) throw secretInputForbidden('Sandbox command arguments contain a leased secret value.');
  }
  if (files) {
    for (const [path, content] of Object.entries(files)) {
      if (carriesSecret(path)) throw secretInputForbidden('A sandbox staged file path contains a leased secret value.');
      if (carriesSecret(content)) {
        throw secretInputForbidden(`Sandbox staged file "${path}" contains a leased secret value.`);
      }
    }
  }
}
