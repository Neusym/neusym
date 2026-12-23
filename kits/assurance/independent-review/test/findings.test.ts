import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ARTIFACTS_PORT, type ArtifactsPort } from '@neusym/contract-artifacts';
import type { ReviewFinding, ReviewRequestRecord } from '@neusym/contract-review';
import memoryBlobsDriver from '@neusym/driver-blobs-memory';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import memoryStoreDriver from '@neusym/driver-store-memory';
import artifactsKit from '@neusym/kit-artifacts';
import type { DriverDefinition, RuntimeHandles } from '@neusym/sdk';
import { createBaseplateHarness } from '@neusym/testkit';
import { MAX_FINDINGS_ARTIFACT_BYTES } from '../src/constants.js';
import { ensureFindingsArtifact, findingsArtifactKey } from '../src/findings.js';
import type { IndependentReviewRuntime } from '../src/types.js';

const review = (over: Partial<ReviewRequestRecord>): ReviewRequestRecord => ({
  id: 'rev-1',
  tenantId: 't1',
  subjectKind: 'artifact',
  subjectId: 'change',
  bindingHash: 'h',
  artifactDigests: [],
  reviewerCount: 2,
  reviewerTaskIds: ['r1', 'r2'],
  reviewerVerdicts: [
    { reviewerIndex: 0, taskId: 'r1', verdict: 'reject', findings: [{ severity: 'low', summary: 'nit' }, { severity: 'critical', summary: 'SECRET-sk_live_x breaks it' }], recordedAt: 't' },
    { reviewerIndex: 1, taskId: 'r2', verdict: 'approve', findings: [], recordedAt: 't' },
  ],
  status: 'rejected',
  parentTaskId: 'task-a',
  createdAt: 't',
  updatedAt: 't',
  ...over,
});

describe('@neusym/kit-independent-review findings artifact', () => {
  it('saves the findings of a review that was not approved once, on the requesting task, redacted and bounded', async () => {
    const h = await createBaseplateHarness({
      level: 'draft',
      levelRules: [],
      driverDefinitions: new Map<string, DriverDefinition>([
        ['store', memoryStoreDriver],
        ['bus', inprocBusDriver],
        ['blobs', memoryBlobsDriver],
      ]),
      kits: [artifactsKit],
    });
    try {
      const artifacts = h.kernel.requirePort<ArtifactsPort>(ARTIFACTS_PORT);
      const redactor = { redactText: (_ctx: unknown, text: string) => text.replace(/sk_live_\w+/g, '[REDACTED]') };
      const rt = {
        handles: {
          requirePort: () => artifacts,
          getPort: (port: string) => (port === 'redactor@1' ? redactor : undefined),
        } as unknown as RuntimeHandles,
      } as unknown as IndependentReviewRuntime;
      const asTask = (taskId?: string) => h.kernel.createContext({ tenantId: 't1', actorId: 'p', ...(taskId !== undefined ? { taskId } : {}) });

      // None for an approved or pending review, one with no parent task, or another task's context.
      assert.equal(await ensureFindingsArtifact(rt, asTask('task-a'), review({ status: 'approved' })), undefined);
      assert.equal(await ensureFindingsArtifact(rt, asTask('task-a'), review({ status: 'pending' })), undefined);
      assert.equal(await ensureFindingsArtifact(rt, asTask('task-a'), review({ parentTaskId: undefined })), undefined);
      assert.equal(await ensureFindingsArtifact(rt, asTask(undefined), review({})), undefined);
      assert.equal(await ensureFindingsArtifact(rt, asTask('task-b'), review({})), undefined);
      assert.equal((await artifacts.listArtifacts(asTask('task-a'), {})).length, 0);

      // Rejected, timed out or split: one artifact, however often it is asked for.
      const ctx = asTask('task-a');
      const id = await ensureFindingsArtifact(rt, ctx, review({}));
      assert.ok(id);
      assert.equal(await ensureFindingsArtifact(rt, ctx, review({})), id);
      const saved = (await artifacts.getArtifact(ctx, id))!;
      assert.deepEqual([saved.key, saved.kind, saved.taskId, saved.trusted], [findingsArtifactKey('rev-1'), 'data', 'task-a', undefined]);
      const text = (await artifacts.getArtifactContent(ctx, id))!.text!;
      assert.ok(!text.includes('sk_live_x') && text.includes('[REDACTED]'), text);
      const doc = JSON.parse(text) as { reviewers: { findings: ReviewFinding[] }[] };
      assert.deepEqual(doc.reviewers[0]!.findings.map((f) => f.severity), ['critical', 'low'], 'most severe first');
      for (const status of ['timed_out', 'disagreed'] as const) {
        assert.ok(await ensureFindingsArtifact(rt, ctx, review({ id: `rev-${status}`, status })));
      }

      // Past the size bound the least severe findings go first.
      const many = (severity: ReviewFinding['severity']) => Array.from({ length: 32 }, (_, i) => ({ severity, summary: `${severity}-${i}-${'x'.repeat(4_800)}` }));
      const big = review({
        id: 'rev-big',
        reviewerCount: 5,
        reviewerVerdicts: [0, 1, 2, 3, 4].map((i) => ({
          reviewerIndex: i,
          taskId: `r${i}`,
          verdict: 'reject' as const,
          findings: [...many('low').slice(0, 16), ...many('critical').slice(0, 16)],
          recordedAt: 't',
        })),
      });
      const bigText = (await artifacts.getArtifactContent(ctx, (await ensureFindingsArtifact(rt, ctx, big))!))!.text!;
      assert.ok(Buffer.byteLength(bigText, 'utf8') <= MAX_FINDINGS_ARTIFACT_BYTES);
      const bigDoc = JSON.parse(bigText) as { truncated?: boolean; reviewers: { findings: ReviewFinding[] }[] };
      assert.equal(bigDoc.truncated, true);
      const kept = bigDoc.reviewers.flatMap((r) => r.findings);
      assert.equal(kept.filter((f) => f.severity === 'critical').length, 80, 'every critical finding is kept');

      // With saveFindings "always", an approved review's notes are saved too; one with none saves empty
      // lists, so a later step that reads the notes finds them.
      const always = { ...rt, saveApprovedFindings: true } as IndependentReviewRuntime;
      const approvedVerdicts = (findings: ReviewFinding[]) =>
        [0, 1].map((i) => ({ reviewerIndex: i, taskId: `r${i}`, verdict: 'approve' as const, findings: i === 0 ? findings : [], recordedAt: 't' }));
      const clean = review({ id: 'rev-clean', status: 'approved', reviewerVerdicts: approvedVerdicts([]) });
      assert.equal(await ensureFindingsArtifact(rt, ctx, clean), undefined);
      const cleanDoc = JSON.parse((await artifacts.getArtifactContent(ctx, (await ensureFindingsArtifact(always, ctx, clean))!))!.text!) as { status: string; reviewers: { findings: unknown[] }[] };
      assert.deepEqual([cleanDoc.status, cleanDoc.reviewers.map((r) => r.findings)], ['approved', [[], []]]);
      const noted = review({ id: 'rev-noted', status: 'approved', reviewerVerdicts: approvedVerdicts([{ severity: 'low', summary: 'rename it' }]) });
      assert.equal(await ensureFindingsArtifact(rt, ctx, noted), undefined, 'not by default');
      const notedId = await ensureFindingsArtifact(always, ctx, noted);
      assert.ok(notedId);
      assert.equal(await ensureFindingsArtifact(always, ctx, noted), notedId, 'one per review');
      assert.match((await artifacts.getArtifactContent(ctx, notedId))!.text!, /rename it/);
    } finally {
      await h.stop();
    }
  });
});
