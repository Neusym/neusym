import assert from 'node:assert/strict';
import type { PortContract, RuntimeContext } from '@nsym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const AUDIT_PORT = 'audit@1' as const;

export const AUDIT_CONTRACT: PortContract = {
  port: AUDIT_PORT,
  kind: 'kit',
  capabilities: contractJson.capabilities,
  description: contractJson.description,
};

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

export interface AuditPort {
  listEntries(ctx: RuntimeContext, filter?: ListAuditEntriesFilter): Promise<readonly AuditEntry[]>;
  getEntry(ctx: RuntimeContext, seq: number): Promise<AuditEntry | undefined>;
  verifyChain(ctx: RuntimeContext): Promise<AuditChainVerification>;
}

export interface AuditContractFixture {
  audit: AuditPort;
  ctx: RuntimeContext;
  otherTenantCtx: RuntimeContext;
  /** Commits and delivers at least two auditable events for `ctx.tenantId`. */
  emitSampleEvents(): Promise<void>;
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
  ];
}
