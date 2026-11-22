import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AUDIT_PORT, buildAuditContractCases, type AuditPort } from '@nsym/contract-audit';
import inprocBusEngine from '@nsym/engine-bus-inproc';
import memoryStoreEngine from '@nsym/engine-store-memory';
import type { EngineDefinition } from '@nsym/sdk';
import { bootKitInIsolation } from '@nsym/testkit';
import auditLedgerKit from '../src/index.js';

const engines = (): Map<string, EngineDefinition> =>
  new Map<string, EngineDefinition>([
    ['store', memoryStoreEngine],
    ['bus', inprocBusEngine],
  ]);

describe('@nsym/kit-audit-ledger (standalone isolation & audit@1 contract)', () => {
  for (const tc of buildAuditContractCases(async () => {
    const h = await bootKitInIsolation(auditLedgerKit, { level: 'execute', engineDefinitions: engines() });
    const ctx = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'op-1' });
    return {
      audit: h.kernel.requirePort<AuditPort>(AUDIT_PORT),
      ctx,
      otherTenantCtx: h.kernel.createContext({ tenantId: 'tenant-b' }),
      async emitSampleEvents() {
        await h.store.commit({
          tenantId: 'tenant-a',
          events: [
            {
              type: 'grant.issued',
              source: 'action-gate',
              traceId: ctx.traceId,
              actorId: 'op-1',
              payload: { grantId: 'g-1', policyVersion: 'pol-1' },
            },
            {
              type: 'grant.revoked',
              source: 'action-gate',
              traceId: ctx.traceId,
              actorId: 'op-1',
              payload: { grantId: 'g-1', policyVersion: 'pol-1', reason: 'test' },
            },
          ],
        });
        await h.kernel.drainEvents('tenant-a');
      },
      cleanup: () => h.stop(),
    };
  })) {
    it(tc.name, async () => {
      await tc.run();
    });
  }

  it('detects tampering in the hash chain and extracts policyVersion onto entries', async () => {
    const h = await bootKitInIsolation(auditLedgerKit, { level: 'execute', engineDefinitions: engines() });
    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'op-1' });
      const audit = h.kernel.requirePort<AuditPort>(AUDIT_PORT);

      await h.store.commit({
        tenantId: 'tenant-a',
        events: [
          {
            type: 'grant.issued',
            source: 'action-gate',
            traceId: ctx.traceId,
            payload: { grantId: 'g-9', policyVersion: 'policy-2026-v3' },
          },
          {
            type: 'guard.refused',
            source: 'kernel',
            traceId: ctx.traceId,
            payload: { point: 'action.authorize', decision: 'deny', code: 'GRANT_REVOKED' },
          },
        ],
      });
      await h.kernel.drainEvents('tenant-a');

      const first = await audit.getEntry(ctx, 1);
      assert.equal(first?.policyVersion, 'policy-2026-v3');
      assert.equal(first?.hash.length, 64);
      assert.equal((await audit.verifyChain(ctx)).valid, true);

      // Tamper directly with the stored audit entry in the raw store -> verifyChain detects it!
      const rawDoc = await h.store.get<Record<string, unknown>>('tenant-a', 'audit_entries', first!.id);
      assert.ok(rawDoc);
      await h.store.commit({
        tenantId: 'tenant-a',
        writes: [
          {
            kind: 'put',
            collection: 'audit_entries',
            id: first!.id,
            data: { ...rawDoc.data, policyVersion: 'forged-policy' },
            expectedVersion: rawDoc.version,
          },
        ],
      });

      const tampered = await audit.verifyChain(ctx);
      assert.equal(tampered.valid, false);
      assert.equal(tampered.brokenAtSeq, 1);

      // Restore entry 1 and instead delete trailing entry 2 (tail truncation) -> head mismatch detects it!
      const modifiedDoc = await h.store.get<Record<string, unknown>>('tenant-a', 'audit_entries', first!.id);
      const second = await audit.getEntry(ctx, 2);
      assert.ok(modifiedDoc && second);
      await h.store.commit({
        tenantId: 'tenant-a',
        writes: [
          {
            kind: 'put',
            collection: 'audit_entries',
            id: first!.id,
            data: rawDoc.data,
            expectedVersion: modifiedDoc.version,
          },
          {
            kind: 'delete',
            collection: 'audit_entries',
            id: second.id,
          },
        ],
      });
      const truncated = await audit.verifyChain(ctx);
      assert.equal(truncated.valid, false);
      assert.equal(truncated.brokenAtSeq, 2);
    } finally {
      await h.stop();
    }
  });
});
