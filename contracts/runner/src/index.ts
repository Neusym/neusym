import assert from 'node:assert/strict';
import { sha256Hex, type DriverInstance, type PortContract } from '@neusym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const RUNNER_PORT = 'runner@1' as const;

export const RUNNER_CONTRACT: PortContract = {
  port: RUNNER_PORT,
  kind: 'driver',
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

export type RunnerMountStrategy = 'copy' | 'link';
export type RunnerVcsMode = 'none' | 'jj';
export type RunnerSnapshotStrategy = 'copy' | 'cow' | 'auto';

export interface RunnerMountSpec {
  readonly hostPath: string;
  readonly target: string;
  readonly readOnly?: boolean;
  /** How a process runner materializes a read-only mount ('copy' default, or zero-copy 'link'). */
  readonly strategy?: RunnerMountStrategy;
}

export interface RunnerWorkspaceSpec {
  readonly baseDir: string;
  readonly image?: string;
  readonly excludeDirs?: readonly string[];
  /** When true, `excludeDirs` replaces the driver/built-in default exclude list instead of merging with it. */
  readonly replaceDefaultExcludes?: boolean;
  readonly excludePatterns?: readonly string[];
  /** Directory names ignored while computing patches/archives for this workspace. */
  readonly patchIgnoreDirs?: readonly string[];
  /** When true, `patchIgnoreDirs` replaces the driver/built-in default patch-ignore list instead of merging with it. */
  readonly replaceDefaultPatchIgnores?: boolean;
  readonly mounts?: readonly RunnerMountSpec[];
  /** Optional version-control layer initialized inside session workDirs (`'none'` default or `'jj'`). */
  readonly vcsMode?: RunnerVcsMode;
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
  /** Directory names excluded while snapshotting `baseDir` (merged with defaults unless `replaceDefaultExcludes` is true). */
  readonly excludeDirs?: readonly string[];
  /** When true, omit built-in/driver default excludeDirs and use only workspace/request `excludeDirs`. */
  readonly replaceDefaultExcludes?: boolean;
  /** Directory names ignored while computing extracted `patches` (merged with defaults unless `replaceDefaultPatchIgnores` is true). */
  readonly patchIgnoreDirs?: readonly string[];
  /** When true, omit built-in/driver default patchIgnoreDirs and use only workspace/request `patchIgnoreDirs`. */
  readonly replaceDefaultPatchIgnores?: boolean;
  /** Relative workspace files materialized before execution (no `..` or absolute paths). */
  readonly files?: Readonly<Record<string, string>>;
  /** Explicit allow-listed env vars; host environment is never inherited implicitly. */
  readonly env?: Readonly<Record<string, string>>;
  /** Hard execution timeout in milliseconds (default 10_000, clamped to driver `maxTimeoutMs`). */
  readonly timeoutMs?: number;
  /** Maximum stdout/stderr bytes captured per stream (default 262_144). */
  readonly maxOutputBytes?: number;
  /** Container image for container-backed drivers. */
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

export const RUNNER_RELAY_SOCKET_TARGET = '/run/neusym-relay/proxy.sock' as const;
export const RUNNER_SESSION_ARCHIVE_FORMAT = 'neusym-tree-delta-v1' as const;

export const CODE_FENCE_STALE = 'FENCE_STALE' as const;
export const CODE_SESSION_NOT_FOUND = 'SESSION_NOT_FOUND' as const;
export const CODE_SESSION_EXPIRED = 'SESSION_EXPIRED' as const;
export const CODE_SESSION_BUSY = 'SESSION_BUSY' as const;
export const CODE_SESSION_BASE_CHANGED = 'SESSION_BASE_CHANGED' as const;
export const CODE_SESSION_ARCHIVE_CONFLICT = 'SESSION_ARCHIVE_CONFLICT' as const;
export const CODE_SESSION_ARCHIVE_TOO_LARGE = 'SESSION_ARCHIVE_TOO_LARGE' as const;
export const CODE_SESSION_UNREPRESENTABLE_ENTRY = 'SESSION_UNREPRESENTABLE_ENTRY' as const;
export const CODE_SESSION_UNSAFE_SYMLINK = 'SESSION_UNSAFE_SYMLINK' as const;
/** Relay sockets are off, or the path is not a socket inside `allowedRelaySocketDirs`: a policy refusal. */
export const CODE_RELAY_SOCKET_NOT_ALLOWED = 'RELAY_SOCKET_NOT_ALLOWED' as const;
/** Nothing is at `relaySocketPath` (yet): the relay may still be starting, so a later attempt can succeed. */
export const CODE_RELAY_SOCKET_UNAVAILABLE = 'RELAY_SOCKET_UNAVAILABLE' as const;
/** `workspace` names no workspace the driver is configured with. */
export const CODE_UNKNOWN_RUNNER_WORKSPACE = 'UNKNOWN_RUNNER_WORKSPACE' as const;
/**
 * An openSession source the driver will never accept as given: both `workspace` and `baseDir`, a
 * base or mount folder that is missing, not a folder, or outside `allowedMountRoots` (or none are
 * configured), a bad or duplicate mount target, or a writable mount the driver does not allow.
 */
export const CODE_SESSION_SOURCE_INVALID = 'SESSION_SOURCE_INVALID' as const;
/** The image reference is malformed or not on the driver's `allowedImages`. */
export const CODE_RUNNER_IMAGE_NOT_ALLOWED = 'RUNNER_IMAGE_NOT_ALLOWED' as const;
/** Requested session VCS mode (e.g. `jj`) is unavailable in this runner environment. */
export const CODE_RUNNER_VCS_UNAVAILABLE = 'RUNNER_VCS_UNAVAILABLE' as const;

export interface RunnerOpenSessionRequest {
  /** Filled by the kernel from the caller's context. A session belongs to one tenant. */
  readonly tenantId?: string;
  /** Names the session within the tenant (a run id). Opening the same key again finds the same session. */
  readonly sessionKey: string;
  /** The caller's run claim epoch: a positive integer. */
  readonly claimEpoch: number;
  /** One of the two: an operator-configured workspace name, or a host folder under `allowedMountRoots`. */
  readonly workspace?: string;
  readonly baseDir?: string;
  readonly excludeDirs?: readonly string[];
  /** When true, omit built-in/driver default excludeDirs and use only workspace/request `excludeDirs`. */
  readonly replaceDefaultExcludes?: boolean;
  readonly excludePatterns?: readonly string[];
  /** Folder names left out of the exported archive (defaults to driver/workspace ignore list when omitted). */
  readonly exportIgnoreDirs?: readonly string[];
  /** What a higher epoch does to an existing session: start again from the base (default), or keep its files. */
  readonly onTakeover?: 'reset' | 'adopt';
  /** With a fresh snapshot: refuse (`SESSION_BASE_CHANGED`) unless the base has this digest. */
  readonly expectedBaseDigestSha256?: string;
  /**
   * Optional delta archive validated via `validateSessionArchive`, checked against the freshly
   * snapshotted tree's `baseDigestSha256` (`CODE_SESSION_BASE_CHANGED` on mismatch), and applied to
   * the session working tree before any command runs. Mutually exclusive with `applyArchives`.
   */
  readonly applyArchive?: RunnerSessionArchive;
  /**
   * Optional ordered list of delta archives applied to the freshly snapshotted working tree before
   * any command runs (mutually exclusive with `applyArchive`). Supports sequential chains (each
   * archive's `baseDigestSha256` matches the current tree digest) and parallel fan-in (multiple
   * archives rooted at the same initial snapshot; overlapping paths refuse with
   * `CODE_SESSION_ARCHIVE_CONFLICT` unless `archiveConflictStrategy: 'text-merge-3way'` cleanly
   * merges non-overlapping UTF-8 text edits).
   */
  readonly applyArchives?: readonly RunnerSessionArchive[];
  /** Conflict handling when multiple parallel archives modify the same file path (default `'fail'`). */
  readonly archiveConflictStrategy?: ArchiveConflictStrategy;
  /** Optional session VCS mode (`'none'` default or `'jj'`). */
  readonly vcsMode?: RunnerVcsMode;
  readonly image?: string;
  readonly mounts?: readonly RunnerMountSpec[];
  /** A host Unix socket, mounted read-only in the guest at `RUNNER_RELAY_SOCKET_TARGET`. */
  readonly relaySocketPath?: string;
  readonly ttlMs?: number;
  /** Optional run/task identity metadata supplied by an executor for host-side per-session relay binding. */
  readonly runId?: string;
  readonly taskId?: string;
  readonly budgetScopeId?: string;
  readonly traceId?: string;
}

export interface RunnerSessionHandle {
  readonly sessionId: string;
  readonly sessionKey: string;
  readonly claimEpoch: number;
  readonly baseDigestSha256: string;
  /** Resulting tree digest after `applyArchive` / `applyArchives` were applied at open time. */
  readonly appliedResultDigestSha256?: string;
  readonly expiresAtMs: number;
}

export interface RunnerSessionExecRequest {
  readonly tenantId?: string;
  readonly sessionId: string;
  readonly claimEpoch: number;
  readonly command: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
  /** Stops the command; the result reports `timedOut: false` and a null exit code. Never persisted. */
  readonly signal?: AbortSignal;
  /** Called with output as it arrives, for callers that parse a stream. */
  readonly onStdout?: (chunk: string) => void;
}

/**
 * One entry in a runner session tree snapshot.
 * Not represented (and therefore not part of lossless archive round-trips): empty folders,
 * folder modes, owners, timestamps, and hard-link identity.
 */
export interface RunnerTreeEntry {
  readonly path: string;
  readonly kind: 'file' | 'symlink';
  /** Permission bits of a file (`mode & 0o777`). */
  readonly mode?: number;
  /** Lower-case hex SHA-256 of a file's bytes, or of a symlink's target string as UTF-8. */
  readonly sha256: string;
  readonly symlinkTarget?: string;
}

export interface RunnerArchiveEntry {
  readonly path: string;
  readonly kind: 'file' | 'symlink' | 'deleted';
  readonly mode?: number;
  readonly sha256?: string;
  readonly symlinkTarget?: string;
  /** A file's bytes, present when they differ from the base. Absent for a mode-only change. */
  readonly contentBase64?: string;
}

export interface RunnerSessionArchive {
  readonly format: typeof RUNNER_SESSION_ARCHIVE_FORMAT;
  readonly sessionId: string;
  readonly claimEpoch: number;
  readonly baseDigestSha256: string;
  readonly resultDigestSha256: string;
  readonly entries: readonly RunnerArchiveEntry[];
}

export interface RunnerSessionSpawnRequest {
  readonly tenantId?: string;
  readonly sessionId: string;
  readonly claimEpoch: number;
  readonly command: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
  readonly signal?: AbortSignal;
  readonly onStdout?: (chunk: string) => void;
  readonly onStderr?: (chunk: string) => void;
}

export interface RunnerSessionProcess {
  writeStdin(chunk: string): boolean;
  endStdin(): void;
  kill(): void;
  readonly done: Promise<RunnerExecResult>;
}

export interface RunnerReadSessionFilesRequest {
  readonly tenantId?: string;
  readonly sessionId: string;
  readonly claimEpoch: number;
  readonly paths: readonly string[];
  readonly maxBytesPerFile?: number;
}

export interface RunnerDriver extends DriverInstance {
  exec(request: RunnerExecRequest): Promise<RunnerExecResult>;
  openSession?(request: RunnerOpenSessionRequest): Promise<RunnerSessionHandle>;
  execInSession?(request: RunnerSessionExecRequest): Promise<RunnerExecResult>;
  spawnInSession?(request: RunnerSessionSpawnRequest): Promise<RunnerSessionProcess>;
  readSessionFiles?(request: RunnerReadSessionFilesRequest): Promise<Readonly<Record<string, string>>>;
  exportSessionArchive?(request: {
    tenantId?: string;
    sessionId: string;
    claimEpoch: number;
  }): Promise<RunnerSessionArchive>;
  closeSession?(request: { tenantId?: string; sessionId: string; claimEpoch: number }): Promise<void>;
  reapExpiredSessions?(): Promise<{ readonly removed: number }>;
  /**
   * The runner's own bounds, so a caller can plan within them instead of finding out from a killed
   * command: a requested `timeoutMs` above `maxTimeoutMs` is cut to it.
   */
  limits?(): RunnerLimits;
}

export interface RunnerLimits {
  /** The longest one command may run, whatever timeout it asks for. */
  readonly maxTimeoutMs: number;
}

const HEX_SHA256_RE = /^[0-9a-f]{64}$/;
const STRICT_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/**
 * Computes the deterministic SHA-256 digest of a session tree:
 * entries sorted by `path` (JS default string order), each formatted as
 * `path\0kind\0modeOctalOrEmpty\0sha256`, joined by `\n`.
 */
export function computeTreeDigest(entries: readonly RunnerTreeEntry[]): string {
  const sorted = [...entries].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const lines = sorted.map((e) => {
    const modeOctal = e.kind === 'file' && e.mode !== undefined ? (e.mode & 0o777).toString(8) : '';
    return `${e.path}\0${e.kind}\0${modeOctal}\0${e.sha256}`;
  });
  return sha256Hex(lines.join('\n'));
}

/** Validates the structural integrity of a `RunnerSessionArchive` without touching the file system. */
export function validateSessionArchive(archive: RunnerSessionArchive): void {
  if (!archive || typeof archive !== 'object') {
    throw new Error('Invalid runner session archive: expected object.');
  }
  if (archive.format !== RUNNER_SESSION_ARCHIVE_FORMAT) {
    throw new Error(`Unsupported runner session archive format "${String(archive.format)}".`);
  }
  if (typeof archive.sessionId !== 'string' || archive.sessionId.length === 0) {
    throw new Error('Invalid runner session archive: missing sessionId.');
  }
  if (!Number.isInteger(archive.claimEpoch) || archive.claimEpoch < 1) {
    throw new Error(`Invalid runner session archive: claimEpoch must be a positive integer.`);
  }
  if (typeof archive.baseDigestSha256 !== 'string' || !HEX_SHA256_RE.test(archive.baseDigestSha256)) {
    throw new Error('Invalid runner session archive: malformed baseDigestSha256.');
  }
  if (typeof archive.resultDigestSha256 !== 'string' || !HEX_SHA256_RE.test(archive.resultDigestSha256)) {
    throw new Error('Invalid runner session archive: malformed resultDigestSha256.');
  }
  if (!Array.isArray(archive.entries)) {
    throw new Error('Invalid runner session archive: entries must be an array.');
  }
  const seenPaths = new Set<string>();
  for (const entry of archive.entries) {
    if (!entry || typeof entry !== 'object') {
      throw new Error('Invalid runner session archive entry: expected object.');
    }
    assertSafeRelativePath(entry.path);
    if (seenPaths.has(entry.path)) {
      throw new Error(`Invalid runner session archive: duplicate entry for "${entry.path}".`);
    }
    seenPaths.add(entry.path);
    if (entry.kind === 'file') {
      if (typeof entry.sha256 !== 'string' || !HEX_SHA256_RE.test(entry.sha256)) {
        throw new Error(`Invalid file archive entry "${entry.path}": malformed sha256.`);
      }
      if (
        entry.mode === undefined ||
        typeof entry.mode !== 'number' ||
        !Number.isInteger(entry.mode) ||
        entry.mode < 0 ||
        entry.mode > 0o777
      ) {
        throw new Error(`Invalid file archive entry "${entry.path}": mode must be an integer in 0..0o777.`);
      }
      if (entry.contentBase64 !== undefined) {
        if (typeof entry.contentBase64 !== 'string' || !STRICT_BASE64_RE.test(entry.contentBase64)) {
          throw new Error(`Invalid file archive entry "${entry.path}": malformed contentBase64.`);
        }
      }
      if (entry.symlinkTarget !== undefined) {
        throw new Error(`Invalid file archive entry "${entry.path}": unexpected symlinkTarget.`);
      }
    } else if (entry.kind === 'symlink') {
      if (
        typeof entry.symlinkTarget !== 'string' ||
        entry.symlinkTarget.length === 0 ||
        entry.symlinkTarget.includes('\0')
      ) {
        throw new Error(`Invalid symlink archive entry "${entry.path}": missing or unsafe symlinkTarget.`);
      }
      const expectedHash = sha256Hex(entry.symlinkTarget);
      if (entry.sha256 !== expectedHash) {
        throw new Error(`Invalid symlink archive entry "${entry.path}": sha256 does not match symlinkTarget.`);
      }
      if (entry.contentBase64 !== undefined) {
        throw new Error(`Invalid symlink archive entry "${entry.path}": unexpected contentBase64.`);
      }
    } else if (entry.kind === 'deleted') {
      if (entry.contentBase64 !== undefined || entry.symlinkTarget !== undefined) {
        throw new Error(`Invalid deleted archive entry "${entry.path}": unexpected content or symlinkTarget.`);
      }
    } else {
      throw new Error(`Invalid runner session archive entry kind "${String((entry as { kind?: unknown }).kind)}".`);
    }
  }
}

/**
 * Purely applies a validated `RunnerSessionArchive` onto a base tree entry list and verifies both
 * `baseDigestSha256` and `resultDigestSha256`.
 */
export function applyArchiveToTree(
  base: readonly RunnerTreeEntry[],
  archive: RunnerSessionArchive
): readonly RunnerTreeEntry[] {
  validateSessionArchive(archive);
  const actualBaseDigest = computeTreeDigest(base);
  if (actualBaseDigest !== archive.baseDigestSha256) {
    throw new Error(
      `Archive base digest mismatch: expected "${archive.baseDigestSha256}", got "${actualBaseDigest}".`
    );
  }
  const map = new Map<string, RunnerTreeEntry>();
  for (const entry of base) {
    map.set(entry.path, entry);
  }
  for (const entry of archive.entries) {
    if (entry.kind === 'deleted') {
      map.delete(entry.path);
    } else if (entry.kind === 'symlink') {
      map.set(entry.path, {
        path: entry.path,
        kind: 'symlink',
        sha256: entry.sha256!,
        symlinkTarget: entry.symlinkTarget!,
      });
    } else {
      if (entry.contentBase64 === undefined) {
        const existing = map.get(entry.path);
        if (!existing || existing.kind !== 'file' || existing.sha256 !== entry.sha256) {
          throw new Error(
            `Mode-only archive entry "${entry.path}" requires matching file in base tree.`
          );
        }
        map.set(entry.path, {
          path: entry.path,
          kind: 'file',
          mode: entry.mode! & 0o777,
          sha256: existing.sha256,
        });
      } else {
        map.set(entry.path, {
          path: entry.path,
          kind: 'file',
          mode: entry.mode! & 0o777,
          sha256: entry.sha256!,
        });
      }
    }
  }
  const result = [...map.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const actualResultDigest = computeTreeDigest(result);
  if (actualResultDigest !== archive.resultDigestSha256) {
    throw new Error(
      `Archive result digest mismatch: expected "${archive.resultDigestSha256}", got "${actualResultDigest}".`
    );
  }
  return result;
}

/**
 * How two archives that change one file are reconciled: `fail` refuses, `text-merge-3way` merges
 * lines, and `ast-merge-3way` runs the structured entity 3-way merge (`mergeStructured3Way`). Despite
 * the historical name it builds no syntax tree: plain code splits each file into top-level entities
 * (JSON keys; JavaScript/TypeScript imports, export lists and declarations; Python, Go, Rust, YAML and
 * SQL top-level units) and merges entity by entity, writing untouched text back as it was.
 */
export type ArchiveConflictStrategy = 'fail' | 'text-merge-3way' | 'ast-merge-3way';

export {
  checkSymbolWriteScope,
  diffExportedSymbols,
  extractExportedSymbols,
  mergeStructured3Way,
  type ExportedSymbolDescriptor,
  type StructuredMerge3WayResult,
  type StructuredMergeConflict,
  type SymbolDiffEntry,
} from './structured-merge.js';

export interface TextMergeConflict {
  /** 1-based starting line number in `base` for the conflicting region. */
  readonly baseStartLine: number;
  /** 1-based inclusive ending line number in `base` (`baseEndLine < baseStartLine` for a pure insertion conflict). */
  readonly baseEndLine: number;
  readonly ours: string;
  readonly theirs: string;
}

export type TextMerge3WayResult =
  | { readonly ok: true; readonly merged: string }
  | { readonly ok: false; readonly conflicts: readonly TextMergeConflict[] };

interface LineEdit {
  readonly baseStart: number;
  readonly baseEnd: number;
  readonly replacement: readonly string[];
}

const MAX_MYERS_DIFF_D = 2048;

function splitLinesKeepEol(text: string): string[] {
  if (text.length === 0) return [];
  const lines: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (ch === 10) {
      lines.push(text.slice(start, i + 1));
      start = i + 1;
    } else if (ch === 13) {
      if (i + 1 < text.length && text.charCodeAt(i + 1) === 10) i++;
      lines.push(text.slice(start, i + 1));
      start = i + 1;
    }
  }
  if (start < text.length) lines.push(text.slice(start));
  return lines;
}

function diffLineHunks(base: readonly string[], side: readonly string[]): LineEdit[] {
  let prefix = 0;
  const minLen = Math.min(base.length, side.length);
  while (prefix < minLen && base[prefix] === side[prefix]) prefix++;

  let suffix = 0;
  while (
    suffix < base.length - prefix &&
    suffix < side.length - prefix &&
    base[base.length - 1 - suffix] === side[side.length - 1 - suffix]
  ) {
    suffix++;
  }

  const a = base.slice(prefix, base.length - suffix);
  const b = side.slice(prefix, side.length - suffix);
  const n = a.length;
  const m = b.length;
  if (n === 0 && m === 0) return [];
  if (n === 0) return [{ baseStart: prefix, baseEnd: prefix, replacement: b }];
  if (m === 0) return [{ baseStart: prefix, baseEnd: prefix + n, replacement: [] }];

  const maxD = Math.min(n + m, MAX_MYERS_DIFF_D);
  const offset = maxD;
  const v = new Int32Array(2 * maxD + 1);
  const trace: Int32Array[] = [];
  let foundD = -1;

  for (let d = 0; d <= maxD; d++) {
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!)) {
        x = v[offset + k + 1]!;
      } else {
        x = v[offset + k - 1]! + 1;
      }
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        foundD = d;
        break;
      }
    }
    trace.push(v.slice(offset - d, offset + d + 1));
    if (foundD !== -1) break;
  }

  if (foundD === -1) {
    // Fallback when edit distance exceeds MAX_MYERS_DIFF_D: treat middle span as one hunk (fail-closed).
    return [{ baseStart: prefix, baseEnd: prefix + n, replacement: b }];
  }

  type DiffOp = { readonly kind: 'eq' } | { readonly kind: 'del' } | { readonly kind: 'ins'; readonly line: string };
  const revOps: DiffOp[] = [];
  let x = n;
  let y = m;
  for (let step = foundD; step >= 1; step--) {
    const prevV = trace[step - 1]!;
    const prevOff = step - 1;
    const k = x - y;
    let prevK: number;
    if (k === -step || (k !== step && prevV[prevOff + k - 1]! < prevV[prevOff + k + 1]!)) {
      prevK = k + 1;
    } else {
      prevK = k - 1;
    }
    const prevX = prevV[prevOff + prevK]!;
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      revOps.push({ kind: 'eq' });
      x--;
      y--;
    }
    if (x === prevX) {
      revOps.push({ kind: 'ins', line: b[prevY]! });
    } else {
      revOps.push({ kind: 'del' });
    }
    x = prevX;
    y = prevY;
  }
  while (x > 0 && y > 0) {
    revOps.push({ kind: 'eq' });
    x--;
    y--;
  }

  const edits: LineEdit[] = [];
  let baseIdx = prefix;
  let hunkStart: number | undefined;
  let hunkEnd = prefix;
  let hunkRepl: string[] = [];

  const flush = (): void => {
    if (hunkStart !== undefined) {
      edits.push({ baseStart: hunkStart, baseEnd: hunkEnd, replacement: hunkRepl });
      hunkStart = undefined;
      hunkRepl = [];
    }
  };

  for (let i = revOps.length - 1; i >= 0; i--) {
    const op = revOps[i]!;
    if (op.kind === 'eq') {
      flush();
      baseIdx++;
    } else if (op.kind === 'del') {
      if (hunkStart === undefined) hunkStart = baseIdx;
      baseIdx++;
      hunkEnd = baseIdx;
    } else {
      if (hunkStart === undefined) {
        hunkStart = baseIdx;
        hunkEnd = baseIdx;
      }
      hunkRepl.push(op.line);
    }
  }
  flush();
  return edits;
}

function applyClusterEdits(
  baseLines: readonly string[],
  clusterStart: number,
  clusterEnd: number,
  edits: readonly LineEdit[]
): string[] {
  const out: string[] = [];
  let pos = clusterStart;
  for (const edit of edits) {
    for (let k = pos; k < edit.baseStart; k++) out.push(baseLines[k]!);
    out.push(...edit.replacement);
    pos = edit.baseEnd;
  }
  for (let k = pos; k < clusterEnd; k++) out.push(baseLines[k]!);
  return out;
}

/**
 * Pure, deterministic, line-based 3-way text merge (Myers diff3).
 * Cleanly combines non-overlapping edits and identical edits relative to `base`; fails closed
 * with structured line-range conflict details whenever edits overlap or touch adjacent lines with
 * different results.
 */
export function mergeText3Way(base: string, ours: string, theirs: string): TextMerge3WayResult {
  if (ours === theirs) return { ok: true, merged: ours };
  if (ours === base) return { ok: true, merged: theirs };
  if (theirs === base) return { ok: true, merged: ours };

  const baseLines = splitLinesKeepEol(base);
  const oursLines = splitLinesKeepEol(ours);
  const theirsLines = splitLinesKeepEol(theirs);

  const oursEdits = diffLineHunks(baseLines, oursLines);
  const theirsEdits = diffLineHunks(baseLines, theirsLines);

  const merged: string[] = [];
  const conflicts: TextMergeConflict[] = [];
  let basePos = 0;
  let oi = 0;
  let ti = 0;

  while (oi < oursEdits.length || ti < theirsEdits.length) {
    const o = oursEdits[oi];
    const t = theirsEdits[ti];
    if (o !== undefined && (t === undefined || o.baseEnd < t.baseStart)) {
      for (let k = basePos; k < o.baseStart; k++) merged.push(baseLines[k]!);
      merged.push(...o.replacement);
      basePos = o.baseEnd;
      oi++;
      continue;
    }
    if (t !== undefined && (o === undefined || t.baseEnd < o.baseStart)) {
      for (let k = basePos; k < t.baseStart; k++) merged.push(baseLines[k]!);
      merged.push(...t.replacement);
      basePos = t.baseEnd;
      ti++;
      continue;
    }

    const clusterStart = Math.min(o!.baseStart, t!.baseStart);
    let clusterEnd = Math.max(o!.baseEnd, t!.baseEnd);
    const clusterOurs: LineEdit[] = [o!];
    const clusterTheirs: LineEdit[] = [t!];
    oi++;
    ti++;

    let grew = true;
    while (grew) {
      grew = false;
      while (oi < oursEdits.length && oursEdits[oi]!.baseStart <= clusterEnd) {
        const nextO = oursEdits[oi++]!;
        clusterOurs.push(nextO);
        if (nextO.baseEnd > clusterEnd) {
          clusterEnd = nextO.baseEnd;
          grew = true;
        }
      }
      while (ti < theirsEdits.length && theirsEdits[ti]!.baseStart <= clusterEnd) {
        const nextT = theirsEdits[ti++]!;
        clusterTheirs.push(nextT);
        if (nextT.baseEnd > clusterEnd) {
          clusterEnd = nextT.baseEnd;
          grew = true;
        }
      }
    }

    for (let k = basePos; k < clusterStart; k++) merged.push(baseLines[k]!);
    const oursRegion = applyClusterEdits(baseLines, clusterStart, clusterEnd, clusterOurs);
    const theirsRegion = applyClusterEdits(baseLines, clusterStart, clusterEnd, clusterTheirs);
    if (oursRegion.length === theirsRegion.length && oursRegion.every((line, idx) => line === theirsRegion[idx])) {
      merged.push(...oursRegion);
    } else {
      conflicts.push({
        baseStartLine: clusterStart + 1,
        baseEndLine: clusterEnd,
        ours: oursRegion.join(''),
        theirs: theirsRegion.join(''),
      });
    }
    basePos = clusterEnd;
  }

  for (let k = basePos; k < baseLines.length; k++) merged.push(baseLines[k]!);
  if (conflicts.length > 0) {
    return { ok: false, conflicts };
  }
  return { ok: true, merged: merged.join('') };
}

/** True when two relative paths are identical or one is an ancestor directory of the other. */
function pathsCollide(a: string, b: string): boolean {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

/**
 * Purely applies an ordered list of validated `RunnerSessionArchive`s onto a base tree entry list.
 * Supports sequential chains (where an archive's `baseDigestSha256` matches the running digest)
 * and parallel fan-in (where multiple archives share the same initial base digest and touch
 * strictly disjoint paths; colliding paths throw `CODE_SESSION_ARCHIVE_CONFLICT`).
 */
export function applyArchivesToTree(
  base: readonly RunnerTreeEntry[],
  archives: readonly RunnerSessionArchive[]
): readonly RunnerTreeEntry[] {
  if (archives.length === 0) return [...base];
  if (archives.length === 1) return applyArchiveToTree(base, archives[0]!);

  const initialBaseDigest = computeTreeDigest(base);
  let current: readonly RunnerTreeEntry[] = [...base];
  let currentDigest = initialBaseDigest;
  let fanInBatchPaths: string[] | undefined;

  for (let i = 0; i < archives.length; i++) {
    const archive = archives[i]!;
    validateSessionArchive(archive);
    if (archive.baseDigestSha256 === currentDigest) {
      const fromInitialBase = currentDigest === initialBaseDigest;
      current = applyArchiveToTree(current, archive);
      currentDigest = archive.resultDigestSha256;
      fanInBatchPaths = fromInitialBase
        ? [...(fanInBatchPaths ?? []), ...archive.entries.map((e) => e.path)]
        : undefined;
      continue;
    }
    if (archive.baseDigestSha256 === initialBaseDigest && fanInBatchPaths !== undefined) {
      // Verify the archive's own integrity against the initial base before merging.
      applyArchiveToTree(base, archive);
      for (const entry of archive.entries) {
        const clash = fanInBatchPaths.find((prev) => pathsCollide(prev, entry.path));
        if (clash !== undefined) {
          throw Object.assign(
            new Error(
              `Parallel archive conflict at "${entry.path}" (collides with "${clash}" from an earlier archive).`
            ),
            { code: CODE_SESSION_ARCHIVE_CONFLICT }
          );
        }
      }
      const map = new Map<string, RunnerTreeEntry>(current.map((e) => [e.path, e]));
      for (const entry of archive.entries) {
        if (entry.kind === 'deleted') {
          map.delete(entry.path);
        } else if (entry.kind === 'symlink') {
          map.set(entry.path, {
            path: entry.path,
            kind: 'symlink',
            sha256: entry.sha256!,
            symlinkTarget: entry.symlinkTarget!,
          });
        } else if (entry.contentBase64 === undefined) {
          const existing = map.get(entry.path);
          if (!existing || existing.kind !== 'file' || existing.sha256 !== entry.sha256) {
            throw new Error(
              `Mode-only archive entry "${entry.path}" requires matching file in base tree.`
            );
          }
          map.set(entry.path, {
            path: entry.path,
            kind: 'file',
            mode: entry.mode! & 0o777,
            sha256: existing.sha256,
          });
        } else {
          map.set(entry.path, {
            path: entry.path,
            kind: 'file',
            mode: entry.mode! & 0o777,
            sha256: entry.sha256!,
          });
        }
      }
      current = [...map.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
      currentDigest = computeTreeDigest(current);
      fanInBatchPaths.push(...archive.entries.map((e) => e.path));
      continue;
    }
    throw Object.assign(
      new Error(
        `Archive base digest mismatch at index ${i}: expected "${currentDigest}"${fanInBatchPaths !== undefined ? ` or "${initialBaseDigest}"` : ''}, got "${archive.baseDigestSha256}".`
      ),
      { code: CODE_SESSION_BASE_CHANGED }
    );
  }

  return current;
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
  runner: RunnerDriver;
  /**
   * The Node.js program inside the runner's environment (contract review #27): the host's
   * `process.execPath` for a process runner, `node` for a container image that has it. Default
   * `process.execPath`, so a container driver can run the same suite.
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
      name: 'limits, when the runner reports them, give a positive whole maxTimeoutMs',
      run: async () => {
        const fixture = await createFixture();
        try {
          if (!fixture.runner.limits) return; // optional member
          const { maxTimeoutMs } = fixture.runner.limits();
          assert.ok(Number.isInteger(maxTimeoutMs) && maxTimeoutMs > 0, `maxTimeoutMs ${maxTimeoutMs}`);
        } finally {
          await fixture.cleanup?.();
        }
      },
    },
    {
      name: 'executes command in isolated workspace, scrubs host env, and extracts file patches',
      run: async () => {
        const fixture = await createFixture();
        const prevHostSecret = process.env.NEUSYM_TEST_HOST_SECRET;
        process.env.NEUSYM_TEST_HOST_SECRET = 'must-never-leak-into-sandbox';
        try {
          const res = await fixture.runner.exec({
            command: fixture.nodeCommand ?? process.execPath,
            ...(fixture.image !== undefined ? { image: fixture.image } : {}),
            args: [
              '-e',
              `const fs=require('fs');const s=fs.readFileSync('in.txt','utf8');fs.writeFileSync('out.txt',s.toUpperCase());console.log(JSON.stringify({host:process.env.NEUSYM_TEST_HOST_SECRET||null,allowed:process.env.ALLOWED_VAR||null}));`,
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
          if (prevHostSecret === undefined) delete process.env.NEUSYM_TEST_HOST_SECRET;
          else process.env.NEUSYM_TEST_HOST_SECRET = prevHostSecret;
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

export interface RunnerSessionContractFixture {
  runner: RunnerDriver;
  /** Host directory configured under `allowedMountRoots` containing initial files (`keep.txt`, `chmod-me.sh`, `delete-me.txt`). */
  baseDir: string;
  /** Mutates `baseDir` on disk (used to prove `SESSION_BASE_CHANGED`). */
  mutateBase(): void;
  /**
   * Copies the original base into a fresh folder, applies `archive`, and returns the applied files'
   * bytes/modes/symlink targets plus the resulting tree digest.
   */
  applyArchiveToFreshBase(archive: RunnerSessionArchive): {
    readonly resultDigestSha256: string;
    readonly binaryHex: string;
    readonly chmodMode: number;
    readonly symlinkTarget: string;
    readonly deletedExists: boolean;
  };
  /** Advances the runner's injected clock by `ms` milliseconds. */
  advanceClock(ms: number): void;
  /** Configured `maxSessionArchiveBytes` for the oversized-archive test. */
  maxSessionArchiveBytes: number;
  nodeCommand?: string;
  image?: string;
  cleanup?: () => Promise<void> | void;
}

export function buildRunnerSessionContractCases(
  createFixture: () => Promise<RunnerSessionContractFixture> | RunnerSessionContractFixture
): readonly RunnerContractCase[] {
  const withFixture = async (body: (f: RunnerSessionContractFixture) => Promise<void>): Promise<void> => {
    const f = await createFixture();
    try {
      await body(f);
    } finally {
      await f.cleanup?.();
    }
  };
  const codeOf = (err: unknown): unknown => (err as { code?: unknown } | null)?.code;

  return [
    {
      name: 'sessions: lossless binary, mode-only, relative symlink, and delete round-trip',
      run: () =>
        withFixture(async (f) => {
          assert.ok(f.runner.openSession && f.runner.execInSession && f.runner.exportSessionArchive && f.runner.closeSession);
          const handle = await f.runner.openSession({
            tenantId: 't1',
            sessionKey: 'run-roundtrip',
            claimEpoch: 1,
            baseDir: f.baseDir,
            ...(f.image !== undefined ? { image: f.image } : {}),
          });
          const res = await f.runner.execInSession({
            tenantId: 't1',
            sessionId: handle.sessionId,
            claimEpoch: 1,
            command: f.nodeCommand ?? process.execPath,
            args: [
              '-e',
              [
                "const fs = require('fs');",
                'fs.writeFileSync("bin.dat", Buffer.from([0xff, 0x00, 0xfe]));',
                'fs.chmodSync("chmod-me.sh", 0o755);',
                'fs.symlinkSync("keep.txt", "rel-link.txt");',
                'fs.unlinkSync("delete-me.txt");',
              ].join(' '),
            ],
          });
          assert.equal(res.exitCode, 0, res.stderr);

          const archive = await f.runner.exportSessionArchive({
            tenantId: 't1',
            sessionId: handle.sessionId,
            claimEpoch: 1,
          });
          validateSessionArchive(archive);
          assert.equal(archive.baseDigestSha256, handle.baseDigestSha256);

          const modeEntry = archive.entries.find((e) => e.path === 'chmod-me.sh');
          assert.equal(modeEntry?.kind, 'file');
          assert.equal(modeEntry?.mode, 0o755);
          assert.equal(modeEntry?.contentBase64, undefined, 'mode-only change must omit contentBase64');

          const applied = f.applyArchiveToFreshBase(archive);
          assert.equal(applied.resultDigestSha256, archive.resultDigestSha256);
          assert.equal(applied.binaryHex, 'ff00fe');
          assert.equal(applied.chmodMode, 0o755);
          assert.equal(applied.symlinkTarget, 'keep.txt');
          assert.equal(applied.deletedExists, false);

          await f.runner.closeSession({ tenantId: 't1', sessionId: handle.sessionId, claimEpoch: 1 });
        }),
    },
    {
      name: 'sessions: oversized change throws SESSION_ARCHIVE_TOO_LARGE with no partial archive',
      run: () =>
        withFixture(async (f) => {
          const handle = await f.runner.openSession!({
            tenantId: 't1',
            sessionKey: 'run-oversize',
            claimEpoch: 1,
            baseDir: f.baseDir,
            ...(f.image !== undefined ? { image: f.image } : {}),
          });
          const res = await f.runner.execInSession!({
            tenantId: 't1',
            sessionId: handle.sessionId,
            claimEpoch: 1,
            command: f.nodeCommand ?? process.execPath,
            args: ['-e', `require('fs').writeFileSync('huge.bin', Buffer.alloc(${f.maxSessionArchiveBytes + 128}, 0x41));`],
          });
          assert.equal(res.exitCode, 0, res.stderr);
          await assert.rejects(
            () => f.runner.exportSessionArchive!({ tenantId: 't1', sessionId: handle.sessionId, claimEpoch: 1 }),
            (err: unknown) => codeOf(err) === CODE_SESSION_ARCHIVE_TOO_LARGE
          );
          await f.runner.closeSession!({ tenantId: 't1', sessionId: handle.sessionId, claimEpoch: 1 });
        }),
    },
    {
      name: 'sessions: epoch takeover fences out stale epoch on exec, export, and close; same epoch is idempotent',
      run: () =>
        withFixture(async (f) => {
          const h1 = await f.runner.openSession!({
            tenantId: 't1',
            sessionKey: 'run-fence',
            claimEpoch: 1,
            baseDir: f.baseDir,
            ...(f.image !== undefined ? { image: f.image } : {}),
          });
          // Same key, same epoch, opened twice returns one session.
          const h1Again = await f.runner.openSession!({
            tenantId: 't1',
            sessionKey: 'run-fence',
            claimEpoch: 1,
            baseDir: f.baseDir,
            ...(f.image !== undefined ? { image: f.image } : {}),
          });
          assert.equal(h1Again.sessionId, h1.sessionId);
          assert.equal(h1Again.claimEpoch, 1);

          // Take over at epoch 2
          const h2 = await f.runner.openSession!({
            tenantId: 't1',
            sessionKey: 'run-fence',
            claimEpoch: 2,
            baseDir: f.baseDir,
            ...(f.image !== undefined ? { image: f.image } : {}),
          });
          assert.equal(h2.sessionId, h1.sessionId);
          assert.equal(h2.claimEpoch, 2);

          // Epoch 1 is fenced out everywhere
          await assert.rejects(
            () =>
              f.runner.openSession!({
                tenantId: 't1',
                sessionKey: 'run-fence',
                claimEpoch: 1,
                baseDir: f.baseDir,
              }),
            (err: unknown) => codeOf(err) === CODE_FENCE_STALE
          );
          await assert.rejects(
            () =>
              f.runner.execInSession!({
                tenantId: 't1',
                sessionId: h1.sessionId,
                claimEpoch: 1,
                command: f.nodeCommand ?? process.execPath,
                args: ['-e', 'console.log(1)'],
              }),
            (err: unknown) => codeOf(err) === CODE_FENCE_STALE
          );
          await assert.rejects(
            () => f.runner.exportSessionArchive!({ tenantId: 't1', sessionId: h1.sessionId, claimEpoch: 1 }),
            (err: unknown) => codeOf(err) === CODE_FENCE_STALE
          );
          await assert.rejects(
            () => f.runner.closeSession!({ tenantId: 't1', sessionId: h1.sessionId, claimEpoch: 1 }),
            (err: unknown) => codeOf(err) === CODE_FENCE_STALE
          );

          await f.runner.closeSession!({ tenantId: 't1', sessionId: h2.sessionId, claimEpoch: 2 });
        }),
    },
    {
      name: 'sessions: reset with changed base and expectedBaseDigestSha256 throws SESSION_BASE_CHANGED',
      run: () =>
        withFixture(async (f) => {
          const h1 = await f.runner.openSession!({
            tenantId: 't1',
            sessionKey: 'run-base-check',
            claimEpoch: 1,
            baseDir: f.baseDir,
            ...(f.image !== undefined ? { image: f.image } : {}),
          });
          f.mutateBase();
          await assert.rejects(
            () =>
              f.runner.openSession!({
                tenantId: 't1',
                sessionKey: 'run-base-check',
                claimEpoch: 2,
                baseDir: f.baseDir,
                onTakeover: 'reset',
                expectedBaseDigestSha256: h1.baseDigestSha256,
                ...(f.image !== undefined ? { image: f.image } : {}),
              }),
            (err: unknown) => codeOf(err) === CODE_SESSION_BASE_CHANGED
          );
        }),
    },
    {
      name: 'sessions: isolates sessions strictly per tenant (SESSION_NOT_FOUND for other tenant)',
      run: () =>
        withFixture(async (f) => {
          const h1 = await f.runner.openSession!({
            tenantId: 'tenant-a',
            sessionKey: 'shared-key',
            claimEpoch: 1,
            baseDir: f.baseDir,
            ...(f.image !== undefined ? { image: f.image } : {}),
          });
          await assert.rejects(
            () =>
              f.runner.execInSession!({
                tenantId: 'tenant-b',
                sessionId: h1.sessionId,
                claimEpoch: 1,
                command: f.nodeCommand ?? process.execPath,
                args: ['-e', 'console.log(1)'],
              }),
            (err: unknown) => codeOf(err) === CODE_SESSION_NOT_FOUND
          );
          await assert.rejects(
            () => f.runner.exportSessionArchive!({ tenantId: 'tenant-b', sessionId: h1.sessionId, claimEpoch: 1 }),
            (err: unknown) => codeOf(err) === CODE_SESSION_NOT_FOUND
          );
          await assert.rejects(
            () => f.runner.closeSession!({ tenantId: 'tenant-b', sessionId: h1.sessionId, claimEpoch: 1 }),
            (err: unknown) => codeOf(err) === CODE_SESSION_NOT_FOUND
          );
          await f.runner.closeSession!({ tenantId: 'tenant-a', sessionId: h1.sessionId, claimEpoch: 1 });
        }),
    },
    {
      name: 'sessions: expired session throws SESSION_EXPIRED and reapExpiredSessions removes it',
      run: () =>
        withFixture(async (f) => {
          const h1 = await f.runner.openSession!({
            tenantId: 't1',
            sessionKey: 'run-expire',
            claimEpoch: 1,
            baseDir: f.baseDir,
            ttlMs: 1_000,
            ...(f.image !== undefined ? { image: f.image } : {}),
          });
          f.advanceClock(2_000);
          await assert.rejects(
            () =>
              f.runner.execInSession!({
                tenantId: 't1',
                sessionId: h1.sessionId,
                claimEpoch: 1,
                command: f.nodeCommand ?? process.execPath,
                args: ['-e', 'console.log(1)'],
              }),
            (err: unknown) => codeOf(err) === CODE_SESSION_EXPIRED
          );
          const reaped = await f.runner.reapExpiredSessions!();
          assert.ok(reaped.removed >= 1);
          await assert.rejects(
            () => f.runner.exportSessionArchive!({ tenantId: 't1', sessionId: h1.sessionId, claimEpoch: 1 }),
            (err: unknown) => codeOf(err) === CODE_SESSION_NOT_FOUND
          );
        }),
    },
    {
      name: 'sessions: openSession with applyArchive materializes delta onto fresh snapshot and rejects base digest drift or unsafe symlinks',
      run: () =>
        withFixture(async (f) => {
          const producer = await f.runner.openSession!({
            tenantId: 't1',
            sessionKey: 'run-produce-archive',
            claimEpoch: 1,
            baseDir: f.baseDir,
            ...(f.image !== undefined ? { image: f.image } : {}),
          });
          const editRes = await f.runner.execInSession!({
            tenantId: 't1',
            sessionId: producer.sessionId,
            claimEpoch: 1,
            command: f.nodeCommand ?? process.execPath,
            args: [
              '-e',
              [
                "const fs = require('fs');",
                'fs.writeFileSync("applied.txt", "verified-delta", "utf8");',
                'fs.unlinkSync("delete-me.txt");',
              ].join(' '),
            ],
          });
          assert.equal(editRes.exitCode, 0, editRes.stderr);
          const archive = await f.runner.exportSessionArchive!({
            tenantId: 't1',
            sessionId: producer.sessionId,
            claimEpoch: 1,
          });
          await f.runner.closeSession!({ tenantId: 't1', sessionId: producer.sessionId, claimEpoch: 1 });

          // 1. Apply archive onto a fresh session and verify files inside execInSession.
          const verifier = await f.runner.openSession!({
            tenantId: 't1',
            sessionKey: 'run-verify-archive',
            claimEpoch: 1,
            baseDir: f.baseDir,
            applyArchive: archive,
            ...(f.image !== undefined ? { image: f.image } : {}),
          });
          const checkRes = await f.runner.execInSession!({
            tenantId: 't1',
            sessionId: verifier.sessionId,
            claimEpoch: 1,
            command: f.nodeCommand ?? process.execPath,
            args: [
              '-e',
              "const fs=require('fs');console.log(JSON.stringify({text:fs.readFileSync('applied.txt','utf8'),deleted:fs.existsSync('delete-me.txt')}));",
            ],
          });
          assert.equal(checkRes.exitCode, 0, checkRes.stderr);
          assert.deepEqual(JSON.parse(checkRes.stdout.trim()), {
            text: 'verified-delta',
            deleted: false,
          });
          await f.runner.closeSession!({ tenantId: 't1', sessionId: verifier.sessionId, claimEpoch: 1 });

          // 2. Forged escaping symlink in applyArchive is rejected with SESSION_UNSAFE_SYMLINK.
          const escapeTarget = '../../etc/passwd';
          const forgedArchive: RunnerSessionArchive = {
            ...archive,
            entries: [
              ...archive.entries,
              {
                path: 'escape-link',
                kind: 'symlink',
                symlinkTarget: escapeTarget,
                sha256: sha256Hex(escapeTarget),
              },
            ],
          };
          await assert.rejects(
            () =>
              f.runner.openSession!({
                tenantId: 't1',
                sessionKey: 'run-verify-escape',
                claimEpoch: 1,
                baseDir: f.baseDir,
                applyArchive: forgedArchive,
                ...(f.image !== undefined ? { image: f.image } : {}),
              }),
            (err: unknown) => codeOf(err) === CODE_SESSION_UNSAFE_SYMLINK
          );

          // 2b. An archive whose claimed result digest does not match what it produces is refused.
          await assert.rejects(
            () =>
              f.runner.openSession!({
                tenantId: 't1',
                sessionKey: 'run-verify-forged-digest',
                claimEpoch: 1,
                baseDir: f.baseDir,
                applyArchive: { ...archive, resultDigestSha256: sha256Hex('not-the-result') },
                ...(f.image !== undefined ? { image: f.image } : {}),
              }),
            (err: unknown) => codeOf(err) === CODE_SESSION_SOURCE_INVALID
          );

          // 2c. An archive needs a fresh tree: combined with onTakeover "adopt" it is refused.
          await assert.rejects(
            () =>
              f.runner.openSession!({
                tenantId: 't1',
                sessionKey: 'run-verify-archive',
                claimEpoch: 2,
                baseDir: f.baseDir,
                onTakeover: 'adopt',
                applyArchive: archive,
                ...(f.image !== undefined ? { image: f.image } : {}),
              }),
            (err: unknown) => codeOf(err) === CODE_SESSION_SOURCE_INVALID
          );

          // 3. Mutate base tree -> applyArchive rejects with SESSION_BASE_CHANGED.
          f.mutateBase();
          await assert.rejects(
            () =>
              f.runner.openSession!({
                tenantId: 't1',
                sessionKey: 'run-verify-drifted',
                claimEpoch: 1,
                baseDir: f.baseDir,
                applyArchive: archive,
                ...(f.image !== undefined ? { image: f.image } : {}),
              }),
            (err: unknown) => codeOf(err) === CODE_SESSION_BASE_CHANGED
          );
        }),
    },
    {
      name: 'sessions: openSession with applyArchives supports disjoint parallel fan-in, sequential chaining, and refuses colliding paths',
      run: () =>
        withFixture(async (f) => {
          const nodeCmd = f.nodeCommand ?? process.execPath;
          const openAndEdit = async (key: string, script: string, applyArchives?: readonly RunnerSessionArchive[]) => {
            const h = await f.runner.openSession!({
              tenantId: 't1',
              sessionKey: key,
              claimEpoch: 1,
              baseDir: f.baseDir,
              ...(applyArchives !== undefined ? { applyArchives } : {}),
              ...(f.image !== undefined ? { image: f.image } : {}),
            });
            const res = await f.runner.execInSession!({
              tenantId: 't1',
              sessionId: h.sessionId,
              claimEpoch: 1,
              command: nodeCmd,
              args: ['-e', script],
            });
            assert.equal(res.exitCode, 0, res.stderr);
            const arch = await f.runner.exportSessionArchive!({
              tenantId: 't1',
              sessionId: h.sessionId,
              claimEpoch: 1,
            });
            await f.runner.closeSession!({ tenantId: 't1', sessionId: h.sessionId, claimEpoch: 1 });
            return arch;
          };

          const partA = await openAndEdit(
            'fanin-a',
            'require("fs").writeFileSync("part-a.txt", "alpha", "utf8");'
          );
          const partB = await openAndEdit(
            'fanin-b',
            'require("fs").writeFileSync("part-b.txt", "beta", "utf8");'
          );
          const conflictA = await openAndEdit(
            'fanin-conflict',
            'require("fs").writeFileSync("part-a.txt", "other", "utf8");'
          );

          // 1. Disjoint parallel fan-in combines both deltas into one session and exports their union vs base.
          const combined = await openAndEdit(
            'fanin-join',
            [
              'const fs = require("fs");',
              'const summary = fs.readFileSync("part-a.txt","utf8") + "+" + fs.readFileSync("part-b.txt","utf8");',
              'fs.writeFileSync("joined.txt", summary, "utf8");',
            ].join(' '),
            [partA, partB]
          );
          assert.equal(combined.baseDigestSha256, partA.baseDigestSha256);
          assert.ok(combined.entries.some((e) => e.path === 'part-a.txt'));
          assert.ok(combined.entries.some((e) => e.path === 'part-b.txt'));
          assert.ok(combined.entries.some((e) => e.path === 'joined.txt'));

          // 2. Colliding paths in parallel fan-in fail closed with SESSION_ARCHIVE_CONFLICT.
          await assert.rejects(
            () =>
              f.runner.openSession!({
                tenantId: 't1',
                sessionKey: 'fanin-collision',
                claimEpoch: 1,
                baseDir: f.baseDir,
                applyArchives: [partA, conflictA],
                ...(f.image !== undefined ? { image: f.image } : {}),
              }),
            (err: unknown) => codeOf(err) === CODE_SESSION_ARCHIVE_CONFLICT
          );

          // 3. Combining applyArchive and applyArchives is refused.
          await assert.rejects(
            () =>
              f.runner.openSession!({
                tenantId: 't1',
                sessionKey: 'fanin-both',
                claimEpoch: 1,
                baseDir: f.baseDir,
                applyArchive: partA,
                applyArchives: [partB],
                ...(f.image !== undefined ? { image: f.image } : {}),
              }),
            (err: unknown) => codeOf(err) === CODE_SESSION_SOURCE_INVALID
          );
        }),
    },
    {
      name: 'sessions: openSession with archiveConflictStrategy ast-merge-3way merges parallel same-file JS/JSON additions and fails closed on same-symbol conflicts',
      run: () =>
        withFixture(async (f) => {
          const nodeCmd = f.nodeCommand ?? process.execPath;
          const baseJs = 'export function baseFn(x) {\n  return x + 1;\n}\n';
          const baseJson = JSON.stringify({ list: ['a'], rates: { US: 0.05 } }, null, 2) + '\n';

          // Seed mod.js and cfg.json via a real session so we have their exact base digest & tree entries
          const seedSession = await f.runner.openSession!({
            tenantId: 't1',
            sessionKey: 'ast-seed',
            claimEpoch: 1,
            baseDir: f.baseDir,
            ...(f.image !== undefined ? { image: f.image } : {}),
          });
          const seedRes = await f.runner.execInSession!({
            tenantId: 't1',
            sessionId: seedSession.sessionId,
            claimEpoch: 1,
            command: nodeCmd,
            args: [
              '-e',
              `const fs=require('fs');fs.writeFileSync('mod.js',${JSON.stringify(baseJs)},'utf8');fs.writeFileSync('cfg.json',${JSON.stringify(baseJson)},'utf8');`,
            ],
          });
          assert.equal(seedRes.exitCode, 0, seedRes.stderr);
          const seedArchive = await f.runner.exportSessionArchive!({
            tenantId: 't1',
            sessionId: seedSession.sessionId,
            claimEpoch: 1,
          });
          await f.runner.closeSession!({ tenantId: 't1', sessionId: seedSession.sessionId, claimEpoch: 1 });

          // Reconstruct seed tree entries by applying seedArchive to a clean tree snapshot from a probe session
          const modJsEntry = seedArchive.entries.find((e) => e.path === 'mod.js')!;
          const cfgJsonEntry = seedArchive.entries.find((e) => e.path === 'cfg.json')!;
          const makeFollowOnArchive = async (
            key: string,
            nextJs: string,
            nextJson: string
          ): Promise<RunnerSessionArchive> => {
            const h = await f.runner.openSession!({
              tenantId: 't1',
              sessionKey: key,
              claimEpoch: 1,
              baseDir: f.baseDir,
              applyArchive: seedArchive,
              ...(f.image !== undefined ? { image: f.image } : {}),
            });
            const r = await f.runner.execInSession!({
              tenantId: 't1',
              sessionId: h.sessionId,
              claimEpoch: 1,
              command: nodeCmd,
              args: [
                '-e',
                `const fs=require('fs');fs.writeFileSync('mod.js',${JSON.stringify(nextJs)},'utf8');fs.writeFileSync('cfg.json',${JSON.stringify(nextJson)},'utf8');`,
              ],
            });
            assert.equal(r.exitCode, 0, r.stderr);
            const fullFromBase = await f.runner.exportSessionArchive!({
              tenantId: 't1',
              sessionId: h.sessionId,
              claimEpoch: 1,
            });
            await f.runner.closeSession!({ tenantId: 't1', sessionId: h.sessionId, claimEpoch: 1 });
            // Re-root delta onto seedArchive.resultDigestSha256 (only mod.js and cfg.json changed relative to seed)
            return {
              format: RUNNER_SESSION_ARCHIVE_FORMAT,
              sessionId: fullFromBase.sessionId,
              claimEpoch: 1,
              baseDigestSha256: seedArchive.resultDigestSha256,
              resultDigestSha256: fullFromBase.resultDigestSha256,
              entries: [
                {
                  path: 'cfg.json',
                  kind: 'file',
                  mode: cfgJsonEntry.mode ?? 0o644,
                  sha256: sha256Hex(nextJson),
                  contentBase64: Buffer.from(nextJson, 'utf8').toString('base64'),
                },
                {
                  path: 'mod.js',
                  kind: 'file',
                  mode: modJsEntry.mode ?? 0o644,
                  sha256: sha256Hex(nextJs),
                  contentBase64: Buffer.from(nextJs, 'utf8').toString('base64'),
                },
              ],
            };
          };

          const jsA = baseJs + '\nexport function fnA(x) {\n  return x * 2;\n}\n';
          const jsonA = JSON.stringify({ list: ['a', 'b'], rates: { US: 0.05, CA: 0.13 } }, null, 2) + '\n';
          const jsB = baseJs + '\nexport function fnB(x) {\n  return x * 3;\n}\n';
          const jsonB = JSON.stringify({ list: ['a', 'c'], rates: { US: 0.05, AU: 0.1 } }, null, 2) + '\n';
          const jsConflictA = 'export function baseFn(x) {\n  return x + 10;\n}\n';
          const jsConflictB = 'export function baseFn(x) {\n  return x + 20;\n}\n';

          const archA = await makeFollowOnArchive('ast-worker-a', jsA, jsonA);
          const archB = await makeFollowOnArchive('ast-worker-b', jsB, jsonB);
          const archConfA = await makeFollowOnArchive('ast-conf-a', jsConflictA, baseJson);
          const archConfB = await makeFollowOnArchive('ast-conf-b', jsConflictB, baseJson);

          // 1. Clean ast-merge-3way merges both JS EOF function additions and JSON keys/arrays
          const mergedSession = await f.runner.openSession!({
            tenantId: 't1',
            sessionKey: 'ast-merged',
            claimEpoch: 1,
            baseDir: f.baseDir,
            applyArchives: [seedArchive, archA, archB],
            archiveConflictStrategy: 'ast-merge-3way',
            ...(f.image !== undefined ? { image: f.image } : {}),
          });
          const verifyRes = await f.runner.execInSession!({
            tenantId: 't1',
            sessionId: mergedSession.sessionId,
            claimEpoch: 1,
            command: nodeCmd,
            args: [
              '-e',
              "const fs=require('fs');console.log(JSON.stringify({js:fs.readFileSync('mod.js','utf8'),json:JSON.parse(fs.readFileSync('cfg.json','utf8'))}));",
            ],
          });
          assert.equal(verifyRes.exitCode, 0, verifyRes.stderr);
          const out = JSON.parse(verifyRes.stdout.trim()) as { js: string; json: { list: string[]; rates: Record<string, number> } };
          assert.ok(out.js.includes('export function fnA(x)'));
          assert.ok(out.js.includes('export function fnB(x)'));
          assert.deepEqual(out.json.list, ['a', 'b', 'c']);
          assert.deepEqual(out.json.rates, { US: 0.05, CA: 0.13, AU: 0.1 });
          await f.runner.closeSession!({ tenantId: 't1', sessionId: mergedSession.sessionId, claimEpoch: 1 });

          // 2. Same-symbol body conflict fails closed with CODE_SESSION_ARCHIVE_CONFLICT
          await assert.rejects(
            () =>
              f.runner.openSession!({
                tenantId: 't1',
                sessionKey: 'ast-conflict',
                claimEpoch: 1,
                baseDir: f.baseDir,
                applyArchives: [seedArchive, archConfA, archConfB],
                archiveConflictStrategy: 'ast-merge-3way',
                ...(f.image !== undefined ? { image: f.image } : {}),
              }),
            (err: unknown) => codeOf(err) === CODE_SESSION_ARCHIVE_CONFLICT
          );
        }),
    },
  ];
}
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
