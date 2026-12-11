import {
  CODE_BLACKBOARD_NOTE_LIMIT,
  CODE_CONTRACT_FROZEN,
  CODE_INVALID_LEASE_PATH,
  CODE_RESOURCE_LOCK_CONFLICT,
  EVENT_BLACKBOARD_CHANGED,
  EVENT_BLACKBOARD_CONTRACT_CHANGED,
  normalizeLeasePath,
  type AcquireLeaseInput,
  type AcquireLeaseResult,
  type BlackboardChangedAction,
  type BlackboardContractAction,
  type BlackboardContractRecord,
  type BlackboardNoteRecord,
  type BlackboardPort,
  type ListContractsFilter,
  type ListLeasesFilter,
  type ListNotesFilter,
  type PathLease,
  type PublishContractInput,
  type PutNoteInput,
} from '@neusym/contract-blackboard';
import { sha256Hex, stableJson, type RuntimeContext, type WriteOp } from '@neusym/sdk';
import kitManifestJson from '../kit.json' with { type: 'json' };
import {
  CONTRACTS_COLLECTION,
  DEFAULT_LIST_LIMIT,
  LEASES_COLLECTION,
  LOCKS_COLLECTION,
  MAX_CONTRACT_BYTES,
  MAX_LEASES_PER_SCOPE,
  MAX_LIST_LIMIT,
  MAX_NOTE_BYTES,
  MAX_NOTES_PER_SCOPE,
  MIN_LEASE_TTL_MS,
  NOTES_COLLECTION,
  VALID_NOTE_KINDS,
} from './constants.js';
import { findFrozenContractConflicts, foreignWriteLeasesOn } from './contracts.js';
import { clearWaitEdgesForRun, evaluateConflictOrDeadlock } from './deadlock-and-sync.js';
import {
  casRetryDelay,
  codedError,
  contractDocId,
  fencingCounterOf,
  isCasConflict,
  lockDocData,
  lockDocId,
  makeChangedPayload,
  makeContractChangedPayload,
  noteDocId,
  redactRecordDeep,
  toPublicContract,
  toPublicLease,
  toPublicNote,
  toStoredLease,
  utf8ByteLength,
} from './helpers.js';
import {
  holdsLease,
  leaseConflictsWithRequest,
  leaseSameRunOverlaps,
  mergeNormalizedPaths,
  normalizeAndDedupeTargets,
  parseLeaseMode,
} from './lease-rules.js';
import { releaseLeaseInternal } from './leases.js';
import { getRedactor, resolveHolderTaskId, resolveTtlMs } from './lookups.js';
import type { BlackboardRuntime, LockDoc, StoredContractDoc, StoredLeaseDoc, StoredNoteDoc } from './types.js';

export function createBlackboardPort(rt: BlackboardRuntime): BlackboardPort {
  const { handles, maxCasRetries } = rt;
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
      const ttlMs = resolveTtlMs(rt, input.ttlMs);
      const checksFrozen = (mode === 'exclusive' || mode === 'symbol-write') && input.allowFrozenContract !== true;

      const holderTaskId = await resolveHolderTaskId(rt, ctx, holderRunId);
      const store = handles.storeFor(ctx);
      const lockId = lockDocId(resourceScope);

      for (let attempt = 0; attempt < maxCasRetries; attempt++) {
        const now = ctx.nowMs();
        const lockDoc = await store.get<LockDoc>(LOCKS_COLLECTION, lockId);
        const expectedVersion = lockDoc ? lockDoc.version : 0;

        // Enforce frozen contracts for write leases unless allowFrozenContract === true. Checked on
        // every attempt: a freeze commits through this scope's lock doc, so a freeze that lands
        // while this attempt runs fails its commit and the retry sees the contract.
        if (checksFrozen) {
          const frozenKeys = await findFrozenContractConflicts(rt, ctx, resourceScope, normalizedPaths);
          if (frozenKeys.length > 0) {
            return {
              ok: false,
              code: CODE_CONTRACT_FROZEN,
              conflictsWith: [],
              frozenContractKeys: frozenKeys,
            };
          }
        }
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
          return evaluateConflictOrDeadlock(rt, ctx, holderRunId, resourceScope, conflicts);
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
        let fencingCounter = fencingCounterOf(lockDoc?.data);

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
          // Extending a lease keeps its token; a lease from before tokens gets one now.
          if (primary.fencingToken === 0) fencingCounter++;
          resultingLease = {
            id: primary.id,
            resourceScope,
            holderRunId,
            ...(effectiveTaskId !== undefined ? { holderTaskId: effectiveTaskId } : {}),
            paths: mergedPaths,
            ...(input.mode !== undefined || primary.mode !== undefined ? { mode } : {}),
            acquiredAtMs: primary.acquiredAtMs,
            expiresAtMs: Math.max(maxExistingExpiry, now + ttlMs),
            fencingToken: primary.fencingToken === 0 ? fencingCounter : primary.fencingToken,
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
          fencingCounter++;
          resultingLease = {
            id: ctx.nextId('lease'),
            resourceScope,
            holderRunId,
            ...(holderTaskId !== undefined ? { holderTaskId } : {}),
            paths: normalizedPaths,
            ...(input.mode !== undefined ? { mode } : {}),
            acquiredAtMs: now,
            expiresAtMs: now + ttlMs,
            fencingToken: fencingCounter,
          };
          action = 'acquired';
        }

        const nextLeases = [...unchangedLive, resultingLease];
        const writes: WriteOp[] = [
          {
            kind: 'put',
            collection: LOCKS_COLLECTION,
            id: lockId,
            data: lockDocData(resourceScope, nextLeases, fencingCounter),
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
          await clearWaitEdgesForRun(rt, ctx, holderRunId);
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
      const effectiveTtl = resolveTtlMs(rt, ttlMs);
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
            data: lockDocData(scope, [...remaining, renewed], fencingCounterOf(lockDoc.data)),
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
      return releaseLeaseInternal(rt, ctx, leaseId, false);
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
      const redactor = getRedactor(rt, ctx);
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
      const lockId = lockDocId(resourceScope);
      const authorKind = input.authorKind ?? (ctx.runId ? 'agent' : 'system');
      const frozen = input.freeze !== false;
      const sha256 = sha256Hex(stableJson({ resourceScope, contractKey, boundPaths, summary: safeSummary, schemaOrSignature: safeSchema }));

      for (let attempt = 0; attempt < maxCasRetries; attempt++) {
        const existingDoc = await store.get<StoredContractDoc>(CONTRACTS_COLLECTION, id);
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
        const record: BlackboardContractRecord = {
          id,
          resourceScope,
          contractKey,
          boundPaths,
          summary: safeSummary,
          schemaOrSignature: safeSchema,
          frozen,
          status: 'active',
          version: nextVersion,
          sha256,
          authorKind,
          ...(ctx.actorId !== undefined ? { authorActorId: ctx.actorId } : {}),
          ...(input.tainted === true ? { tainted: true } : {}),
          updatedAtMs: ctx.nowMs(),
        };
        const writes: WriteOp[] = [
          {
            kind: 'put',
            collection: CONTRACTS_COLLECTION,
            id,
            data: { ...record, tenantId: ctx.tenantId },
            expectedVersion: existingDoc ? existingDoc.version : 0,
          },
        ];
        if (frozen) {
          // A freeze and a write lease on the same paths are decided one at a time: the freeze
          // commits through the scope's lock doc, which every acquire also writes. Another run's
          // live write lease on the bound paths refuses the freeze (the caller's own leases do not:
          // the publisher may freeze what it is writing).
          const lockDoc = await store.get<LockDoc>(LOCKS_COLLECTION, lockId);
          const writers = foreignWriteLeasesOn(ctx, lockDoc?.data.leases ?? [], boundPaths, ctx.nowMs());
          if (writers.length > 0) {
            const holders = [...new Set(writers.map((l) => l.holderRunId))].sort().join(', ');
            throw codedError(
              CODE_RESOURCE_LOCK_CONFLICT,
              `Contract "${contractKey}" on scope "${resourceScope}" cannot be frozen while run(s) ${holders} hold write leases on its bound paths; freeze it once they release them.`
            );
          }
          writes.push({
            kind: 'put',
            collection: LOCKS_COLLECTION,
            id: lockId,
            data: lockDocData(resourceScope, lockDoc?.data.leases ?? [], fencingCounterOf(lockDoc?.data)),
            expectedVersion: lockDoc ? lockDoc.version : 0,
          });
        }

        try {
          await store.commit({
            writes,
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
        } catch (err) {
          if (isCasConflict(err) && attempt + 1 < maxCasRetries) {
            await casRetryDelay(attempt, `${ctx.runId ?? ctx.taskId ?? ctx.traceId}:${id}`);
            continue;
          }
          throw err;
        }
      }
      throw codedError(
        'CAS_CONFLICT',
        `Unable to publish contract "${contractKey}" on scope "${resourceScope}" after ${maxCasRetries} retries.`
      );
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
      const redactor = getRedactor(rt, ctx);
      const safeReason = redactor ? redactor(reason.trim() || 'invalidated') : (reason.trim() || 'invalidated');

      for (let attempt = 0; attempt < maxCasRetries; attempt++) {
        const existingDoc = await store.get<StoredContractDoc>(CONTRACTS_COLLECTION, id);
        if (!existingDoc) return undefined;
        // Like a revision, an agent (a call made inside a run) cannot undo what the system fixed.
        if (existingDoc.data.authorKind === 'system' && ctx.runId !== undefined) {
          throw codedError(
            CODE_CONTRACT_FROZEN,
            `Contract "${key}" on scope "${scope}" was published by the system and cannot be invalidated by an agent.`
          );
        }
        const updated: BlackboardContractRecord = {
          ...toPublicContract(existingDoc.data),
          frozen: false,
          status: 'invalidated',
          version: existingDoc.data.version + 1,
          invalidationReason: safeReason,
          updatedAtMs: ctx.nowMs(),
        };
        try {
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
        } catch (err) {
          if (isCasConflict(err) && attempt + 1 < maxCasRetries) {
            await casRetryDelay(attempt, `${ctx.runId ?? ctx.taskId ?? ctx.traceId}:${id}`);
            continue;
          }
          throw err;
        }
      }
      throw codedError('CAS_CONFLICT', `Unable to invalidate contract "${key}" on scope "${scope}" after ${maxCasRetries} retries.`);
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
      const redactor = getRedactor(rt, ctx);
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
      const id = noteDocId(resourceScope, key);
      // A concurrent write of the same note retries on the newer version (last writer wins).
      for (let attempt = 0; ; attempt++) {
        const now = ctx.nowMs();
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

        try {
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
        } catch (err) {
          if (isCasConflict(err) && attempt + 1 < maxCasRetries) {
            await casRetryDelay(attempt, `${ctx.runId ?? ctx.taskId ?? ctx.traceId}:${id}`);
            continue;
          }
          throw err;
        }
      }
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
  return blackboardPort;
}
