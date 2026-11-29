import {
  AUDIT_CONTRACT,
  AUDIT_PORT,
  type AnchorWitnessOptions,
  type AuditAnchor,
  type AuditChainVerification,
  type AuditEntry,
  type AuditPort,
  type AuditWitnessRecord,
  type ListAuditEntriesFilter,
  type VerifyChainOptions,
} from '@nsym/contract-audit';
import { BLOBS_CONTRACT, BLOBS_PORT, type BlobsKitPort } from '@nsym/contract-blobs';
import { NOTIFIER_CONTRACT, NOTIFIER_PORT, type NotifierKitPort } from '@nsym/contract-notifier';
import { SECRETS_CONTRACT, SECRETS_PORT, type SecretsPort } from '@nsym/contract-secrets';
import {
  StoreError,
  hmacSha256Hex,
  sha256Hex,
  stableJson,
  type KitDefinition,
  type KitManifest,
  type RuntimeContext,
  type StoredEvent,
} from '@nsym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const AUDIT_LEDGER_KIT: KitManifest = kitJson as KitManifest;

const ENTRIES_COLLECTION = 'audit_entries' as const;
const HEAD_COLLECTION = 'audit_head' as const;
const HEAD_DOC_ID = 'head' as const;
const GENESIS_HASH = 'GENESIS' as const;
const MAX_CAS_RETRIES = 6;

/** Safe metadata fields retained in every audit entry regardless of capture ceiling. */
const SAFE_SUMMARY_KEYS = [
  'point',
  'decision',
  'code',
  'decidedBy',
  'authorityKit',
  'toolName',
  'effect',
  'status',
  'declassified',
  'grantId',
  'policyVersion',
  'version',
  'goalId',
  'goalRevision',
  'revision',
  'opKey',
  'previousStatus',
  'taskId',
  'runId',
  'haltCode',
  'scopeId',
  'enabled',
  'modelId',
  'inputTokens',
  'outputTokens',
  'costUsd',
  'usedTokens',
  'usedCostUsd',
  'kind',
  'ref',
  'outcome',
  'approvalId',
  'paramsHash',
  'bindingHash',
  'releaseId',
  'state',
  'evalRunId',
  'passRate',
  'passAllRate',
  'regressed',
] as const;

interface AuditHead {
  readonly lastSeq: number;
  readonly lastHash: string;
  readonly lastEventSeq: number;
  readonly updatedAt: string;
}

function isCasConflict(err: unknown): boolean {
  return err instanceof StoreError && err.code === 'CAS_CONFLICT';
}

function entryDocId(eventId: string): string {
  return `audit_${eventId}`;
}

function summarizePayload(payload: unknown): {
  summary: Readonly<Record<string, unknown>>;
  policyVersion?: string;
} {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { summary: {} };
  }
  const src = payload as Record<string, unknown>;
  const summary: Record<string, unknown> = {};
  for (const key of SAFE_SUMMARY_KEYS) {
    const val = src[key];
    if (
      val !== undefined &&
      (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean')
    ) {
      summary[key] = val;
    }
  }
  const policyVersion = typeof src.policyVersion === 'string' ? src.policyVersion : undefined;
  return { summary, ...(policyVersion !== undefined ? { policyVersion } : {}) };
}

/** HMAC-SHA256 under the chain key when one is configured (review #95), else plain SHA-256. */
function computeEntryHash(
  hashAlgorithm: string,
  entry: Omit<AuditEntry, 'hash'>,
  chainKey?: string
): string {
  const digest = (text: string): string => (chainKey !== undefined ? hmacSha256Hex(chainKey, text) : sha256Hex(text));
  return digest(
    stableJson({
      alg: chainKey !== undefined ? 'hmac-sha256' : hashAlgorithm,
      seq: entry.seq,
      tenantId: entry.tenantId,
      eventId: entry.eventId,
      eventSeq: entry.eventSeq,
      eventType: entry.eventType,
      source: entry.source,
      actorId: entry.actorId,
      taskId: entry.taskId,
      runId: entry.runId,
      traceId: entry.traceId,
      policyVersion: entry.policyVersion,
      payloadSummary: entry.payloadSummary,
      prevHash: entry.prevHash,
      recordedAt: entry.recordedAt,
    })
  );
}

export const auditLedgerKit: KitDefinition = {
  manifest: AUDIT_LEDGER_KIT,
  contracts: {
    ports: [AUDIT_CONTRACT, BLOBS_CONTRACT, NOTIFIER_CONTRACT, SECRETS_CONTRACT],
  },
  create(handles, config) {
    const hashAlgorithm = config.hashAlgorithm as string;
    const chainKeyTarget = config.chainKeyTarget as string | undefined;
    const witnessEveryNEntries = Math.max(0, Math.floor((config.witnessEveryNEntries as number | undefined) ?? 0));
    const witnessRetentionDays = Math.max(0, Math.floor((config.witnessRetentionDays as number | undefined) ?? 0));

    /**
     * review #95: the key the chain is computed under, leased from secrets@1 (never stored with the
     * ledger), or undefined for an unkeyed chain. With a target configured, a missing key is an
     * error: the ledger never silently falls back to an unkeyed chain.
     */
    const chainKeyFor = async (ctx: RuntimeContext): Promise<string | undefined> => {
      if (chainKeyTarget === undefined) return undefined;
      const secrets = handles.getPort<SecretsPort>(SECRETS_PORT);
      if (!secrets) {
        throw new Error(`audit-ledger chainKeyTarget "${chainKeyTarget}" needs secrets@1, which is not bound.`);
      }
      return (await secrets.leaseForTarget(ctx, chainKeyTarget)).secretValue;
    };

    const auditPort: AuditPort = {
      async listEntries(
        ctx: RuntimeContext,
        filter?: ListAuditEntriesFilter
      ): Promise<readonly AuditEntry[]> {
        const store = handles.storeFor(ctx);
        const docs =
          filter?.taskId !== undefined
            ? await store.query<AuditEntry>(ENTRIES_COLLECTION, {
                index: 'by_task',
                values: [filter.taskId],
              })
            : await store.query<AuditEntry>(ENTRIES_COLLECTION, {
                index: 'by_tenant',
                values: [ctx.tenantId],
              });

        const sorted = docs
          .map((d) => d.data)
          .filter((e) => {
            if (filter?.taskId !== undefined && e.taskId !== filter.taskId) return false;
            if (filter?.eventType !== undefined && e.eventType !== filter.eventType) return false;
            return true;
          })
          .sort((a, b) => a.seq - b.seq);

        return filter?.limit !== undefined ? sorted.slice(0, Math.max(0, filter.limit)) : sorted;
      },

      async getEntry(ctx: RuntimeContext, seq: number): Promise<AuditEntry | undefined> {
        const docs = await handles
          .storeFor(ctx)
          .query<AuditEntry>(ENTRIES_COLLECTION, { index: 'by_seq', values: [seq], limit: 1 });
        return docs[0]?.data;
      },

      async verifyChain(ctx: RuntimeContext, options?: VerifyChainOptions): Promise<AuditChainVerification> {
        const store = handles.storeFor(ctx);
        const entries = await auditPort.listEntries(ctx);
        const headDoc = await store.get<AuditHead>(HEAD_COLLECTION, HEAD_DOC_ID);
        const chainKey = await chainKeyFor(ctx);
        let expectedPrevHash: string = GENESIS_HASH;
        let expectedSeq = 1;

        for (const entry of entries) {
          if (entry.seq !== expectedSeq) {
            return {
              valid: false,
              count: entries.length,
              brokenAtSeq: entry.seq,
              reason: `Sequence gap: expected seq ${expectedSeq}, found ${entry.seq}.`,
            };
          }
          if (entry.prevHash !== expectedPrevHash) {
            return {
              valid: false,
              count: entries.length,
              brokenAtSeq: entry.seq,
              reason: `Broken chain link at seq ${entry.seq}: prevHash mismatch.`,
            };
          }
          const { hash, ...withoutHash } = entry;
          const expectedHash = computeEntryHash(hashAlgorithm, withoutHash, chainKey);
          if (hash !== expectedHash) {
            return {
              valid: false,
              count: entries.length,
              brokenAtSeq: entry.seq,
              reason: `Tampered entry at seq ${entry.seq}: digest mismatch.`,
            };
          }
          expectedPrevHash = hash;
          expectedSeq++;
        }

        // Cross-check against persisted head to detect tail truncation or missing head
        if (entries.length > 0 && !headDoc) {
          return {
            valid: false,
            count: entries.length,
            brokenAtSeq: entries.length,
            reason: 'Audit ledger head document is missing while entries exist.',
          };
        }
        if (headDoc) {
          const last = entries[entries.length - 1];
          if (
            headDoc.data.lastSeq !== entries.length ||
            (last ? last.hash : GENESIS_HASH) !== headDoc.data.lastHash
          ) {
            return {
              valid: false,
              count: entries.length,
              brokenAtSeq: headDoc.data.lastSeq,
              reason: `Audit ledger head mismatch: head records seq ${headDoc.data.lastSeq}, but ${entries.length} entry(s) were found.`,
            };
          }
        }

        // review #95: anchors kept outside the store catch what the store alone cannot, a chain
        // rewritten from its start with every hash and the head recomputed. The chain must still
        // hold each anchor's hash at its seq.
        for (const anchor of options?.anchors ?? []) {
          if (anchor.tenantId !== ctx.tenantId) {
            return {
              valid: false,
              count: entries.length,
              brokenAtSeq: anchor.seq,
              reason: `Anchor at seq ${anchor.seq} belongs to tenant "${anchor.tenantId}", not this chain's.`,
            };
          }
          const anchored = entries[anchor.seq - 1];
          if (anchored === undefined) {
            return {
              valid: false,
              count: entries.length,
              brokenAtSeq: anchor.seq,
              reason: `The chain ends at seq ${entries.length}, before anchored seq ${anchor.seq}: it was cut back.`,
            };
          }
          if (anchored.hash !== anchor.hash) {
            return {
              valid: false,
              count: entries.length,
              brokenAtSeq: anchor.seq,
              reason: `Entry seq ${anchor.seq} does not hold the anchored hash: the chain was rewritten.`,
            };
          }
        }

        return { valid: true, count: entries.length };
      },

      async getAnchor(ctx: RuntimeContext): Promise<AuditAnchor | undefined> {
        const verification = await auditPort.verifyChain(ctx);
        if (!verification.valid) {
          throw Object.assign(
            new Error(`The audit chain does not verify, so its head is not anchored: ${verification.reason ?? 'invalid'}`),
            { code: 'AUDIT_CHAIN_INVALID' }
          );
        }
        if (verification.count === 0) return undefined;
        const last = await auditPort.getEntry(ctx, verification.count);
        return last ? { tenantId: ctx.tenantId, seq: last.seq, hash: last.hash } : undefined;
      },

      async anchorWitness(
        ctx: RuntimeContext,
        options?: AnchorWitnessOptions
      ): Promise<AuditWitnessRecord | undefined> {
        const anchor = await auditPort.getAnchor(ctx);
        if (!anchor) return undefined;
        const timestamp = ctx.nowIso();
        const payload = `${anchor.tenantId}:${anchor.seq}:${anchor.hash}:${timestamp}`;

        let blobSha256: string | undefined;
        const blobs = handles.getPort<BlobsKitPort>(BLOBS_PORT);
        if (blobs) {
          const objectLockMode =
            options?.objectLockMode ?? (witnessRetentionDays > 0 ? 'COMPLIANCE' : undefined);
          const retentionUntilIso =
            options?.retentionUntilIso ??
            (witnessRetentionDays > 0
              ? new Date(ctx.nowMs() + witnessRetentionDays * 86_400_000).toISOString()
              : undefined);
          const stored = await blobs.put(ctx, ctx.tenantId, payload, {
            contentType: 'application/vnd.nsym.audit-witness+plain',
            ...(objectLockMode !== undefined ? { objectLockMode } : {}),
            ...(retentionUntilIso !== undefined ? { retentionUntilIso } : {}),
          });
          blobSha256 = stored.sha256;
        }

        let notified = false;
        const notifier = handles.getPort<NotifierKitPort>(NOTIFIER_PORT);
        if (notifier) {
          await notifier.notify(ctx, {
            id: `audit-witness:${anchor.tenantId}:${anchor.seq}`,
            tenantId: ctx.tenantId,
            kind: 'audit_witness',
            ref: `${anchor.seq}:${anchor.hash}`,
            title: `Audit witness seq=${anchor.seq}`,
            summary: payload,
            metadata: {
              seq: anchor.seq,
              hash: anchor.hash,
              timestamp,
              ...(blobSha256 !== undefined ? { blobSha256 } : {}),
            },
          });
          notified = true;
        }

        return {
          tenantId: anchor.tenantId,
          seq: anchor.seq,
          hash: anchor.hash,
          timestamp,
          payload,
          ...(blobSha256 !== undefined ? { blobSha256 } : {}),
          ...(notified ? { notified: true } : {}),
        };
      },

      async getHead(ctx: RuntimeContext): Promise<AuditAnchor | undefined> {
        const headDoc = await handles.storeFor(ctx).get<AuditHead>(HEAD_COLLECTION, HEAD_DOC_ID);
        if (!headDoc || headDoc.data.lastSeq <= 0) return undefined;
        return {
          tenantId: ctx.tenantId,
          seq: headDoc.data.lastSeq,
          hash: headDoc.data.lastHash,
        };
      },
    };

    const appendEvent = async (ev: StoredEvent, ctx: RuntimeContext): Promise<void> => {
      const store = handles.storeFor(ctx);
      const id = entryDocId(ev.id);

      for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt++) {
        // Idempotent across redeliveries: never duplicate or break the chain
        const already = await store.get<AuditEntry>(ENTRIES_COLLECTION, id);
        if (already) return;

        const headDoc = await store.get<AuditHead>(HEAD_COLLECTION, HEAD_DOC_ID);
        const prevSeq = headDoc?.data.lastSeq ?? 0;
        const prevHash = headDoc?.data.lastHash ?? GENESIS_HASH;
        const seq = prevSeq + 1;
        const { summary, policyVersion } = summarizePayload(ev.payload);
        const recordedAt = ev.occurredAt;

        const taskId = ev.taskId ?? (typeof summary.taskId === 'string' ? summary.taskId : undefined);
        const runId = ev.runId ?? (typeof summary.runId === 'string' ? summary.runId : undefined);
        const baseEntry: Omit<AuditEntry, 'hash'> = {
          id,
          seq,
          tenantId: ctx.tenantId,
          eventId: ev.id,
          eventSeq: ev.seq,
          eventType: ev.type,
          source: ev.source,
          ...(ev.actorId !== undefined ? { actorId: ev.actorId } : {}),
          ...(taskId !== undefined ? { taskId } : {}),
          ...(runId !== undefined ? { runId } : {}),
          traceId: ev.traceId,
          ...(policyVersion !== undefined ? { policyVersion } : {}),
          payloadSummary: summary,
          prevHash,
          recordedAt,
        };
        const hash = computeEntryHash(hashAlgorithm, baseEntry, await chainKeyFor(ctx));
        const entry: AuditEntry = { ...baseEntry, hash };

        const nextHead: AuditHead = {
          lastSeq: seq,
          lastHash: hash,
          lastEventSeq: ev.seq,
          updatedAt: ctx.nowIso(),
        };

        try {
          await store.commit({
            writes: [
              {
                kind: 'put',
                collection: ENTRIES_COLLECTION,
                id,
                data: entry as unknown as Record<string, unknown>,
                expectedVersion: 0,
              },
              {
                kind: 'put',
                collection: HEAD_COLLECTION,
                id: HEAD_DOC_ID,
                data: nextHead as unknown as Record<string, unknown>,
                expectedVersion: headDoc?.version ?? 0,
              },
            ],
          });
          if (witnessEveryNEntries > 0 && seq % witnessEveryNEntries === 0) {
            await auditPort.anchorWitness?.(ctx).catch(() => undefined);
          }
          return;
        } catch (err) {
          if (isCasConflict(err)) continue;
          throw err;
        }
      }

      throw new Error(`Audit ledger failed to append event "${ev.id}" after ${MAX_CAS_RETRIES} CAS attempts.`);
    };

    return {
      ports: {
        [AUDIT_PORT]: auditPort,
      },
      events: {
        '*': appendEvent,
      },
    };
  },
};

export function createAuditLedgerKit(): KitDefinition {
  return auditLedgerKit;
}

export default auditLedgerKit;
