import {
  CODE_INVALID_LEASE_PATH,
  leasePathsOverlap,
  leaseTargetsConflict,
  normalizeLeaseTarget,
  parseLeaseTarget,
  type LeaseMode,
  type PathLease,
} from '@neusym/contract-blackboard';
import type { RuntimeContext } from '@neusym/sdk';
import { MAX_PATHS_PER_LEASE } from './constants.js';
import { codedError } from './helpers.js';

export function effectiveModeOf(lease: Pick<PathLease, 'mode'>): LeaseMode {
  return lease.mode ?? 'exclusive';
}

export function parseLeaseMode(raw: unknown): LeaseMode {
  if (raw === undefined) return 'exclusive';
  if (raw === 'exclusive' || raw === 'shared-read' || raw === 'symbol-write') return raw;
  throw codedError(
    CODE_INVALID_LEASE_PATH,
    `Invalid lease mode "${String(raw)}": expected "exclusive", "shared-read", or "symbol-write".`
  );
}

export function normalizeAndDedupeTargets(rawPaths: readonly string[], mode: LeaseMode): string[] {
  if (!Array.isArray(rawPaths) || rawPaths.length === 0) {
    throw codedError(CODE_INVALID_LEASE_PATH, 'At least one lease path is required.');
  }
  if (rawPaths.length > MAX_PATHS_PER_LEASE) {
    throw codedError(
      CODE_INVALID_LEASE_PATH,
      `Lease requests at most ${MAX_PATHS_PER_LEASE} paths (got ${rawPaths.length}).`
    );
  }
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of rawPaths) {
    const norm = normalizeLeaseTarget(raw, mode);
    if (norm === '') {
      return [''];
    }
    if (!seen.has(norm)) {
      seen.add(norm);
      normalized.push(norm);
    }
  }
  return normalized;
}

export function mergeNormalizedPaths(existingGroups: readonly (readonly string[])[], added: readonly string[]): string[] {
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const group of [...existingGroups, added]) {
    for (const p of group) {
      if (p === '') return [''];
      if (!seen.has(p)) {
        seen.add(p);
        merged.push(p);
      }
    }
  }
  if (merged.length > MAX_PATHS_PER_LEASE) {
    throw codedError(
      CODE_INVALID_LEASE_PATH,
      `Merged lease exceeds maximum of ${MAX_PATHS_PER_LEASE} paths (got ${merged.length}).`
    );
  }
  return merged;
}

export function leaseConflictsWithRequest(
  existing: PathLease,
  requestedTargets: readonly string[],
  requestedMode: LeaseMode
): boolean {
  const existingMode = effectiveModeOf(existing);
  for (const a of existing.paths) {
    for (const b of requestedTargets) {
      if (leaseTargetsConflict(a, existingMode, b, requestedMode)) return true;
    }
  }
  return false;
}

export function leaseSameRunOverlaps(
  existing: PathLease,
  requestedTargets: readonly string[],
  requestedMode: LeaseMode
): boolean {
  if (effectiveModeOf(existing) !== requestedMode) return false;
  for (const a of existing.paths) {
    const pa = parseLeaseTarget(a);
    for (const b of requestedTargets) {
      const pb = parseLeaseTarget(b);
      if (requestedMode === 'symbol-write') {
        if (pa.path === pb.path && pa.symbol === pb.symbol) return true;
      } else if (leasePathsOverlap(pa.path, pb.path)) {
        return true;
      }
    }
  }
  return false;
}

export function holdsLease(ctx: RuntimeContext, lease: PathLease): boolean {
  if (ctx.runId !== undefined) return lease.holderRunId === ctx.runId;
  return ctx.taskId !== undefined && lease.holderTaskId !== undefined && lease.holderTaskId === ctx.taskId;
}
