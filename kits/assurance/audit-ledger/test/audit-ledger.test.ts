import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AUDIT_PORT, buildAuditContractCases, type AuditPort } from '@nsym/contract-audit';
import inprocBusEngine from '@nsym/engine-bus-inproc';
import memoryStoreEngine from '@nsym/engine-store-memory';
import { SECRETS_PORT, type SecretsPort } from '@nsym/contract-secrets';
import { sha256Hex, stableJson, type EngineDefinition } from '@nsym/sdk';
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
      async rewriteEntry(seq, patch) {
        const entry = (await h.kernel.requirePort<AuditPort>(AUDIT_PORT).listEntries(ctx)).find((e) => e.seq === seq)!;
        const stored = await h.store.get('tenant-a', 'audit_entries', entry.id);
        await h.store.commit({
          tenantId: 'tenant-a',
          writes: [
            {
              kind: 'put',
              collection: 'audit_entries',
              id: entry.id,
              data: { ...entry, ...patch },
              expectedVersion: stored?.version ?? 0,
            },
          ],
        });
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

  it('review #95: with a chain key, recomputing the chain without the key is detected', async () => {
    const KEY = 'audit-chain-key-7f3c';
    const secrets = {
      leaseForTarget: async () => ({ leaseId: 'l', refId: 'r', target: 'audit', secretValue: KEY, expiresAtMs: 0 }),
      redactText: (_ctx: unknown, t: string) => t,
      redactValue: (_ctx: unknown, v: unknown) => v,
      containsSecret: () => false,
      registerRef: async () => undefined,
    } as unknown as SecretsPort;
    const h = await bootKitInIsolation(auditLedgerKit, {
      level: 'execute',
      engineDefinitions: engines(),
      kitConfig: { chainKeyTarget: 'audit' },
      stubPorts: { [SECRETS_PORT]: secrets },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'op-1' });
      const audit = h.kernel.requirePort<AuditPort>(AUDIT_PORT);
      await h.store.commit({
        tenantId: 'tenant-a',
        events: [1, 2, 3].map((n) => ({
          type: 'grant.issued',
          source: 'action-gate',
          traceId: ctx.traceId,
          payload: { grantId: `g-${n}`, policyVersion: 'pol-1' },
        })),
      });
      await h.kernel.drainEvents('tenant-a');
      assert.equal((await audit.verifyChain(ctx)).valid, true);

      // An attacker with write access to the store rewrites entry 2 and recomputes every later hash
      // and the head with plain SHA-256, as it could for an unkeyed chain.
      const entries = await audit.listEntries(ctx);
      let prevHash = entries[0]!.hash;
      const writes = [];
      for (const entry of entries.slice(1)) {
        const forged = {
          ...entry,
          prevHash,
          ...(entry.seq === 2 ? { payloadSummary: { ...entry.payloadSummary, grantId: 'g-forged' } } : {}),
        };
        const { hash: _old, ...withoutHash } = forged;
        const hash = sha256Hex(
          stableJson({
            alg: 'sha256',
            seq: withoutHash.seq,
            tenantId: withoutHash.tenantId,
            eventId: withoutHash.eventId,
            eventSeq: withoutHash.eventSeq,
            eventType: withoutHash.eventType,
            source: withoutHash.source,
            actorId: withoutHash.actorId,
            taskId: withoutHash.taskId,
            runId: withoutHash.runId,
            traceId: withoutHash.traceId,
            policyVersion: withoutHash.policyVersion,
            payloadSummary: withoutHash.payloadSummary,
            prevHash: withoutHash.prevHash,
            recordedAt: withoutHash.recordedAt,
          })
        );
        writes.push({ kind: 'put' as const, collection: 'audit_entries', id: entry.id, data: { ...forged, hash } });
        prevHash = hash;
      }
      writes.push({ kind: 'put' as const, collection: 'audit_head', id: 'head', data: { lastSeq: entries.length, lastHash: prevHash } });
      await h.store.commit({ tenantId: 'tenant-a', writes });

      const verdict = await audit.verifyChain(ctx);
      assert.equal(verdict.valid, false);
      assert.equal(verdict.brokenAtSeq, 2);
    } finally {
      await h.stop();
    }
  });
  it('review #95: an anchor kept outside the store catches a rewrite that recomputed every hash and the head', async () => {
    const h = await bootKitInIsolation(auditLedgerKit, { level: 'execute', engineDefinitions: engines() });
    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'op-1' });
      const audit = h.kernel.requirePort<AuditPort>(AUDIT_PORT);
      await h.store.commit({
        tenantId: 'tenant-a',
        events: [1, 2, 3].map((n) => ({
          type: 'grant.issued',
          source: 'action-gate',
          traceId: ctx.traceId,
          payload: { grantId: `g-${n}`, policyVersion: 'pol-1' },
        })),
      });
      await h.kernel.drainEvents('tenant-a');
      // The operator keeps the head somewhere the store's writers cannot reach.
      const anchor = (await audit.getAnchor(ctx))!;
      assert.equal(anchor.seq, 3);

      // Someone with write access to the store rewrites entry 2 and recomputes the rest of the
      // unkeyed chain and its head.
      const entries = await audit.listEntries(ctx);
      let prevHash = entries[0]!.hash;
      const writes = [];
      for (const entry of entries.slice(1)) {
        const forged = {
          ...entry,
          prevHash,
          ...(entry.seq === 2 ? { payloadSummary: { ...entry.payloadSummary, grantId: 'g-forged' } } : {}),
        };
        const { hash: _old, ...rest } = forged;
        const hash = sha256Hex(
          stableJson({
            alg: 'sha256',
            seq: rest.seq,
            tenantId: rest.tenantId,
            eventId: rest.eventId,
            eventSeq: rest.eventSeq,
            eventType: rest.eventType,
            source: rest.source,
            actorId: rest.actorId,
            taskId: rest.taskId,
            runId: rest.runId,
            traceId: rest.traceId,
            policyVersion: rest.policyVersion,
            payloadSummary: rest.payloadSummary,
            prevHash: rest.prevHash,
            recordedAt: rest.recordedAt,
          })
        );
        writes.push({ kind: 'put' as const, collection: 'audit_entries', id: entry.id, data: { ...forged, hash } });
        prevHash = hash;
      }
      writes.push({ kind: 'put' as const, collection: 'audit_head', id: 'head', data: { lastSeq: entries.length, lastHash: prevHash } });
      await h.store.commit({ tenantId: 'tenant-a', writes });

      // The store alone cannot tell: the rewritten chain is consistent.
      assert.equal((await audit.verifyChain(ctx)).valid, true);
      // The anchor can.
      const verdict = await audit.verifyChain(ctx, { anchors: [anchor] });
      assert.deepEqual([verdict.valid, verdict.brokenAtSeq], [false, 3]);
      assert.match(verdict.reason ?? '', /rewritten/);
    } finally {
      await h.stop();
    }
  });

  it('never anchors a head the chain does not verify to', async () => {
    const h = await bootKitInIsolation(auditLedgerKit, { level: 'execute', engineDefinitions: engines() });
    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'op-1' });
      const audit = h.kernel.requirePort<AuditPort>(AUDIT_PORT);
      await h.store.commit({
        tenantId: 'tenant-a',
        events: [{ type: 'grant.issued', source: 'action-gate', traceId: ctx.traceId, payload: { grantId: 'g-1' } }],
      });
      await h.kernel.drainEvents('tenant-a');
      const [entry] = await audit.listEntries(ctx);
      await h.store.commit({
        tenantId: 'tenant-a',
        writes: [{ kind: 'put', collection: 'audit_entries', id: entry!.id, data: { ...entry!, eventType: 'grant.revoked' } }],
      });
      await assert.rejects(audit.getAnchor(ctx), { code: 'AUDIT_CHAIN_INVALID' });
      // O(1) getHead reads audit_head directly without scanning/verifying the chain, so dashboards
      // still see the recorded head seq/hash instead of failing with 409.
      const head = await audit.getHead!(ctx);
      assert.deepEqual(head, { tenantId: 'tenant-a', seq: 1, hash: entry!.hash });
    } finally {
      await h.stop();
    }
  });

  it('hashes spend metrics, approval requests/resolutions, and release metrics into payloadSummary', async () => {
    const h = await bootKitInIsolation(auditLedgerKit, { level: 'execute', engineDefinitions: engines() });
    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'op-1' });
      const audit = h.kernel.requirePort<AuditPort>(AUDIT_PORT);
      await h.store.commit({
        tenantId: 'tenant-a',
        events: [
          {
            type: 'model.called',
            source: 'harness',
            traceId: ctx.traceId,
            payload: {
              taskId: 't-1',
              runId: 'r-1',
              modelId: 'm-1',
              inputTokens: 120,
              outputTokens: 45,
              costUsd: 0.0025,
              secretPromptText: 'must-not-enter-summary',
            },
          },
          {
            type: 'approval.requested',
            source: 'approvals',
            traceId: ctx.traceId,
            payload: {
              taskId: 't-1',
              approvalId: 'ap-1',
              toolName: 'billing.charge',
              paramsHash: 'a'.repeat(64),
              bindingHash: 'b'.repeat(64),
            },
          },
          {
            type: 'signal.resolved',
            source: 'approvals',
            traceId: ctx.traceId,
            payload: {
              signalId: 'sig-1',
              kind: 'approval',
              ref: 'ap-1',
              outcome: 'approved',
            },
          },
          {
            type: 'release.changed',
            source: 'release-manager',
            traceId: ctx.traceId,
            payload: {
              releaseId: 'rel-2',
              state: 'active',
              evalRunId: 'ev-1',
              passRate: 1,
              regressed: 0,
            },
          },
        ],
      });
      await h.kernel.drainEvents('tenant-a');

      assert.equal((await audit.verifyChain(ctx)).valid, true);
      const entries = await audit.listEntries(ctx);
      assert.equal(entries.length, 4);
      assert.deepEqual(entries[0]?.payloadSummary, {
        taskId: 't-1',
        runId: 'r-1',
        modelId: 'm-1',
        inputTokens: 120,
        outputTokens: 45,
        costUsd: 0.0025,
      });
      assert.equal('secretPromptText' in (entries[0]?.payloadSummary ?? {}), false);
      assert.equal(entries[1]?.payloadSummary.approvalId, 'ap-1');
      assert.equal(entries[1]?.payloadSummary.bindingHash, 'b'.repeat(64));
      assert.equal(entries[2]?.payloadSummary.outcome, 'approved');
      assert.equal(entries[2]?.payloadSummary.ref, 'ap-1');
      assert.equal(entries[3]?.payloadSummary.releaseId, 'rel-2');
      assert.equal(entries[3]?.payloadSummary.passRate, 1);

      // Tampering with spend costUsd breaks chain verification.
      const first = entries[0]!;
      const rawDoc = await h.store.get<Record<string, unknown>>('tenant-a', 'audit_entries', first.id);
      assert.ok(rawDoc);
      await h.store.commit({
        tenantId: 'tenant-a',
        writes: [
          {
            kind: 'put',
            collection: 'audit_entries',
            id: first.id,
            data: {
              ...rawDoc.data,
              payloadSummary: { ...first.payloadSummary, costUsd: 0 },
            },
            expectedVersion: rawDoc.version,
          },
        ],
      });
      const tampered = await audit.verifyChain(ctx);
      assert.equal(tampered.valid, false);
      assert.equal(tampered.brokenAtSeq, 1);
    } finally {
      await h.stop();
    }
  });
});
