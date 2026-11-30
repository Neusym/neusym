import type { AuditEntry } from '@neusym/contract-audit';
import { StoreError, hmacSha256Hex, sha256Hex, stableJson } from '@neusym/sdk';

export const ENTRIES_COLLECTION = 'audit_entries' as const;
export const HEAD_COLLECTION = 'audit_head' as const;
export const HEAD_DOC_ID = 'head' as const;
export const GENESIS_HASH = 'GENESIS' as const;
export const MAX_CAS_RETRIES = 6;
export const MAX_WITNESS_REASON_CHARS = 500;

/** Safe metadata fields retained in every audit entry regardless of capture ceiling. */
export const SAFE_SUMMARY_KEYS = [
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
  'witnessSeq',
] as const;

export interface AuditHead {
  readonly lastSeq: number;
  readonly lastHash: string;
  readonly lastEventSeq: number;
  readonly updatedAt: string;
}

export function isCasConflict(err: unknown): boolean {
  return err instanceof StoreError && err.code === 'CAS_CONFLICT';
}

export function entryDocId(eventId: string): string {
  return `audit_${eventId}`;
}

export function summarizePayload(payload: unknown): {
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
export function computeEntryHash(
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
