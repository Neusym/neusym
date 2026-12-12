import {
  CODE_INVALID_LEASE_PATH,
  normalizeLeasePath,
  normalizeLeaseTarget,
  type LeaseMode,
} from '@neusym/contract-blackboard';
import type { ArchiveConflictStrategy, RunnerArchiveEntry } from '@neusym/contract-runner';
import { TASK_PROMPT_CONTEXT_KIND, TASK_PROMPT_ITEM_ID_PREFIX, type RunCheckpoint } from '@neusym/contract-tasks';
import type { ContextItem } from '@neusym/sdk';
import { DETERMINISTIC_SESSION_CODES, FENCED_BLOCK, STATE_FORMAT } from './constants.js';
import type {
  CliExecutorState,
  LeaseSpec,
  SessionRefusal,
  SessionSourceSpec,
} from './types.js';

/**
 * Whether an archive entry path lies inside one of the leased paths (already normalized by the
 * blackboard; `''` is the whole scope). Entry paths are runner-validated relative paths whose file
 * names may legally contain `*` or spaces, so they are compared segment-wise without the lease-path
 * syntax rules (which would refuse such a name instead of judging it).
 */
export function isPathCoveredByLeases(entryPath: string, leasedPaths: readonly string[]): boolean {
  const norm = entryPath
    .split('/')
    .filter((segment) => segment !== '' && segment !== '.')
    .join('/');
  return leasedPaths.some((p) => p === '' || norm === p || norm.startsWith(`${p}/`));
}

/** The refusal when `err` is one a retry would repeat, else undefined (the caller rethrows). */
export function deterministicSessionRefusal(err: unknown): SessionRefusal | undefined {
  const code = errorCodeOf(err);
  if (code === undefined || !DETERMINISTIC_SESSION_CODES.has(code)) return undefined;
  return { code, message: err instanceof Error ? err.message : String(err) };
}

export function readState(checkpoint: RunCheckpoint): CliExecutorState | undefined {
  const state = checkpoint.executorState;
  if (state === undefined) {
    return checkpoint.step === 0 ? { format: STATE_FORMAT } : undefined;
  }
  if (state.format !== STATE_FORMAT) return undefined;
  return state as unknown as CliExecutorState;
}

export const posesAsPrompt = (item: ContextItem): boolean =>
  item.kind === TASK_PROMPT_CONTEXT_KIND ||
  (typeof item.id === 'string' && item.id.startsWith(TASK_PROMPT_ITEM_ID_PREFIX));

export function errorCodeOf(err: unknown): string | undefined {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : undefined;
}

export function truncateUtf8Bytes(text: string, maxBytes: number): string {
  const encoded = new TextEncoder().encode(text);
  if (encoded.byteLength <= maxBytes) return text;
  return new TextDecoder('utf-8', { fatal: false }).decode(encoded.subarray(0, maxBytes));
}

/**
 * True when a task's `procedureInput.session` names an image. Only kit config chooses the image (one
 * image per role workspace, pinned in the run manifest), so such a task is refused rather than run
 * silently in an image it did not ask for.
 */
export function sessionSourceNamesImage(raw: unknown): boolean {
  return raw !== null && typeof raw === 'object' && !Array.isArray(raw) && 'image' in raw;
}

/**
 * True when a task's `procedureInput.session` names mounts. Only kit config mounts host folders
 * (`sessionMounts`): a task's input may come from a model or another agent, and a mount reads a
 * host folder into the agent's session.
 */
export function sessionSourceNamesMounts(raw: unknown): boolean {
  return raw !== null && typeof raw === 'object' && !Array.isArray(raw) && 'mounts' in raw;
}

export function sameArchiveEntry(a: RunnerArchiveEntry, b: RunnerArchiveEntry): boolean {
  return (
    a.path === b.path &&
    a.kind === b.kind &&
    a.mode === b.mode &&
    a.sha256 === b.sha256 &&
    a.symlinkTarget === b.symlinkTarget
  );
}

export function parseSessionSource(raw: unknown): { readonly spec?: SessionSourceSpec; readonly error?: string } {
  if (raw === undefined) return {};
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const obj = raw as Record<string, unknown>;
  const workspace = typeof obj.workspace === 'string' && obj.workspace.trim().length > 0 ? obj.workspace.trim() : undefined;
  const baseDir = typeof obj.baseDir === 'string' && obj.baseDir.trim().length > 0 ? obj.baseDir.trim() : undefined;
  let applyArchiveArtifactId: string | undefined;
  let applyArchiveArtifactIds: readonly string[] | undefined;
  if (obj.applyArchiveArtifactId !== undefined && obj.applyArchiveArtifactIds !== undefined) {
    return { error: 'procedureInput.session cannot specify both applyArchiveArtifactId and applyArchiveArtifactIds.' };
  }
  if (obj.applyArchiveArtifactId !== undefined) {
    if (typeof obj.applyArchiveArtifactId !== 'string' || obj.applyArchiveArtifactId.trim().length === 0) {
      return { error: 'procedureInput.session.applyArchiveArtifactId must be a non-empty string.' };
    }
    applyArchiveArtifactId = obj.applyArchiveArtifactId.trim();
  }
  if (obj.applyArchiveArtifactIds !== undefined) {
    // A plan joins ids it has one of with lists it gathered (a fan-in over shards, maybe empty):
    // each entry is an id or a list of ids, flattened one level in order. An id named twice is
    // applied once. An empty list applies nothing: the session starts from its base.
    const flat: string[] = [];
    const entries = Array.isArray(obj.applyArchiveArtifactIds) ? (obj.applyArchiveArtifactIds as unknown[]) : undefined;
    for (const entry of entries ?? []) {
      for (const id of Array.isArray(entry) ? entry : [entry]) {
        if (typeof id !== 'string' || id.trim().length === 0) {
          return { error: 'procedureInput.session.applyArchiveArtifactIds must hold non-empty strings, or lists of them.' };
        }
        if (!flat.includes(id.trim())) flat.push(id.trim());
      }
    }
    if (entries === undefined) {
      return { error: 'procedureInput.session.applyArchiveArtifactIds must be an array.' };
    }
    if (flat.length > 0) applyArchiveArtifactIds = flat;
  }
  let archiveConflictStrategy: ArchiveConflictStrategy | undefined;
  if (obj.archiveConflictStrategy !== undefined) {
    if (
      obj.archiveConflictStrategy !== 'fail' &&
      obj.archiveConflictStrategy !== 'text-merge-3way' &&
      obj.archiveConflictStrategy !== 'ast-merge-3way'
    ) {
      return {
        error: 'procedureInput.session.archiveConflictStrategy must be "fail", "text-merge-3way", or "ast-merge-3way".',
      };
    }
    archiveConflictStrategy = obj.archiveConflictStrategy;
  }
  if (
    workspace === undefined &&
    baseDir === undefined &&
    applyArchiveArtifactId === undefined &&
    applyArchiveArtifactIds === undefined &&
    archiveConflictStrategy === undefined
  ) {
    return {};
  }
  const stringArray = (v: unknown): readonly string[] | undefined =>
    Array.isArray(v) && v.every((x) => typeof x === 'string') ? (v as readonly string[]) : undefined;
  return {
    spec: {
      ...(workspace !== undefined ? { workspace } : {}),
      ...(baseDir !== undefined ? { baseDir } : {}),
      ...(stringArray(obj.excludeDirs) !== undefined ? { excludeDirs: stringArray(obj.excludeDirs) } : {}),
      ...(typeof obj.replaceDefaultExcludes === 'boolean'
        ? { replaceDefaultExcludes: obj.replaceDefaultExcludes }
        : {}),
      ...(stringArray(obj.excludePatterns) !== undefined ? { excludePatterns: stringArray(obj.excludePatterns) } : {}),
      ...(stringArray(obj.exportIgnoreDirs) !== undefined ? { exportIgnoreDirs: stringArray(obj.exportIgnoreDirs) } : {}),
      ...(applyArchiveArtifactId !== undefined ? { applyArchiveArtifactId } : {}),
      ...(applyArchiveArtifactIds !== undefined ? { applyArchiveArtifactIds } : {}),
      ...(archiveConflictStrategy !== undefined ? { archiveConflictStrategy } : {}),
    },
  };
}

export function decodeBase64Utf8(b64: string): string | undefined {
  try {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      const code = bin.charCodeAt(i);
      if (code === 0) return undefined;
      bytes[i] = code;
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

export function parseLeaseSpec(raw: unknown): { readonly spec?: LeaseSpec; readonly error?: string } {
  if (raw === undefined) return {};
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: 'procedureInput.lease must be an object with resourceScope and paths.' };
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.resourceScope !== 'string' || obj.resourceScope.trim().length === 0) {
    return { error: 'procedureInput.lease.resourceScope must be a non-empty string.' };
  }
  if (!Array.isArray(obj.paths) || obj.paths.length === 0 || obj.paths.some((p) => typeof p !== 'string')) {
    return { error: 'procedureInput.lease.paths must be a non-empty array of strings.' };
  }
  let mode: 'exclusive' | 'symbol-write' | undefined;
  if (obj.mode !== undefined) {
    if (obj.mode !== 'exclusive' && obj.mode !== 'symbol-write') {
      return { error: 'procedureInput.lease.mode must be "exclusive" or "symbol-write" when provided.' };
    }
    mode = obj.mode;
  }
  const effectiveMode: LeaseMode = mode ?? 'exclusive';
  const normalizedPaths: string[] = [];
  try {
    for (const p of obj.paths as readonly string[]) {
      normalizedPaths.push(
        effectiveMode === 'symbol-write' ? normalizeLeaseTarget(p, 'symbol-write') : normalizeLeasePath(p)
      );
    }
  } catch (err) {
    if (errorCodeOf(err) === CODE_INVALID_LEASE_PATH || err instanceof Error) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
    throw err;
  }
  let ttlMs: number | undefined;
  if (obj.ttlMs !== undefined) {
    if (typeof obj.ttlMs !== 'number' || !Number.isInteger(obj.ttlMs) || obj.ttlMs < 1_000) {
      return { error: 'procedureInput.lease.ttlMs must be an integer >= 1000 when provided.' };
    }
    ttlMs = obj.ttlMs;
  }
  return {
    spec: {
      resourceScope: obj.resourceScope.trim(),
      paths: normalizedPaths,
      ...(mode !== undefined ? { mode } : {}),
      ...(ttlMs !== undefined ? { ttlMs } : {}),
    },
  };
}

/**
 * The prompt note that hands a task's `outputSchema` to the CLI agent. The agent has no structured
 * response channel, so it is asked to end its final reply with one JSON value (a fenced block is
 * fine), which `structuredOutputOf` then reads back.
 */
export function outputSchemaNote(schema: unknown): string {
  return (
    'Output format: end your final reply with one JSON value that matches this JSON Schema, ' +
    `in a \`\`\`json fenced block or as the whole reply, with nothing after it:\n${JSON.stringify(schema)}`
  );
}

/**
 * The JSON value a CLI agent's final reply ends with: the whole reply when it is JSON (a single
 * fenced block included), else the last fenced block that parses. Undefined when there is none.
 */
export function structuredOutputOf(text: string | undefined): { readonly value: unknown } | undefined {
  if (text === undefined) return undefined;
  const parse = (candidate: string): { readonly value: unknown } | undefined => {
    try {
      return { value: JSON.parse(candidate) as unknown };
    } catch {
      return undefined;
    }
  };
  const whole = text.trim();
  if (whole.length === 0) return undefined;
  const direct = parse(whole);
  if (direct !== undefined) return direct;
  const blocks = [...whole.matchAll(FENCED_BLOCK)].map((m) => m[1]!.trim());
  for (let i = blocks.length - 1; i >= 0; i--) {
    const found = parse(blocks[i]!);
    if (found !== undefined) return found;
  }
  return undefined;
}
