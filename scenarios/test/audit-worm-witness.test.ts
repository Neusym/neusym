import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { AUDIT_PORT, parseAuditWitnessPayload, type AuditEntry, type AuditPort } from '@neusym/contract-audit';
import { BLOBS_PORT, type BlobsEngine } from '@neusym/contract-blobs';
import { GOALS_PORT, type GoalsPort } from '@neusym/contract-goals';
import { PLATFORM_LEVEL_RULES } from '@neusym/contract-levels';
import { NOTIFIER_PORT, type NotifierEngine } from '@neusym/contract-notifier';
import { TASKS_PORT, type TasksPort } from '@neusym/contract-tasks';
import memoryBlobsEngine from '@neusym/engine-blobs-memory';
import inprocBusEngine from '@neusym/engine-bus-inproc';
import scriptedModelEngine from '@neusym/engine-model-scripted';
import cliNotifierEngine from '@neusym/engine-notifier-cli';
import memoryStoreEngine from '@neusym/engine-store-memory';
import memoryTelemetryEngine from '@neusym/engine-telemetry-memory';
import envVaultEngine from '@neusym/engine-vault-env';
import actionGateKit from '@neusym/kit-action-gate';
import artifactsKit from '@neusym/kit-artifacts';
import auditLedgerKit from '@neusym/kit-audit-ledger';
import budgetKit from '@neusym/kit-budget';
import completionGateKit from '@neusym/kit-completion-gate';
import goalsKit from '@neusym/kit-goals';
import harnessKit from '@neusym/kit-harness';
import injectionGuardKit from '@neusym/kit-injection-guard';
import intakeKit from '@neusym/kit-intake';
import observabilityKit from '@neusym/kit-observability';
import operationJournalKit from '@neusym/kit-operation-journal';
import secretsKit from '@neusym/kit-secrets';
import tasksKit from '@neusym/kit-tasks';
import tenancyKit from '@neusym/kit-tenancy';
import toolGatewayKit from '@neusym/kit-tool-gateway';
import validatorsKit from '@neusym/kit-validators';
import { sha256Hex, stableJson, type EngineDefinition } from '@neusym/sdk';
import { createBaseplateHarness } from '@neusym/testkit';

describe('WP 3.3: External WORM Audit Witness & Full-Store Rewrite Detection', () => {
  it('anchors verified audit heads to external blobs + notifier and detects full-chain + head recomputation attacks', async () => {
    const h = await createBaseplateHarness({
      level: 'execute',
      kits: [
        tenancyKit,
        secretsKit,
        injectionGuardKit,
        budgetKit,
        toolGatewayKit,
        goalsKit,
        artifactsKit,
        validatorsKit,
        completionGateKit,
        actionGateKit,
        operationJournalKit,
        auditLedgerKit,
        tasksKit,
        intakeKit,
        harnessKit,
        observabilityKit,
      ],
      engineDefinitions: new Map<string, EngineDefinition>([
        ['store', memoryStoreEngine],
        ['bus', inprocBusEngine],
        ['blobs', memoryBlobsEngine],
        ['notifier', cliNotifierEngine],
        ['vault', envVaultEngine],
        ['model', scriptedModelEngine],
        ['telemetry', memoryTelemetryEngine],
      ]),
      levelRules: PLATFORM_LEVEL_RULES,
      grants: { systemStore: ['tenancy'] },
      kitConfigs: {
        'completion-gate': {
          requireEvidenceArtifacts: false,
        },
        'audit-ledger': {
          witnessRetentionDays: 365,
        },
      },
      runtimeOverrides: { vault: { env: {} }, model: { turns: [] } },
    });

    const tmpDir = mkdtempSync(join(tmpdir(), 'neusym-witness-'));
    try {
      const ctx = h.kernel.createContext({ tenantId: 't-audit', actorId: 'ops-1' });
      const goals = h.kernel.requirePort<GoalsPort>(GOALS_PORT);
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const audit = h.kernel.requirePort<AuditPort>(AUDIT_PORT);
      const blobs = h.kernel.requirePort<BlobsEngine>(BLOBS_PORT);
      const notifier = h.kernel.requirePort<NotifierEngine>(NOTIFIER_PORT);

      const g = await goals.createGoal(ctx, { title: 'Audit compliance target', requireEvidence: false });
      const t1 = await tasks.createTask(ctx, { prompt: 'Check ledger status', goalId: g.id });
      const t2 = await tasks.createTask(ctx, { prompt: 'Verify retention policy', goalId: g.id });
      void t1;
      void t2;
      await h.kernel.drainEvents('t-audit');

      // Anchor external WORM witness!
      const witness = await audit.anchorWitness!(ctx);
      assert.ok(witness);
      assert.ok(witness.seq >= 2);
      assert.ok(witness.blobSha256);
      assert.equal(witness.notified, true);

      // Verify blob & notice stored externally
      const storedBlob = await blobs.get('t-audit', witness.blobSha256!);
      assert.ok(storedBlob);
      assert.equal(new TextDecoder().decode(storedBlob.data), witness.payload);
      const notices = await notifier.listNotices({ tenantId: 't-audit', kind: 'audit_witness' });
      assert.equal(notices.length, 1);

      // Save witness file outside database (simulating immutable external storage)
      const witnessFile = join(tmpDir, 'witness.txt');
      writeFileSync(witnessFile, witness.payload + '\n', 'utf8');
      const parsedAnchor = parseAuditWitnessPayload(witness.payload);
      assert.equal((await audit.verifyChain(ctx, { anchors: [parsedAnchor] })).valid, true);

      // Simulate an attacker with full DB root access rewriting entry #1 AND recomputing EVERY hash + audit_head!
      const entries = await audit.listEntries(ctx);
      let prevHash = 'GENESIS';
      for (const e of entries) {
        const doc = await h.store.get<AuditEntry>('t-audit', 'audit_entries', e.id);
        assert.ok(doc);
        const mutatedEventType = e.seq === 1 ? 'forged.innocent.event' : e.eventType;
        const recomputedHash = sha256Hex(
          stableJson({
            alg: 'sha256',
            seq: e.seq,
            tenantId: e.tenantId,
            eventId: e.eventId,
            eventSeq: e.eventSeq,
            eventType: mutatedEventType,
            source: e.source,
            actorId: e.actorId,
            taskId: e.taskId,
            runId: e.runId,
            traceId: e.traceId,
            policyVersion: e.policyVersion,
            payloadSummary: e.payloadSummary,
            prevHash,
            recordedAt: e.recordedAt,
          })
        );
        const forgedEntry: AuditEntry = {
          ...e,
          eventType: mutatedEventType,
          prevHash,
          hash: recomputedHash,
        };
        await h.store.commit({
          tenantId: 't-audit',
          writes: [
            {
              kind: 'put',
              collection: 'audit_entries',
              id: e.id,
              data: forgedEntry as unknown as Record<string, unknown>,
              expectedVersion: doc.version,
            },
          ],
        });
        prevHash = recomputedHash;
      }
      const headDoc = await h.store.get<Record<string, unknown>>('t-audit', 'audit_head', 'head');
      assert.ok(headDoc);
      await h.store.commit({
        tenantId: 't-audit',
        writes: [
          {
            kind: 'put',
            collection: 'audit_head',
            id: 'head',
            data: {
              ...headDoc.data,
              lastSeq: entries.length,
              lastHash: prevHash,
            },
            expectedVersion: headDoc.version,
          },
        ],
      });

      // Without external witness, the self-consistent recomputed store chain appears valid:
      assert.equal((await audit.verifyChain(ctx)).valid, true);

      // WITH external witness, tampering is IMMEDIATELY caught!
      const verifiedWithWitness = await audit.verifyChain(ctx, { anchors: [parsedAnchor] });
      assert.equal(verifiedWithWitness.valid, false);
      assert.equal(verifiedWithWitness.brokenAtSeq, witness.seq);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
      await h.stop();
    }
  });
});
