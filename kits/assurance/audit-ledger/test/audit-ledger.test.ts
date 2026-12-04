import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AUDIT_PORT, buildAuditContractCases, type AuditPort } from '@neusym/contract-audit';
import { BLOBS_CONTRACT, type BlobsDriver } from '@neusym/contract-blobs';
import { JOBS_PORT, type DeferJobInput, type JobRunner, type JobToken, type JobsPort } from '@neusym/contract-jobs';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import memoryStoreDriver from '@neusym/driver-store-memory';
import { SECRETS_PORT, type SecretsPort } from '@neusym/contract-secrets';
import { EMPTY_CONFIG_SCHEMA, sha256Hex, stableJson, type DriverDefinition, type RuntimeContext } from '@neusym/sdk';
import { bootKitInIsolation } from '@neusym/testkit';
import auditLedgerKit from '../src/index.js';

const drivers = (): Map<string, DriverDefinition> =>
  new Map<string, DriverDefinition>([
    ['store', memoryStoreDriver],
    ['bus', inprocBusDriver],
  ]);

/** A blobs@1 driver whose writes fail while `down()` says so, and otherwise keep the payloads. */
const flakyBlobs = (down: () => boolean): { driver: DriverDefinition; written: string[] } => {
  const written: string[] = [];
  const driver: DriverDefinition<BlobsDriver> = {
    manifest: {
      id: 'blobs-flaky',
      version: '0.1.0',
      port: 'blobs@1',
      profile: 'test',
      network: false,
      capabilities: [],
      requires: [],
      configSchema: EMPTY_CONFIG_SCHEMA,
      description: 'Test blobs driver that can be taken down.',
    },
    contract: BLOBS_CONTRACT,
    create: () => ({
      async put(_tenantId, data) {
        if (down()) throw Object.assign(new Error('blob store unreachable'), { code: 'BLOBS_UNAVAILABLE' });
        const text = typeof data === 'string' ? data : new TextDecoder().decode(data);
        written.push(text);
        return { sha256: sha256Hex(text), sizeBytes: text.length, contentType: 'text/plain', created: true };
      },
      async get() {
        return undefined;
      },
      async has() {
        return false;
      },
      async delete() {
        return false;
      },
    }),
  };
  return { driver: driver as unknown as DriverDefinition, written };
};

describe('@neusym/kit-audit-ledger (standalone isolation & audit@1 contract)', () => {
  for (const tc of buildAuditContractCases(async () => {
    const h = await bootKitInIsolation(auditLedgerKit, { level: 'execute', driverDefinitions: drivers() });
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
    const h = await bootKitInIsolation(auditLedgerKit, { level: 'execute', driverDefinitions: drivers() });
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
      driverDefinitions: drivers(),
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
    const h = await bootKitInIsolation(auditLedgerKit, { level: 'execute', driverDefinitions: drivers() });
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
    const h = await bootKitInIsolation(auditLedgerKit, { level: 'execute', driverDefinitions: drivers() });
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
    const h = await bootKitInIsolation(auditLedgerKit, { level: 'execute', driverDefinitions: drivers() });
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

  it('reports an automatic witness that fails, and a tampered chain it refuses to witness, as audit.witness_failed', async () => {
    let blobsDown = true;
    const blobs = flakyBlobs(() => blobsDown);
    const h = await bootKitInIsolation(auditLedgerKit, {
      level: 'execute',
      driverDefinitions: new Map([...drivers(), ['blobs', blobs.driver]]),
      kitConfig: { witnessEveryNEntries: 2 },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'op-1' });
      const audit = h.kernel.requirePort<AuditPort>(AUDIT_PORT);
      const grant = (n: number) => ({
        type: 'grant.issued',
        source: 'action-gate',
        traceId: ctx.traceId,
        payload: { grantId: `g-${n}` },
      });
      const failures = async () =>
        (await h.store.readEvents({ tenantId: 'tenant-a', types: ['audit.witness_failed'] })).map(
          (e) => e.payload as { witnessSeq: number; code: string; reason: string }
        );

      // The blob store is down when entry 2 is due a witness: the failure is published, not lost.
      await h.store.commit({ tenantId: 'tenant-a', events: [grant(1), grant(2)] });
      await h.kernel.drainEvents('tenant-a');
      assert.deepEqual(
        (await failures()).map((f) => [f.witnessSeq, f.code]),
        [[2, 'BLOBS_UNAVAILABLE']]
      );
      assert.deepEqual(blobs.written, []);
      // The failure is itself audited (entry 3), and its append does not try to witness again.
      const afterOutage = await audit.listEntries(ctx);
      assert.deepEqual(
        afterOutage.map((e) => e.eventType),
        ['grant.issued', 'grant.issued', 'audit.witness_failed']
      );
      assert.equal(afterOutage[2]?.payloadSummary.code, 'BLOBS_UNAVAILABLE');
      assert.equal(afterOutage[2]?.payloadSummary.witnessSeq, 2);
      assert.equal((await audit.verifyChain(ctx)).valid, true);

      // Back up: the next witness point (entry 4) is witnessed.
      blobsDown = false;
      await h.store.commit({ tenantId: 'tenant-a', events: [grant(4)] });
      await h.kernel.drainEvents('tenant-a');
      assert.equal(blobs.written.length, 1);
      assert.match(blobs.written[0]!, /^tenant-a:4:[0-9a-f]{64}:/);

      // Someone rewrites entry 1 in place. The next witness point refuses to anchor the head, and
      // says why, instead of going quiet; the chain still reports the break.
      const [first] = await audit.listEntries(ctx);
      const stored = await h.store.get('tenant-a', 'audit_entries', first!.id);
      await h.store.commit({
        tenantId: 'tenant-a',
        writes: [
          {
            kind: 'put',
            collection: 'audit_entries',
            id: first!.id,
            data: { ...first!, eventType: 'grant.revoked' },
            expectedVersion: stored!.version,
          },
        ],
      });
      await h.store.commit({ tenantId: 'tenant-a', events: [grant(5), grant(6)] });
      await h.kernel.drainEvents('tenant-a');
      const reported = await failures();
      assert.deepEqual(reported.map((f) => [f.witnessSeq, f.code]), [
        [2, 'BLOBS_UNAVAILABLE'],
        [6, 'AUDIT_CHAIN_INVALID'],
      ]);
      assert.match(reported[1]!.reason, /seq 1/);
      assert.equal(blobs.written.length, 1, 'a tampered head is never witnessed');
      const verdict = await audit.verifyChain(ctx);
      assert.deepEqual([verdict.valid, verdict.brokenAtSeq], [false, 1]);
    } finally {
      await h.stop();
    }
  });

  it('never loops reporting its own witness failures when every entry is due a witness', async () => {
    const blobs = flakyBlobs(() => true);
    const h = await bootKitInIsolation(auditLedgerKit, {
      level: 'execute',
      driverDefinitions: new Map([...drivers(), ['blobs', blobs.driver]]),
      kitConfig: { witnessEveryNEntries: 1 },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'op-1' });
      await h.store.commit({
        tenantId: 'tenant-a',
        events: [{ type: 'grant.issued', source: 'action-gate', traceId: ctx.traceId, payload: { grantId: 'g-1' } }],
      });
      const report = await h.kernel.drainEvents('tenant-a');
      assert.equal(report.failed, 0);
      const entries = await h.kernel.requirePort<AuditPort>(AUDIT_PORT).listEntries(ctx);
      assert.deepEqual(entries.map((e) => e.eventType), ['grant.issued', 'audit.witness_failed']);
    } finally {
      await h.stop();
    }
  });

  it('defers automatic witnessing via jobs@1 when bound instead of verifying the chain inside the blocking bus handler', async () => {
    const blobs = flakyBlobs(() => false);
    const runners = new Map<string, JobRunner<unknown>>();
    const pending: { ctx: RuntimeContext; kind: string; key: string; payload: unknown }[] = [];
    const released: string[] = [];
    const stubJobs: JobsPort = {
      registerRunner<T = unknown>(kind: string, runner: JobRunner<T>): JobToken<T> {
        runners.set(kind, runner as JobRunner<unknown>);
        return { kind } as JobToken<T>;
      },
      async defer(ctx, token, input: DeferJobInput) {
        const dup = pending.some((j) => j.ctx.tenantId === ctx.tenantId && j.kind === token.kind && j.key === input.key);
        if (!dup) pending.push({ ctx, kind: token.kind, key: input.key, payload: input.payload });
        return { jobId: `job-${pending.length}`, deduplicated: dup };
      },
      release(token) {
        released.push(token.kind);
      },
    };

    const h = await bootKitInIsolation(auditLedgerKit, {
      level: 'execute',
      driverDefinitions: new Map([...drivers(), ['blobs', blobs.driver]]),
      stubPorts: { [JOBS_PORT]: stubJobs },
      kitConfig: { witnessEveryNEntries: 2 },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'op-1' });
      const audit = h.kernel.requirePort<AuditPort>(AUDIT_PORT);
      assert.ok(runners.has('audit-ledger/witness'));

      // Append 4 events (crossing two witness thresholds at seq 2 and 4): the blocking '*' bus
      // handler must NOT publish a witness synchronously, and coalesces into one deferred job.
      await h.store.commit({
        tenantId: 'tenant-a',
        events: [1, 2, 3, 4].map((n) => ({
          type: 'grant.issued',
          source: 'action-gate',
          traceId: ctx.traceId,
          payload: { grantId: `g-${n}` },
        })),
      });
      await h.kernel.drainEvents('tenant-a');
      assert.deepEqual(blobs.written, [], 'no witness I/O inside event delivery');
      assert.equal(pending.length, 1, 'burst coalesced to a single pending witness job');
      assert.equal(pending[0]!.kind, 'audit-ledger/witness');
      assert.equal(pending[0]!.key, 'witness');

      // Running the deferred job verifies the full chain and writes the witness for head seq=4.
      const job = pending.shift()!;
      await runners.get(job.kind)!(job.ctx, {
        jobId: 'job-1',
        kind: job.kind,
        key: job.key,
        payload: job.payload,
        attempt: 1,
        maxAttempts: 3,
      });
      assert.equal(blobs.written.length, 1);
      assert.match(blobs.written[0]!, /^tenant-a:4:[0-9a-f]{64}:/);

      // Tampering before the next deferred witness runs still reports audit.witness_failed.
      const [first] = await audit.listEntries(ctx);
      const stored = await h.store.get('tenant-a', 'audit_entries', first!.id);
      await h.store.commit({
        tenantId: 'tenant-a',
        writes: [
          {
            kind: 'put',
            collection: 'audit_entries',
            id: first!.id,
            data: { ...first!, eventType: 'grant.revoked' },
            expectedVersion: stored!.version,
          },
        ],
      });
      await h.store.commit({
        tenantId: 'tenant-a',
        events: [5, 6].map((n) => ({
          type: 'grant.issued',
          source: 'action-gate',
          traceId: ctx.traceId,
          payload: { grantId: `g-${n}` },
        })),
      });
      await h.kernel.drainEvents('tenant-a');
      assert.equal(pending.length, 1);
      const tamperedJob = pending.shift()!;
      await runners.get(tamperedJob.kind)!(tamperedJob.ctx, {
        jobId: 'job-2',
        kind: tamperedJob.kind,
        key: tamperedJob.key,
        payload: tamperedJob.payload,
        attempt: 1,
        maxAttempts: 3,
      });
      const failures = await h.store.readEvents({ tenantId: 'tenant-a', types: ['audit.witness_failed'] });
      assert.equal(failures.length, 1);
      assert.equal((failures[0]!.payload as { code: string; witnessSeq: number }).code, 'AUDIT_CHAIN_INVALID');
      assert.equal((failures[0]!.payload as { code: string; witnessSeq: number }).witnessSeq, 6);
      assert.equal(blobs.written.length, 1, 'tampered chain is not witnessed');
    } finally {
      await h.stop();
    }
    assert.deepEqual(released, ['audit-ledger/witness']);
  });
});
