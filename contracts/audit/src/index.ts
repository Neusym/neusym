import assert from 'node:assert/strict';
import type { EventContract, PortContract, RuntimeContext } from '@neusym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const AUDIT_PORT = 'audit@1' as const;

export const AUDIT_CONTRACT: PortContract = {
  port: AUDIT_PORT,
  kind: 'kit',
  capabilities: contractJson.capabilities,
  description: contractJson.description,
};

/**
 * An automatic witness (`witnessEveryNEntries`) that could not be published. `code` is
 * `AUDIT_CHAIN_INVALID` when the chain did not verify (so its head was not anchored), otherwise the
 * failing call's code (or `AUDIT_WITNESS_FAILED`).
 */
export const EVENT_AUDIT_WITNESS_FAILED = 'audit.witness_failed' as const;
export const CODE_AUDIT_CHAIN_INVALID = 'AUDIT_CHAIN_INVALID' as const;
export const CODE_AUDIT_WITNESS_FAILED = 'AUDIT_WITNESS_FAILED' as const;
export const AUDIT_EVENTS: readonly EventContract[] = contractJson.events as readonly EventContract[];

export interface AuditWitnessFailedPayload {
  /** The entry that was due a witness. */
  readonly witnessSeq: number;
  readonly code: string;
  /** Why, bounded; never payload content. */
  readonly reason: string;
}

export interface AuditEntry {
  readonly id: string;
  /** Strictly monotonic per-tenant audit sequence (1, 2, 3, ...). */
  readonly seq: number;
  readonly tenantId: string;
  readonly eventId: string;
  readonly eventSeq: number;
  readonly eventType: string;
  readonly source: string;
  readonly actorId?: string;
  readonly taskId?: string;
  readonly runId?: string;
  readonly traceId: string;
  /** Policy version recorded on grant/policy events when present. */
  readonly policyVersion?: string;
  readonly payloadSummary: Readonly<Record<string, unknown>>;
  readonly prevHash: string;
  readonly hash: string;
  readonly recordedAt: string;
}

export interface AuditChainVerification {
  readonly valid: boolean;
  readonly count: number;
  readonly brokenAtSeq?: number;
  readonly reason?: string;
}

export interface ListAuditEntriesFilter {
  taskId?: string;
  eventType?: string;
  limit?: number;
}

/**
 * A point in a tenant's chain, handed out to be kept outside the store (review #95). A chain that
 * still holds `hash` at `seq` extends it. A chain rewritten or cut back at or before `seq` does not,
 * even when whoever rewrote it could also recompute every hash and the head inside the store.
 */
export interface AuditAnchor {
  readonly tenantId: string;
  readonly seq: number;
  readonly hash: string;
}

export interface AuditWitnessRecord {
  readonly tenantId: string;
  readonly seq: number;
  readonly hash: string;
  readonly timestamp: string;
  /** Canonical witness string `<tenantId>:<seq>:<hash>:<timestamp>`. */
  readonly payload: string;
  readonly blobSha256?: string;
  readonly notified?: boolean;
}

export interface AnchorWitnessOptions {
  readonly objectLockMode?: 'GOVERNANCE' | 'COMPLIANCE';
  readonly retentionUntilIso?: string;
}

/**
 * Parses an external audit witness record (either JSON `AuditWitnessRecord` or canonical
 * `<tenantId>:<seq>:<hash>:<timestamp>` text) into an `AuditAnchor` for `verifyChain`.
 */
export function parseAuditWitnessPayload(rawText: string): AuditAnchor {
  const trimmed = rawText.trim();
  if (trimmed.startsWith('{')) {
    const parsed = JSON.parse(trimmed) as Partial<AuditWitnessRecord>;
    if (
      typeof parsed.tenantId === 'string' &&
      parsed.tenantId.length > 0 &&
      typeof parsed.seq === 'number' &&
      Number.isInteger(parsed.seq) &&
      parsed.seq >= 1 &&
      typeof parsed.hash === 'string' &&
      /^[0-9a-f]{64}$/.test(parsed.hash)
    ) {
      return { tenantId: parsed.tenantId, seq: parsed.seq, hash: parsed.hash };
    }
    throw new Error('Invalid JSON audit witness record.');
  }
  const match = /^([^:\s]+):([1-9]\d{0,15}):([0-9a-f]{64}):(\S+)$/.exec(trimmed);
  if (!match) {
    throw new Error(`Invalid audit witness payload "${trimmed}" (expected "<tenantId>:<seq>:<64-hex-hash>:<timestamp>").`);
  }
  return {
    tenantId: match[1]!,
    seq: Number(match[2]),
    hash: match[3]!,
  };
}

export interface VerifyChainOptions {
  /** Anchors kept outside the store: the chain must still hold each one. */
  readonly anchors?: readonly AuditAnchor[];
}

export interface AuditPort {
  listEntries(ctx: RuntimeContext, filter?: ListAuditEntriesFilter): Promise<readonly AuditEntry[]>;
  getEntry(ctx: RuntimeContext, seq: number): Promise<AuditEntry | undefined>;
  verifyChain(ctx: RuntimeContext, options?: VerifyChainOptions): Promise<AuditChainVerification>;
  /**
   * The head of the caller's chain as an anchor, once the whole chain verifies (a chain that does
   * not is refused with `AUDIT_CHAIN_INVALID`, so a tampered head is never anchored). Undefined while
   * the chain is empty.
   */
  getAnchor(ctx: RuntimeContext): Promise<AuditAnchor | undefined>;
  /**
   * Verifies the chain and anchors its head externally to `blobs@1` (with WORM Object Lock options
   * when configured) and/or `notifier@1`, so even a complete store + head rewrite is caught.
   */
  anchorWitness?(ctx: RuntimeContext, options?: AnchorWitnessOptions): Promise<AuditWitnessRecord | undefined>;
  /**
   * O(1) lookup of the tenant's latest recorded chain head without scanning or re-hashing the
   * ledger. For fast status views (`verifyAudit: false`); use `getAnchor` or `verifyChain` whenever
   * integrity verification is required.
   */
  getHead?(ctx: RuntimeContext): Promise<AuditAnchor | undefined>;
}

export interface AuditContractFixture {
  audit: AuditPort;
  ctx: RuntimeContext;
  otherTenantCtx: RuntimeContext;
  /** Commits and delivers at least two auditable events for `ctx.tenantId`. */
  emitSampleEvents(): Promise<void>;
  /**
   * Overwrites the stored entry `seq` of `ctx.tenantId` with `patch` applied, the way a writer with
   * store access could, without recomputing any hash (contract review #29).
   */
  rewriteEntry(seq: number, patch: Partial<AuditEntry>): Promise<void>;
  cleanup?: () => Promise<void> | void;
}

export interface AuditContractCase {
  name: string;
  run(): Promise<void>;
}

export function buildAuditContractCases(
  createFixture: () => Promise<AuditContractFixture> | AuditContractFixture
): readonly AuditContractCase[] {
  return [
    {
      name: 'records hash-chained audit entries in monotonic order and verifies chain integrity',
      run: async () => {
        const fixture = await createFixture();
        try {
          await fixture.emitSampleEvents();
          const entries = await fixture.audit.listEntries(fixture.ctx);
          assert.ok(entries.length >= 2, 'expected at least 2 audit entries');
          assert.equal(entries[0]?.seq, 1);
          assert.equal(entries[0]?.prevHash, 'GENESIS');
          assert.equal(entries[1]?.seq, 2);
          assert.equal(entries[1]?.prevHash, entries[0]?.hash);

          const check = await fixture.audit.verifyChain(fixture.ctx);
          assert.equal(check.valid, true);
          assert.equal(check.count, entries.length);

          // Tenant isolation: another tenant sees none of these entries
          assert.equal((await fixture.audit.listEntries(fixture.otherTenantCtx)).length, 0);
        } finally {
          await fixture.cleanup?.();
        }
      },
    },
    {
      name: 'hands out the chain head as an anchor, and verifies the chain against anchors kept outside it',
      run: async () => {
        const fixture = await createFixture();
        try {
          assert.equal(await fixture.audit.getAnchor(fixture.ctx), undefined);
          await fixture.emitSampleEvents();
          const anchor = await fixture.audit.getAnchor(fixture.ctx);
          const entries = await fixture.audit.listEntries(fixture.ctx);
          assert.deepEqual(anchor, { tenantId: fixture.ctx.tenantId, seq: entries.length, hash: entries.at(-1)!.hash });
          assert.equal((await fixture.audit.verifyChain(fixture.ctx, { anchors: [anchor!] })).valid, true);

          // The chain still extends an earlier anchor after more entries.
          await fixture.emitSampleEvents();
          assert.equal((await fixture.audit.verifyChain(fixture.ctx, { anchors: [anchor!] })).valid, true);

          // An anchor the chain does not hold: a different hash, a seq past its end, another tenant's.
          const rewritten = await fixture.audit.verifyChain(fixture.ctx, { anchors: [{ ...anchor!, hash: '0'.repeat(64) }] });
          assert.deepEqual([rewritten.valid, rewritten.brokenAtSeq], [false, anchor!.seq]);
          const truncated = await fixture.audit.verifyChain(fixture.ctx, { anchors: [{ ...anchor!, seq: 10_000 }] });
          assert.equal(truncated.valid, false);
          const foreign = await fixture.audit.verifyChain(fixture.ctx, { anchors: [{ ...anchor!, tenantId: 'someone-else' }] });
          assert.equal(foreign.valid, false);
          // Another tenant's chain is empty: no anchor to hand out.
          assert.equal(await fixture.audit.getAnchor(fixture.otherTenantCtx), undefined);
        } finally {
          await fixture.cleanup?.();
        }
      },
    },
    {
      name: 'contract review #29: an entry rewritten in place breaks the chain at that entry, and is never anchored',
      run: async () => {
        const fixture = await createFixture();
        try {
          await fixture.emitSampleEvents();
          assert.equal((await fixture.audit.verifyChain(fixture.ctx)).valid, true);
          // Only the content changes: seq, prevHash and the stored hash stay as they were, so a check
          // that compares stored links without recomputing a hash would miss it.
          await fixture.rewriteEntry(1, { eventType: 'rewritten.after.the.fact' });
          const check = await fixture.audit.verifyChain(fixture.ctx);
          assert.equal(check.valid, false);
          assert.equal(check.brokenAtSeq, 1);
          await assert.rejects(fixture.audit.getAnchor(fixture.ctx), (err: unknown) => (err as { code?: unknown }).code === 'AUDIT_CHAIN_INVALID');
        } finally {
          await fixture.cleanup?.();
        }
      },
    },
  ];
}
