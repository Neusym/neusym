import {
  BLACKBOARD_ACQUIRE_TOOL,
  BLACKBOARD_CONTRACT,
  BLACKBOARD_EVENTS,
  BLACKBOARD_LIST_TOOL,
  BLACKBOARD_PORT,
  BLACKBOARD_RELEASE_TOOL,
  CODE_INVALID_LEASE_PATH,
  CODE_RESOURCE_LOCK_CONFLICT,
  EVENT_BLACKBOARD_CHANGED,
  leasePathsOverlap,
  normalizeLeasePath,
  type AcquireLeaseInput,
  type AcquireLeaseResult,
  type BlackboardChangedAction,
  type BlackboardChangedPayload,
  type BlackboardPort,
  type ListLeasesFilter,
  type PathLease,
} from '@nsym/contract-blackboard';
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
  stableHash,
  type KitDefinition,
  type KitManifest,
  type RuntimeContext,
  type WriteOp,
} from '@nsym/sdk';
import kitManifestJson from '../kit.json' with { type: 'json' };

const LOCKS_COLLECTION = 'blackboard_locks';
const LEASES_COLLECTION = 'blackboard_leases';

const MIN_LEASE_TTL_MS = 1_000;
const DEFAULT_MAX_LEASE_TTL_MS = 1_800_000;
const DEFAULT_LEASE_TTL_MS = 300_000;
const MAX_LEASES_PER_SCOPE = 256;
const MAX_PATHS_PER_LEASE = 64;
const DEFAULT_MAX_CAS_RETRIES = 32;
const DEFAULT_LIST_LIMIT = 200;
const MAX_LIST_LIMIT = 1_000;

interface StoredLeaseDoc extends PathLease {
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

function toPublicLease(doc: PathLease | StoredLeaseDoc): PathLease {
  return {
    id: doc.id,
    resourceScope: doc.resourceScope,
    holderRunId: doc.holderRunId,
    ...(doc.holderTaskId !== undefined ? { holderTaskId: doc.holderTaskId } : {}),
    paths: [...doc.paths],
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

function normalizeAndDedupePaths(rawPaths: readonly string[]): string[] {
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
    const norm = normalizeLeasePath(raw);
    if (norm === '') {
      // Whole-scope path covers every other path in the lease.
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

function leaseOverlapsPaths(lease: PathLease, requested: readonly string[]): boolean {
  for (const a of lease.paths) {
    for (const b of requested) {
      if (leasePathsOverlap(a, b)) return true;
    }
  }
  return false;
}

/**
 * Whether `ctx` holds `lease`, so may renew or release it. A run is known by its run id. A caller
 * without one (a host acting for a task, a tool called outside a run) is known only by its task id,
 * and only for a lease that records that task; a caller with neither holds no lease. The task-end
 * cleanup releases without this check.
 */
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

export const blackboardKit: KitDefinition = {
  manifest: kitManifestJson as unknown as KitManifest,
  contracts: {
    ports: [BLACKBOARD_CONTRACT, TASKS_CONTRACT, TOOLS_CONTRACT],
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

        // If the lease was only in blackboard_leases (e.g. already dropped from lockDoc), check live status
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

        const normalizedPaths = normalizeAndDedupePaths(input.paths);
        const ttlMs = resolveTtlMs(input.ttlMs);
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

          // Check conflicts against other runs first.
          const conflicts: PathLease[] = [];
          for (const l of live) {
            if (l.holderRunId !== holderRunId && leaseOverlapsPaths(l, normalizedPaths)) {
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

          // Check whether the same run already holds overlapping lease(s) to extend.
          const sameRunOverlapping: PathLease[] = [];
          const unchangedLive: PathLease[] = [];
          for (const l of live) {
            if (l.holderRunId === holderRunId && leaseOverlapsPaths(l, normalizedPaths)) {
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
            description: 'Acquire or extend a path lease on a resource scope.',
            effect: 'read',
            inputSchema: {
              type: 'object',
              required: ['resourceScope', 'paths'],
              additionalProperties: false,
              properties: {
                resourceScope: { type: 'string', minLength: 1 },
                paths: { type: 'array' },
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
                ...(typeof args.ttlMs === 'number' ? { ttlMs: args.ttlMs } : {}),
              });
              return {
                untrusted: false,
                data: res.ok
                  ? { ok: true, lease: res.lease }
                  : { ok: false, code: res.code, conflictsWith: res.conflictsWith },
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
