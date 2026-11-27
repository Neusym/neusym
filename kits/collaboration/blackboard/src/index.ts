import {
  BLACKBOARD_ACQUIRE_TOOL,
  BLACKBOARD_CONTRACT,
  BLACKBOARD_CONTRACT_LIST_TOOL,
  BLACKBOARD_CONTRACT_PUBLISH_TOOL,
  BLACKBOARD_EVENTS,
  BLACKBOARD_LIST_TOOL,
  BLACKBOARD_NOTE_LIST_TOOL,
  BLACKBOARD_NOTE_PUT_TOOL,
  BLACKBOARD_PORT,
  BLACKBOARD_RELEASE_TOOL,
  CODE_BLACKBOARD_NOTE_LIMIT,
  CODE_CONTRACT_FROZEN,
  CODE_INVALID_LEASE_PATH,
  CODE_RESOURCE_LOCK_CONFLICT,
  EVENT_BLACKBOARD_CHANGED,
  EVENT_BLACKBOARD_CONTRACT_CHANGED,
  leasePathsOverlap,
  leaseTargetsConflict,
  normalizeLeasePath,
  normalizeLeaseTarget,
  parseLeaseTarget,
  type AcquireLeaseInput,
  type AcquireLeaseResult,
  type BlackboardChangedAction,
  type BlackboardChangedPayload,
  type BlackboardContractAction,
  type BlackboardContractChangedPayload,
  type BlackboardContractRecord,
  type BlackboardNoteKind,
  type BlackboardNoteRecord,
  type BlackboardPort,
  type LeaseMode,
  type ListContractsFilter,
  type ListLeasesFilter,
  type ListNotesFilter,
  type PathLease,
  type PublishContractInput,
  type PutNoteInput,
} from '@nsym/contract-blackboard';
import { SECRETS_CONTRACT, SECRETS_PORT, type SecretsPort } from '@nsym/contract-secrets';
import {
  EVENT_TASK_CHANGED,
  TASKS_CONTRACT,
  TASKS_EVENTS,
  TASKS_PORT,
  isTerminalTaskStatus,
  type TaskChangedPayload,
  type TasksPort,
} from '@nsym/contract-tasks';
import { TOOLS_CONTRACT, TOOLS_PORT, type ToolsPort } from '@nsym/contract-tools';
import {
  sha256Hex,
  stableHash,
  stableJson,
  type KitDefinition,
  type KitManifest,
  type RuntimeContext,
  type WriteOp,
} from '@nsym/sdk';
import kitManifestJson from '../kit.json' with { type: 'json' };

const LOCKS_COLLECTION = 'blackboard_locks';
const LEASES_COLLECTION = 'blackboard_leases';
const CONTRACTS_COLLECTION = 'blackboard_contracts';
const NOTES_COLLECTION = 'blackboard_notes';

const MIN_LEASE_TTL_MS = 1_000;
const DEFAULT_MAX_LEASE_TTL_MS = 1_800_000;
const DEFAULT_LEASE_TTL_MS = 300_000;
const MAX_LEASES_PER_SCOPE = 256;
const MAX_PATHS_PER_LEASE = 64;
const MAX_NOTES_PER_SCOPE = 256;
const MAX_NOTE_BYTES = 16_384;
const MAX_CONTRACT_BYTES = 32_768;
const DEFAULT_MAX_CAS_RETRIES = 32;
const DEFAULT_LIST_LIMIT = 200;
const MAX_LIST_LIMIT = 1_000;
const VALID_NOTE_KINDS: ReadonlySet<string> = new Set(['symbol_map', 'constraint', 'interface_spec', 'discovery']);

interface StoredLeaseDoc extends PathLease {
  readonly tenantId: string;
}

interface StoredContractDoc extends BlackboardContractRecord {
  readonly tenantId: string;
}

interface StoredNoteDoc extends BlackboardNoteRecord {
  readonly tenantId: string;
}

interface LockDoc {
  readonly resourceScope: string;
  readonly leases: readonly PathLease[];
}

export interface BlackboardKitConfig {
  maxLeaseTtlMs?: number;
  defaultLeaseTtlMs?: number;
  maxCasRetries?: number;
}

function isCasConflict(err: unknown): boolean {
  return (err as { code?: unknown } | null | undefined)?.code === 'CAS_CONFLICT';
}

async function casRetryDelay(attempt: number, seed: string): Promise<void> {
  const capMs = Math.min(150, 25 * Math.pow(1.5, Math.min(attempt, 6)));
  const bucket = parseInt(stableHash([seed, attempt]).slice(0, 8), 16) / 0x1_0000_0000;
  const delayMs = 2 + Math.floor(bucket * Math.max(1, capMs - 1));
  await new Promise<void>((resolve) => {
    setTimeout(resolve, delayMs);
  });
}

function codedError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

function lockDocId(resourceScope: string): string {
  return `lock_${stableHash([resourceScope])}`;
}

function contractDocId(resourceScope: string, contractKey: string): string {
  return `ctr_${stableHash([resourceScope, contractKey])}`;
}

function noteDocId(resourceScope: string, key: string): string {
  return `note_${stableHash([resourceScope, key])}`;
}

function effectiveModeOf(lease: Pick<PathLease, 'mode'>): LeaseMode {
  return lease.mode ?? 'exclusive';
}

function toPublicLease(doc: PathLease | StoredLeaseDoc): PathLease {
  return {
    id: doc.id,
    resourceScope: doc.resourceScope,
    holderRunId: doc.holderRunId,
    ...(doc.holderTaskId !== undefined ? { holderTaskId: doc.holderTaskId } : {}),
    paths: [...doc.paths],
    ...(doc.mode !== undefined ? { mode: doc.mode } : {}),
    acquiredAtMs: doc.acquiredAtMs,
    expiresAtMs: doc.expiresAtMs,
  };
}

function toStoredLease(tenantId: string, lease: PathLease): Record<string, unknown> {
  return {
    ...toPublicLease(lease),
    tenantId,
  };
}

function toPublicContract(doc: BlackboardContractRecord | StoredContractDoc): BlackboardContractRecord {
  return {
    id: doc.id,
    resourceScope: doc.resourceScope,
    contractKey: doc.contractKey,
    boundPaths: [...doc.boundPaths],
    summary: doc.summary,
    schemaOrSignature: doc.schemaOrSignature,
    frozen: doc.frozen,
    status: doc.status,
    version: doc.version,
    sha256: doc.sha256,
    authorKind: doc.authorKind,
    ...(doc.authorActorId !== undefined ? { authorActorId: doc.authorActorId } : {}),
    ...(doc.invalidationReason !== undefined ? { invalidationReason: doc.invalidationReason } : {}),
    updatedAtMs: doc.updatedAtMs,
  };
}

function toPublicNote(doc: BlackboardNoteRecord | StoredNoteDoc): BlackboardNoteRecord {
  return {
    id: doc.id,
    resourceScope: doc.resourceScope,
    key: doc.key,
    kind: doc.kind,
    data: doc.data,
    ...(doc.authorRunId !== undefined ? { authorRunId: doc.authorRunId } : {}),
    ...(doc.authorTaskId !== undefined ? { authorTaskId: doc.authorTaskId } : {}),
    ...(doc.authorActorId !== undefined ? { authorActorId: doc.authorActorId } : {}),
    createdAtMs: doc.createdAtMs,
    updatedAtMs: doc.updatedAtMs,
    ...(doc.expiresAtMs !== undefined ? { expiresAtMs: doc.expiresAtMs } : {}),
  };
}

function parseLeaseMode(raw: unknown): LeaseMode {
  if (raw === undefined) return 'exclusive';
  if (raw === 'exclusive' || raw === 'shared-read' || raw === 'symbol-write') return raw;
  throw codedError(
    CODE_INVALID_LEASE_PATH,
    `Invalid lease mode "${String(raw)}": expected "exclusive", "shared-read", or "symbol-write".`
  );
}

function normalizeAndDedupeTargets(rawPaths: readonly string[], mode: LeaseMode): string[] {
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

function mergeNormalizedPaths(existingGroups: readonly (readonly string[])[], added: readonly string[]): string[] {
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

function leaseConflictsWithRequest(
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

function leaseSameRunOverlaps(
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

function holdsLease(ctx: RuntimeContext, lease: PathLease): boolean {
  if (ctx.runId !== undefined) return lease.holderRunId === ctx.runId;
  return ctx.taskId !== undefined && lease.holderTaskId !== undefined && lease.holderTaskId === ctx.taskId;
}

function makeChangedPayload(lease: PathLease, action: BlackboardChangedAction): BlackboardChangedPayload {
  return {
    resourceScope: lease.resourceScope,
    holderRunId: lease.holderRunId,
    ...(lease.holderTaskId !== undefined ? { holderTaskId: lease.holderTaskId } : {}),
    leaseId: lease.id,
    action,
  };
}

function makeContractChangedPayload(
  contract: BlackboardContractRecord,
  action: BlackboardContractAction
): BlackboardContractChangedPayload {
  return {
    resourceScope: contract.resourceScope,
    contractKey: contract.contractKey,
    version: contract.version,
    sha256: contract.sha256,
    action,
  };
}

function redactRecordDeep(
  value: unknown,
  redactFn: ((text: string) => string) | undefined
): unknown {
  if (!redactFn) return value;
  if (typeof value === 'string') return redactFn(value);
  if (Array.isArray(value)) return value.map((item) => redactRecordDeep(item, redactFn));
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactRecordDeep(v, redactFn);
    }
    return out;
  }
  return value;
}

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

export const blackboardKit: KitDefinition = {
  manifest: kitManifestJson as unknown as KitManifest,
  contracts: {
    ports: [BLACKBOARD_CONTRACT, TASKS_CONTRACT, TOOLS_CONTRACT, SECRETS_CONTRACT],
    events: [...BLACKBOARD_EVENTS, ...TASKS_EVENTS],
  },
  create(handles, rawConfig) {
    const config = (rawConfig ?? {}) as BlackboardKitConfig;
    const maxLeaseTtlMs = config.maxLeaseTtlMs ?? DEFAULT_MAX_LEASE_TTL_MS;
    const defaultLeaseTtlMs = Math.min(config.defaultLeaseTtlMs ?? DEFAULT_LEASE_TTL_MS, maxLeaseTtlMs);
    const maxCasRetries = config.maxCasRetries ?? DEFAULT_MAX_CAS_RETRIES;
    if (!Number.isInteger(maxLeaseTtlMs) || maxLeaseTtlMs < MIN_LEASE_TTL_MS) {
      throw new Error(`blackboard.maxLeaseTtlMs must be an integer >= ${MIN_LEASE_TTL_MS}.`);
    }
    if (!Number.isInteger(defaultLeaseTtlMs) || defaultLeaseTtlMs < MIN_LEASE_TTL_MS) {
      throw new Error(`blackboard.defaultLeaseTtlMs must be an integer >= ${MIN_LEASE_TTL_MS}.`);
    }
    if (!Number.isInteger(maxCasRetries) || maxCasRetries < 1) {
      throw new Error('blackboard.maxCasRetries must be an integer >= 1.');
    }

    const tasks = handles.requirePort<TasksPort>(TASKS_PORT);

    function getRedactor(ctx: RuntimeContext): ((text: string) => string) | undefined {
      const secrets = handles.getPort<SecretsPort>(SECRETS_PORT);
      return secrets ? (t: string) => secrets.redactText(ctx, t) : undefined;
    }

    function resolveTtlMs(ttlMs: number | undefined): number {
      const value = ttlMs ?? defaultLeaseTtlMs;
      if (typeof value !== 'number' || !Number.isFinite(value) || value < MIN_LEASE_TTL_MS || value > maxLeaseTtlMs) {
        throw codedError(
          'INVALID_LEASE_TTL',
          `Lease ttlMs must be between ${MIN_LEASE_TTL_MS} and ${maxLeaseTtlMs} ms (got ${String(value)}).`
        );
      }
      return Math.floor(value);
    }

    async function resolveHolderTaskId(ctx: RuntimeContext, holderRunId: string): Promise<string | undefined> {
      try {
        const run = await tasks.getRun(ctx, holderRunId);
        if (run?.taskId) return run.taskId;
      } catch {
        // Ignore if run lookup fails for synthetic run ids; fall back to ctx.taskId below.
      }
      return holderRunId === ctx.runId ? ctx.taskId : undefined;
    }

    async function releaseLeaseInternal(
      ctx: RuntimeContext,
      leaseId: string,
      ignoreRunOwnership: boolean
    ): Promise<boolean> {
      if (typeof leaseId !== 'string' || leaseId.trim().length === 0) {
        return false;
      }
      const store = handles.storeFor(ctx);
      const leaseDoc = await store.get<StoredLeaseDoc>(LEASES_COLLECTION, leaseId);
      if (!leaseDoc) return false;
      const targetLease = toPublicLease(leaseDoc.data);
      if (!ignoreRunOwnership && !holdsLease(ctx, targetLease)) {
        return false;
      }

      const scope = targetLease.resourceScope;
      const lockId = lockDocId(scope);

      for (let attempt = 0; attempt < maxCasRetries; attempt++) {
        const now = ctx.nowMs();
        const lockDoc = await store.get<LockDoc>(LOCKS_COLLECTION, lockId);
        const existingLeases = lockDoc ? lockDoc.data.leases.map(toPublicLease) : [];

        let foundLive = false;
        const remaining: PathLease[] = [];
        const expiredIds: string[] = [];

        for (const l of existingLeases) {
          if (l.id === leaseId) {
            if (l.expiresAtMs > now) foundLive = true;
            continue;
          }
          if (l.expiresAtMs <= now) {
            expiredIds.push(l.id);
          } else {
            remaining.push(l);
          }
        }

        const wasLive = foundLive || (lockDoc === undefined && targetLease.expiresAtMs > now);

        const writes: WriteOp[] = [];
        if (lockDoc) {
          writes.push({
            kind: 'put',
            collection: LOCKS_COLLECTION,
            id: lockId,
            data: { resourceScope: scope, leases: remaining },
            expectedVersion: lockDoc.version,
          });
        }
        writes.push({
          kind: 'delete',
          collection: LEASES_COLLECTION,
          id: leaseId,
        });
        for (const expiredId of expiredIds) {
          writes.push({
            kind: 'delete',
            collection: LEASES_COLLECTION,
            id: expiredId,
          });
        }

        try {
          await store.commit({
            writes,
            ...(wasLive
              ? {
                  events: [
                    {
                      type: EVENT_BLACKBOARD_CHANGED,
                      source: kitManifestJson.id,
                      traceId: ctx.traceId,
                      payload: makeChangedPayload(targetLease, 'released'),
                    },
                  ],
                }
              : {}),
          });
          return wasLive;
        } catch (err) {
          if (isCasConflict(err) && attempt + 1 < maxCasRetries) {
            await casRetryDelay(attempt, `${ctx.runId ?? ctx.taskId ?? ctx.traceId}:${lockId}`);
            continue;
          }
          throw err;
        }
      }

      return false;
    }

    async function findFrozenContractConflicts(
      ctx: RuntimeContext,
      resourceScope: string,
      requestedTargets: readonly string[]
    ): Promise<readonly string[]> {
      const store = handles.storeFor(ctx);
      const docs = await store.query<StoredContractDoc>(CONTRACTS_COLLECTION, {
        index: 'by_scope',
        values: [resourceScope],
        limit: MAX_LIST_LIMIT,
      });
      const blockedKeys: string[] = [];
      for (const doc of docs) {
        const ctr = doc.data;
        if (ctr.status !== 'active' || !ctr.frozen) continue;
        let overlaps = false;
        for (const reqTarget of requestedTargets) {
          const reqPath = parseLeaseTarget(reqTarget).path;
          for (const boundPath of ctr.boundPaths) {
            if (leasePathsOverlap(reqPath, boundPath)) {
              overlaps = true;
              break;
            }
          }
          if (overlaps) break;
        }
        if (overlaps) {
          blockedKeys.push(ctr.contractKey);
        }
      }
      return blockedKeys.sort();
    }

    const blackboardPort: BlackboardPort = {
      async acquireLease(ctx: RuntimeContext, input: AcquireLeaseInput): Promise<AcquireLeaseResult> {
        if (typeof input?.resourceScope !== 'string' || input.resourceScope.trim().length === 0) {
          throw codedError('INVALID_RESOURCE_SCOPE', 'resourceScope must be a non-empty string.');
        }
        const resourceScope = input.resourceScope.trim();
        const holderRunId = (input.holderRunId ?? ctx.runId)?.trim();
        if (!holderRunId) {
          throw codedError('HOLDER_RUN_REQUIRED', 'acquireLease requires input.holderRunId or ctx.runId.');
        }

        const mode = parseLeaseMode(input.mode);
        const normalizedPaths = normalizeAndDedupeTargets(input.paths, mode);
        const ttlMs = resolveTtlMs(input.ttlMs);

        // Enforce frozen contracts for write leases unless allowFrozenContract === true
        if ((mode === 'exclusive' || mode === 'symbol-write') && input.allowFrozenContract !== true) {
          const frozenKeys = await findFrozenContractConflicts(ctx, resourceScope, normalizedPaths);
          if (frozenKeys.length > 0) {
            return {
              ok: false,
              code: CODE_CONTRACT_FROZEN,
              conflictsWith: [],
              frozenContractKeys: frozenKeys,
            };
          }
        }

        const holderTaskId = await resolveHolderTaskId(ctx, holderRunId);
        const store = handles.storeFor(ctx);
        const lockId = lockDocId(resourceScope);

        for (let attempt = 0; attempt < maxCasRetries; attempt++) {
          const now = ctx.nowMs();
          const lockDoc = await store.get<LockDoc>(LOCKS_COLLECTION, lockId);
          const expectedVersion = lockDoc ? lockDoc.version : 0;
          const existing = lockDoc ? lockDoc.data.leases.map(toPublicLease) : [];

          const live: PathLease[] = [];
          const expiredIds: string[] = [];
          for (const l of existing) {
            if (l.expiresAtMs <= now) {
              expiredIds.push(l.id);
            } else {
              live.push(l);
            }
          }

          // Check conflicts against other runs using mode-aware conflict matrix.
          const conflicts: PathLease[] = [];
          for (const l of live) {
            if (l.holderRunId !== holderRunId && leaseConflictsWithRequest(l, normalizedPaths, mode)) {
              conflicts.push(l);
            }
          }
          if (conflicts.length > 0) {
            return {
              ok: false,
              code: CODE_RESOURCE_LOCK_CONFLICT,
              conflictsWith: conflicts,
            };
          }

          // Check whether the same run already holds overlapping lease(s) of the same mode to extend.
          const sameRunOverlapping: PathLease[] = [];
          const unchangedLive: PathLease[] = [];
          for (const l of live) {
            if (l.holderRunId === holderRunId && leaseSameRunOverlaps(l, normalizedPaths, mode)) {
              sameRunOverlapping.push(l);
            } else {
              unchangedLive.push(l);
            }
          }

          let resultingLease: PathLease;
          let action: BlackboardChangedAction;
          const absorbedIds: string[] = [];

          if (sameRunOverlapping.length > 0) {
            const primary = sameRunOverlapping[0]!;
            const mergedPaths = mergeNormalizedPaths(
              sameRunOverlapping.map((l) => l.paths),
              normalizedPaths
            );
            const maxExistingExpiry = sameRunOverlapping.reduce(
              (acc, l) => Math.max(acc, l.expiresAtMs),
              primary.expiresAtMs
            );
            const effectiveTaskId = holderTaskId ?? primary.holderTaskId;
            resultingLease = {
              id: primary.id,
              resourceScope,
              holderRunId,
              ...(effectiveTaskId !== undefined ? { holderTaskId: effectiveTaskId } : {}),
              paths: mergedPaths,
              ...(input.mode !== undefined || primary.mode !== undefined ? { mode } : {}),
              acquiredAtMs: primary.acquiredAtMs,
              expiresAtMs: Math.max(maxExistingExpiry, now + ttlMs),
            };
            action = 'renewed';
            for (let i = 1; i < sameRunOverlapping.length; i++) {
              absorbedIds.push(sameRunOverlapping[i]!.id);
            }
          } else {
            if (live.length >= MAX_LEASES_PER_SCOPE) {
              throw codedError(
                'MAX_LEASES_PER_SCOPE_EXCEEDED',
                `Resource scope "${resourceScope}" already holds the maximum of ${MAX_LEASES_PER_SCOPE} live leases.`
              );
            }
            resultingLease = {
              id: ctx.nextId('lease'),
              resourceScope,
              holderRunId,
              ...(holderTaskId !== undefined ? { holderTaskId } : {}),
              paths: normalizedPaths,
              ...(input.mode !== undefined ? { mode } : {}),
              acquiredAtMs: now,
              expiresAtMs: now + ttlMs,
            };
            action = 'acquired';
          }

          const nextLeases = [...unchangedLive, resultingLease];
          const writes: WriteOp[] = [
            {
              kind: 'put',
              collection: LOCKS_COLLECTION,
              id: lockId,
              data: { resourceScope, leases: nextLeases },
              expectedVersion,
            },
            {
              kind: 'put',
              collection: LEASES_COLLECTION,
              id: resultingLease.id,
              data: toStoredLease(ctx.tenantId, resultingLease),
            },
          ];
          for (const dropId of [...expiredIds, ...absorbedIds]) {
            writes.push({
              kind: 'delete',
              collection: LEASES_COLLECTION,
              id: dropId,
            });
          }

          try {
            await store.commit({
              writes,
              events: [
                {
                  type: EVENT_BLACKBOARD_CHANGED,
                  source: kitManifestJson.id,
                  traceId: ctx.traceId,
                  payload: makeChangedPayload(resultingLease, action),
                },
              ],
            });
            return { ok: true, lease: resultingLease };
          } catch (err) {
            if (isCasConflict(err) && attempt + 1 < maxCasRetries) {
              await casRetryDelay(attempt, `${ctx.runId ?? ctx.taskId ?? ctx.traceId}:${lockId}`);
              continue;
            }
            throw err;
          }
        }

        throw codedError('CAS_CONFLICT', `Unable to acquire lease on scope "${resourceScope}" after ${maxCasRetries} retries.`);
      },

      async renewLease(ctx: RuntimeContext, leaseId: string, ttlMs?: number): Promise<PathLease | undefined> {
        if (typeof leaseId !== 'string' || leaseId.trim().length === 0) {
          return undefined;
        }
        const effectiveTtl = resolveTtlMs(ttlMs);
        const store = handles.storeFor(ctx);
        const leaseDoc = await store.get<StoredLeaseDoc>(LEASES_COLLECTION, leaseId);
        if (!leaseDoc) return undefined;

        const storedLease = toPublicLease(leaseDoc.data);
        if (!holdsLease(ctx, storedLease)) {
          return undefined;
        }
        if (storedLease.expiresAtMs <= ctx.nowMs()) {
          return undefined;
        }

        const scope = storedLease.resourceScope;
        const lockId = lockDocId(scope);

        for (let attempt = 0; attempt < maxCasRetries; attempt++) {
          const now = ctx.nowMs();
          const lockDoc = await store.get<LockDoc>(LOCKS_COLLECTION, lockId);
          if (!lockDoc) return undefined;

          let target: PathLease | undefined;
          const remaining: PathLease[] = [];
          const expiredIds: string[] = [];

          for (const raw of lockDoc.data.leases) {
            const l = toPublicLease(raw);
            if (l.expiresAtMs <= now) {
              expiredIds.push(l.id);
              continue;
            }
            if (l.id === leaseId) {
              target = l;
            } else {
              remaining.push(l);
            }
          }

          if (!target) return undefined;
          if (!holdsLease(ctx, target)) return undefined;

          const renewed: PathLease = {
            ...target,
            expiresAtMs: now + effectiveTtl,
          };
          const writes: WriteOp[] = [
            {
              kind: 'put',
              collection: LOCKS_COLLECTION,
              id: lockId,
              data: { resourceScope: scope, leases: [...remaining, renewed] },
              expectedVersion: lockDoc.version,
            },
            {
              kind: 'put',
              collection: LEASES_COLLECTION,
              id: renewed.id,
              data: toStoredLease(ctx.tenantId, renewed),
            },
          ];
          for (const expiredId of expiredIds) {
            writes.push({
              kind: 'delete',
              collection: LEASES_COLLECTION,
              id: expiredId,
            });
          }

          try {
            await store.commit({
              writes,
              events: [
                {
                  type: EVENT_BLACKBOARD_CHANGED,
                  source: kitManifestJson.id,
                  traceId: ctx.traceId,
                  payload: makeChangedPayload(renewed, 'renewed'),
                },
              ],
            });
            return renewed;
          } catch (err) {
            if (isCasConflict(err) && attempt + 1 < maxCasRetries) {
              await casRetryDelay(attempt, `${ctx.runId ?? ctx.taskId ?? ctx.traceId}:${lockId}`);
              continue;
            }
            throw err;
          }
        }

        return undefined;
      },

      async releaseLease(ctx: RuntimeContext, leaseId: string): Promise<boolean> {
        return releaseLeaseInternal(ctx, leaseId, false);
      },

      async listLeases(ctx: RuntimeContext, filter: ListLeasesFilter): Promise<readonly PathLease[]> {
        const requestedLimit = filter?.limit ?? DEFAULT_LIST_LIMIT;
        if (!Number.isInteger(requestedLimit) || requestedLimit < 1 || requestedLimit > MAX_LIST_LIMIT) {
          throw codedError(
            'INVALID_LIST_LIMIT',
            `listLeases limit must be an integer between 1 and ${MAX_LIST_LIMIT}.`
          );
        }

        const store = handles.storeFor(ctx);
        const now = ctx.nowMs();
        const index =
          filter?.holderTaskId !== undefined
            ? { index: 'by_task', values: [filter.holderTaskId] as const }
            : filter?.resourceScope !== undefined
              ? { index: 'by_scope', values: [filter.resourceScope] as const }
              : { index: 'by_tenant', values: [ctx.tenantId] as const };

        const results: PathLease[] = [];
        let afterId: string | undefined;
        const pageSize = Math.min(Math.max(requestedLimit, 64), 256);

        for (;;) {
          const docs = await store.query<StoredLeaseDoc>(LEASES_COLLECTION, {
            index: index.index,
            values: index.values,
            ...(afterId !== undefined ? { afterId } : {}),
            limit: pageSize,
          });
          if (docs.length === 0) break;

          for (const doc of docs) {
            const lease = toPublicLease(doc.data);
            if (lease.expiresAtMs <= now) continue;
            if (filter?.holderTaskId !== undefined && lease.holderTaskId !== filter.holderTaskId) continue;
            if (filter?.resourceScope !== undefined && lease.resourceScope !== filter.resourceScope) continue;
            results.push(lease);
            if (results.length >= requestedLimit) return results;
          }

          if (docs.length < pageSize) break;
          afterId = docs[docs.length - 1]!.id;
        }

        return results;
      },

      async publishContract(ctx: RuntimeContext, input: PublishContractInput): Promise<BlackboardContractRecord> {
        if (typeof input?.resourceScope !== 'string' || input.resourceScope.trim().length === 0) {
          throw codedError('INVALID_RESOURCE_SCOPE', 'resourceScope must be a non-empty string.');
        }
        if (typeof input?.contractKey !== 'string' || input.contractKey.trim().length === 0) {
          throw codedError('INVALID_CONTRACT_KEY', 'contractKey must be a non-empty string.');
        }
        if (!Array.isArray(input?.boundPaths) || input.boundPaths.length === 0) {
          throw codedError(CODE_INVALID_LEASE_PATH, 'boundPaths must be a non-empty array of paths.');
        }
        if (typeof input?.summary !== 'string' || input.summary.trim().length === 0) {
          throw codedError('INVALID_CONTRACT_SUMMARY', 'summary must be a non-empty string.');
        }
        if (!input?.schemaOrSignature || typeof input.schemaOrSignature !== 'object' || Array.isArray(input.schemaOrSignature)) {
          throw codedError('INVALID_CONTRACT_SCHEMA', 'schemaOrSignature must be a plain object.');
        }

        const resourceScope = input.resourceScope.trim();
        const contractKey = input.contractKey.trim();
        const boundPaths = [...new Set(input.boundPaths.map((p) => normalizeLeasePath(p)))];
        const redactor = getRedactor(ctx);
        const safeSummary = redactor ? redactor(input.summary.trim()) : input.summary.trim();
        const safeSchema = redactRecordDeep(
          JSON.parse(JSON.stringify(input.schemaOrSignature)),
          redactor
        ) as Readonly<Record<string, unknown>>;

        const serializedSize = utf8ByteLength(stableJson({ summary: safeSummary, schemaOrSignature: safeSchema }));
        if (serializedSize > MAX_CONTRACT_BYTES) {
          throw codedError(
            'CONTRACT_TOO_LARGE',
            `Blackboard contract "${contractKey}" exceeds max size of ${MAX_CONTRACT_BYTES} bytes.`
          );
        }

        const store = handles.storeFor(ctx);
        const id = contractDocId(resourceScope, contractKey);
        const existingDoc = await store.get<StoredContractDoc>(CONTRACTS_COLLECTION, id);
        const authorKind = input.authorKind ?? (ctx.runId ? 'agent' : 'system');
        if (existingDoc && existingDoc.data.status === 'active' && existingDoc.data.frozen) {
          if (existingDoc.data.authorKind === 'system' && authorKind !== 'system') {
            throw codedError(
              CODE_CONTRACT_FROZEN,
              `Contract "${contractKey}" on scope "${resourceScope}" is system-frozen and cannot be revised by an agent.`
            );
          }
          if (input.allowRevision !== true) {
            throw codedError(
              CODE_CONTRACT_FROZEN,
              `Contract "${contractKey}" on scope "${resourceScope}" is frozen; pass allowRevision: true to revise.`
            );
          }
        }

        const nextVersion = existingDoc ? existingDoc.data.version + 1 : 1;
        const action: BlackboardContractAction = existingDoc ? 'revised' : 'published';
        const sha256 = sha256Hex(stableJson({ resourceScope, contractKey, boundPaths, summary: safeSummary, schemaOrSignature: safeSchema }));
        const record: BlackboardContractRecord = {
          id,
          resourceScope,
          contractKey,
          boundPaths,
          summary: safeSummary,
          schemaOrSignature: safeSchema,
          frozen: input.freeze !== false,
          status: 'active',
          version: nextVersion,
          sha256,
          authorKind,
          ...(ctx.actorId !== undefined ? { authorActorId: ctx.actorId } : {}),
          updatedAtMs: ctx.nowMs(),
        };

        await store.commit({
          writes: [
            {
              kind: 'put',
              collection: CONTRACTS_COLLECTION,
              id,
              data: { ...record, tenantId: ctx.tenantId },
              expectedVersion: existingDoc ? existingDoc.version : 0,
            },
          ],
          events: [
            {
              type: EVENT_BLACKBOARD_CONTRACT_CHANGED,
              source: kitManifestJson.id,
              traceId: ctx.traceId,
              payload: makeContractChangedPayload(record, action),
            },
          ],
        });
        return record;
      },

      async listContracts(ctx: RuntimeContext, filter?: ListContractsFilter): Promise<readonly BlackboardContractRecord[]> {
        const requestedLimit = filter?.limit ?? DEFAULT_LIST_LIMIT;
        if (!Number.isInteger(requestedLimit) || requestedLimit < 1 || requestedLimit > MAX_LIST_LIMIT) {
          throw codedError('INVALID_LIST_LIMIT', `listContracts limit must be between 1 and ${MAX_LIST_LIMIT}.`);
        }
        const store = handles.storeFor(ctx);
        const index =
          filter?.contractKey !== undefined
            ? { index: 'by_key', values: [filter.contractKey] as const }
            : filter?.resourceScope !== undefined
              ? { index: 'by_scope', values: [filter.resourceScope] as const }
              : { index: 'by_tenant', values: [ctx.tenantId] as const };

        const docs = await store.query<StoredContractDoc>(CONTRACTS_COLLECTION, {
          index: index.index,
          values: index.values,
          limit: MAX_LIST_LIMIT,
        });
        const out: BlackboardContractRecord[] = [];
        for (const doc of docs) {
          const ctr = toPublicContract(doc.data);
          if (filter?.resourceScope !== undefined && ctr.resourceScope !== filter.resourceScope) continue;
          if (filter?.contractKey !== undefined && ctr.contractKey !== filter.contractKey) continue;
          if (!filter?.includeInvalidated && ctr.status !== 'active') continue;
          if (filter?.frozenOnly && !ctr.frozen) continue;
          out.push(ctr);
          if (out.length >= requestedLimit) break;
        }
        return out;
      },

      async invalidateContract(
        ctx: RuntimeContext,
        resourceScope: string,
        contractKey: string,
        reason: string
      ): Promise<BlackboardContractRecord | undefined> {
        const scope = resourceScope.trim();
        const key = contractKey.trim();
        if (!scope || !key) return undefined;
        const store = handles.storeFor(ctx);
        const id = contractDocId(scope, key);
        const existingDoc = await store.get<StoredContractDoc>(CONTRACTS_COLLECTION, id);
        if (!existingDoc) return undefined;

        const redactor = getRedactor(ctx);
        const safeReason = redactor ? redactor(reason.trim() || 'invalidated') : (reason.trim() || 'invalidated');
        const nextVersion = existingDoc.data.version + 1;
        const updated: BlackboardContractRecord = {
          ...toPublicContract(existingDoc.data),
          frozen: false,
          status: 'invalidated',
          version: nextVersion,
          invalidationReason: safeReason,
          updatedAtMs: ctx.nowMs(),
        };

        await store.commit({
          writes: [
            {
              kind: 'put',
              collection: CONTRACTS_COLLECTION,
              id,
              data: { ...updated, tenantId: ctx.tenantId },
              expectedVersion: existingDoc.version,
            },
          ],
          events: [
            {
              type: EVENT_BLACKBOARD_CONTRACT_CHANGED,
              source: kitManifestJson.id,
              traceId: ctx.traceId,
              payload: makeContractChangedPayload(updated, 'invalidated'),
            },
          ],
        });
        return updated;
      },

      async putNote(ctx: RuntimeContext, input: PutNoteInput): Promise<BlackboardNoteRecord> {
        if (typeof input?.resourceScope !== 'string' || input.resourceScope.trim().length === 0) {
          throw codedError('INVALID_RESOURCE_SCOPE', 'resourceScope must be a non-empty string.');
        }
        if (typeof input?.key !== 'string' || input.key.trim().length === 0) {
          throw codedError('INVALID_NOTE_KEY', 'note key must be a non-empty string.');
        }
        if (!VALID_NOTE_KINDS.has(input?.kind)) {
          throw codedError('INVALID_NOTE_KIND', `Invalid blackboard note kind "${String(input?.kind)}".`);
        }
        if (!input?.data || typeof input.data !== 'object' || Array.isArray(input.data)) {
          throw codedError('INVALID_NOTE_DATA', 'note data must be a plain object.');
        }

        const resourceScope = input.resourceScope.trim();
        const key = input.key.trim();
        const redactor = getRedactor(ctx);
        const safeData = redactRecordDeep(JSON.parse(JSON.stringify(input.data)), redactor) as Readonly<
          Record<string, unknown>
        >;
        const byteSize = utf8ByteLength(JSON.stringify(safeData));
        if (byteSize > MAX_NOTE_BYTES) {
          throw codedError(
            CODE_BLACKBOARD_NOTE_LIMIT,
            `Blackboard note "${key}" exceeds max size of ${MAX_NOTE_BYTES} bytes (got ${byteSize}).`
          );
        }

        const store = handles.storeFor(ctx);
        const now = ctx.nowMs();
        const id = noteDocId(resourceScope, key);
        const existingDoc = await store.get<StoredNoteDoc>(NOTES_COLLECTION, id);

        if (!existingDoc) {
          const scopeDocs = await store.query<StoredNoteDoc>(NOTES_COLLECTION, {
            index: 'by_scope',
            values: [resourceScope],
            limit: MAX_NOTES_PER_SCOPE + 1,
          });
          const liveCount = scopeDocs.filter((d) => d.data.expiresAtMs === undefined || d.data.expiresAtMs > now).length;
          if (liveCount >= MAX_NOTES_PER_SCOPE) {
            throw codedError(
              CODE_BLACKBOARD_NOTE_LIMIT,
              `Resource scope "${resourceScope}" reached maximum of ${MAX_NOTES_PER_SCOPE} discovery notes.`
            );
          }
        }

        let expiresAtMs: number | undefined;
        if (input.ttlMs !== undefined) {
          if (typeof input.ttlMs !== 'number' || !Number.isFinite(input.ttlMs) || input.ttlMs < MIN_LEASE_TTL_MS) {
            throw codedError('INVALID_NOTE_TTL', `Note ttlMs must be >= ${MIN_LEASE_TTL_MS} ms.`);
          }
          expiresAtMs = now + Math.floor(input.ttlMs);
        }

        const record: BlackboardNoteRecord = {
          id,
          resourceScope,
          key,
          kind: input.kind,
          data: safeData,
          ...(ctx.runId !== undefined ? { authorRunId: ctx.runId } : {}),
          ...(ctx.taskId !== undefined ? { authorTaskId: ctx.taskId } : {}),
          ...(ctx.actorId !== undefined ? { authorActorId: ctx.actorId } : {}),
          createdAtMs: existingDoc ? existingDoc.data.createdAtMs : now,
          updatedAtMs: now,
          ...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
        };

        await store.commit({
          writes: [
            {
              kind: 'put',
              collection: NOTES_COLLECTION,
              id,
              data: { ...record, tenantId: ctx.tenantId },
              expectedVersion: existingDoc ? existingDoc.version : 0,
            },
          ],
        });
        return record;
      },

      async listNotes(ctx: RuntimeContext, filter?: ListNotesFilter): Promise<readonly BlackboardNoteRecord[]> {
        const requestedLimit = filter?.limit ?? DEFAULT_LIST_LIMIT;
        if (!Number.isInteger(requestedLimit) || requestedLimit < 1 || requestedLimit > MAX_LIST_LIMIT) {
          throw codedError('INVALID_LIST_LIMIT', `listNotes limit must be between 1 and ${MAX_LIST_LIMIT}.`);
        }
        const store = handles.storeFor(ctx);
        const now = ctx.nowMs();
        const index =
          filter?.resourceScope !== undefined
            ? { index: 'by_scope', values: [filter.resourceScope] as const }
            : filter?.kind !== undefined
              ? { index: 'by_kind', values: [filter.kind] as const }
              : { index: 'by_tenant', values: [ctx.tenantId] as const };

        const docs = await store.query<StoredNoteDoc>(NOTES_COLLECTION, {
          index: index.index,
          values: index.values,
          limit: MAX_LIST_LIMIT,
        });
        const out: BlackboardNoteRecord[] = [];
        for (const doc of docs) {
          const note = toPublicNote(doc.data);
          if (note.expiresAtMs !== undefined && note.expiresAtMs <= now) continue;
          if (filter?.resourceScope !== undefined && note.resourceScope !== filter.resourceScope) continue;
          if (filter?.kind !== undefined && note.kind !== filter.kind) continue;
          out.push(note);
          if (out.length >= requestedLimit) break;
        }
        return out;
      },
    };

    return {
      ports: {
        [BLACKBOARD_PORT]: blackboardPort,
      },
      async start() {
        const tools = handles.getPort<ToolsPort>(TOOLS_PORT);
        if (!tools) return;

        if (!tools.getTool(BLACKBOARD_ACQUIRE_TOOL)) {
          tools.registerTool({
            name: BLACKBOARD_ACQUIRE_TOOL,
            description: 'Acquire or extend a path or symbol lease on a resource scope.',
            effect: 'read',
            inputSchema: {
              type: 'object',
              required: ['resourceScope', 'paths'],
              additionalProperties: false,
              properties: {
                resourceScope: { type: 'string', minLength: 1 },
                paths: { type: 'array' },
                mode: { type: 'string', enum: ['exclusive', 'shared-read', 'symbol-write'] },
                ttlMs: { type: 'integer', minimum: MIN_LEASE_TTL_MS, maximum: maxLeaseTtlMs },
              },
            },
            async execute(args, env) {
              if ((env.ctx.mode ?? 'live') !== 'live') {
                return {
                  untrusted: false,
                  data: { status: 'skipped', reason: 'Lease acquisition is skipped outside live mode.' },
                };
              }
              const rawPaths = args.paths;
              if (!Array.isArray(rawPaths) || rawPaths.length === 0 || !rawPaths.every((p) => typeof p === 'string')) {
                throw codedError(CODE_INVALID_LEASE_PATH, 'paths must be a non-empty array of strings.');
              }
              const res = await blackboardPort.acquireLease(env.ctx, {
                resourceScope: args.resourceScope as string,
                paths: rawPaths as string[],
                ...(args.mode !== undefined ? { mode: args.mode as LeaseMode } : {}),
                ...(typeof args.ttlMs === 'number' ? { ttlMs: args.ttlMs } : {}),
              });
              return {
                untrusted: false,
                data: res.ok
                  ? { ok: true, lease: res.lease }
                  : {
                      ok: false,
                      code: res.code,
                      conflictsWith: res.conflictsWith,
                      ...(res.frozenContractKeys !== undefined ? { frozenContractKeys: res.frozenContractKeys } : {}),
                    },
              };
            },
          });
        }

        if (!tools.getTool(BLACKBOARD_RELEASE_TOOL)) {
          tools.registerTool({
            name: BLACKBOARD_RELEASE_TOOL,
            description: 'Release a path lease held by the current run.',
            effect: 'read',
            inputSchema: {
              type: 'object',
              required: ['leaseId'],
              additionalProperties: false,
              properties: {
                leaseId: { type: 'string', minLength: 1 },
              },
            },
            async execute(args, env) {
              if ((env.ctx.mode ?? 'live') !== 'live') {
                return {
                  untrusted: false,
                  data: { status: 'skipped', reason: 'Lease release is skipped outside live mode.' },
                };
              }
              const released = await blackboardPort.releaseLease(env.ctx, args.leaseId as string);
              return {
                untrusted: false,
                data: { released, leaseId: args.leaseId as string },
              };
            },
          });
        }

        if (!tools.getTool(BLACKBOARD_LIST_TOOL)) {
          tools.registerTool({
            name: BLACKBOARD_LIST_TOOL,
            description: 'List active path leases by scope or task.',
            effect: 'read',
            inputSchema: {
              type: 'object',
              additionalProperties: false,
              properties: {
                resourceScope: { type: 'string', minLength: 1 },
                holderTaskId: { type: 'string', minLength: 1 },
                limit: { type: 'integer', minimum: 1, maximum: MAX_LIST_LIMIT },
              },
            },
            async execute(args, env) {
              const leases = await blackboardPort.listLeases(env.ctx, {
                ...(typeof args.resourceScope === 'string' ? { resourceScope: args.resourceScope } : {}),
                ...(typeof args.holderTaskId === 'string' ? { holderTaskId: args.holderTaskId } : {}),
                ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
              });
              return {
                untrusted: false,
                data: { leases },
              };
            },
          });
        }

        if (!tools.getTool(BLACKBOARD_CONTRACT_PUBLISH_TOOL)) {
          tools.registerTool({
            name: BLACKBOARD_CONTRACT_PUBLISH_TOOL,
            description: 'Publish or revise a shared interface contract on a blackboard scope.',
            effect: 'draft',
            inputSchema: {
              type: 'object',
              required: ['resourceScope', 'contractKey', 'boundPaths', 'summary', 'schemaOrSignature'],
              additionalProperties: false,
              properties: {
                resourceScope: { type: 'string', minLength: 1 },
                contractKey: { type: 'string', minLength: 1 },
                boundPaths: { type: 'array' },
                summary: { type: 'string', minLength: 1 },
                schemaOrSignature: { type: 'object' },
                freeze: { type: 'boolean' },
                allowRevision: { type: 'boolean' },
              },
            },
            async execute(args, env) {
              const boundPaths = args.boundPaths;
              if (!Array.isArray(boundPaths) || boundPaths.length === 0 || !boundPaths.every((p) => typeof p === 'string')) {
                throw codedError(CODE_INVALID_LEASE_PATH, 'boundPaths must be a non-empty array of strings.');
              }
              const contract = await blackboardPort.publishContract(env.ctx, {
                resourceScope: args.resourceScope as string,
                contractKey: args.contractKey as string,
                boundPaths: boundPaths as string[],
                summary: args.summary as string,
                schemaOrSignature: args.schemaOrSignature as Readonly<Record<string, unknown>>,
                ...(typeof args.freeze === 'boolean' ? { freeze: args.freeze } : {}),
                ...(typeof args.allowRevision === 'boolean' ? { allowRevision: args.allowRevision } : {}),
                authorKind: 'agent',
              });
              return {
                untrusted: true,
                data: { contract },
              };
            },
          });
        }

        if (!tools.getTool(BLACKBOARD_CONTRACT_LIST_TOOL)) {
          tools.registerTool({
            name: BLACKBOARD_CONTRACT_LIST_TOOL,
            description: 'List active interface contracts for a blackboard scope.',
            effect: 'read',
            inputSchema: {
              type: 'object',
              additionalProperties: false,
              properties: {
                resourceScope: { type: 'string', minLength: 1 },
                contractKey: { type: 'string', minLength: 1 },
                frozenOnly: { type: 'boolean' },
                limit: { type: 'integer', minimum: 1, maximum: MAX_LIST_LIMIT },
              },
            },
            async execute(args, env) {
              const contracts = await blackboardPort.listContracts(env.ctx, {
                ...(typeof args.resourceScope === 'string' ? { resourceScope: args.resourceScope } : {}),
                ...(typeof args.contractKey === 'string' ? { contractKey: args.contractKey } : {}),
                ...(typeof args.frozenOnly === 'boolean' ? { frozenOnly: args.frozenOnly } : {}),
                ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
              });
              const allSystemFrozen = contracts.length > 0 && contracts.every((c) => c.authorKind === 'system' && c.frozen);
              return {
                untrusted: !allSystemFrozen,
                data: { contracts },
              };
            },
          });
        }

        if (!tools.getTool(BLACKBOARD_NOTE_PUT_TOOL)) {
          tools.registerTool({
            name: BLACKBOARD_NOTE_PUT_TOOL,
            description: 'Store a bounded shared discovery note on a blackboard scope.',
            effect: 'draft',
            inputSchema: {
              type: 'object',
              required: ['resourceScope', 'key', 'kind', 'data'],
              additionalProperties: false,
              properties: {
                resourceScope: { type: 'string', minLength: 1 },
                key: { type: 'string', minLength: 1 },
                kind: { type: 'string', enum: ['symbol_map', 'constraint', 'interface_spec', 'discovery'] },
                data: { type: 'object' },
                ttlMs: { type: 'integer', minimum: MIN_LEASE_TTL_MS },
              },
            },
            async execute(args, env) {
              const note = await blackboardPort.putNote(env.ctx, {
                resourceScope: args.resourceScope as string,
                key: args.key as string,
                kind: args.kind as BlackboardNoteKind,
                data: args.data as Readonly<Record<string, unknown>>,
                ...(typeof args.ttlMs === 'number' ? { ttlMs: args.ttlMs } : {}),
              });
              return {
                untrusted: true,
                data: { note },
              };
            },
          });
        }

        if (!tools.getTool(BLACKBOARD_NOTE_LIST_TOOL)) {
          tools.registerTool({
            name: BLACKBOARD_NOTE_LIST_TOOL,
            description: 'List shared discovery notes on a blackboard scope.',
            effect: 'read',
            inputSchema: {
              type: 'object',
              additionalProperties: false,
              properties: {
                resourceScope: { type: 'string', minLength: 1 },
                kind: { type: 'string', enum: ['symbol_map', 'constraint', 'interface_spec', 'discovery'] },
                limit: { type: 'integer', minimum: 1, maximum: MAX_LIST_LIMIT },
              },
            },
            async execute(args, env) {
              const notes = await blackboardPort.listNotes(env.ctx, {
                ...(typeof args.resourceScope === 'string' ? { resourceScope: args.resourceScope } : {}),
                ...(typeof args.kind === 'string' ? { kind: args.kind as BlackboardNoteKind } : {}),
                ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
              });
              return {
                untrusted: true,
                data: { notes },
              };
            },
          });
        }
      },
      events: {
        [EVENT_TASK_CHANGED]: async (ev, ctx) => {
          const payload = (ev.payload ?? {}) as Partial<TaskChangedPayload>;
          if (typeof payload.taskId !== 'string' || !payload.status || !isTerminalTaskStatus(payload.status)) {
            return;
          }
          try {
            const store = handles.storeFor(ctx);
            let afterId: string | undefined;
            for (;;) {
              const docs = await store.query<StoredLeaseDoc>(LEASES_COLLECTION, {
                index: 'by_task',
                values: [payload.taskId],
                ...(afterId !== undefined ? { afterId } : {}),
                limit: 100,
              });
              if (docs.length === 0) break;
              for (const doc of docs) {
                try {
                  await releaseLeaseInternal(ctx, doc.id, true);
                } catch {
                  // Tolerate conflicts and never throw from task.changed cleanup.
                }
              }
              if (docs.length < 100) break;
              afterId = docs[docs.length - 1]!.id;
            }
          } catch {
            // Never throw on task.changed cleanup.
          }
        },
      },
    };
  },
};

export function createBlackboardKit(): KitDefinition {
  return blackboardKit;
}

export default blackboardKit;
