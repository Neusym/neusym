import assert from 'node:assert/strict';
import type { EventContract, PortContract, RuntimeContext } from '@neusym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const ARTIFACTS_PORT = 'artifacts@1' as const;
export const EVENT_ARTIFACT_CREATED = 'artifact.created' as const;

export const ARTIFACTS_EVENTS: readonly EventContract[] = (contractJson.events ?? []) as readonly EventContract[];

export interface ArtifactCreatedPayload {
  readonly artifactId: string;
  readonly key: string;
  readonly version: number;
  readonly kind: ArtifactKind;
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly taskId?: string;
  readonly runId?: string;
  readonly goalId?: string;
  readonly trusted?: true;
}

export const ARTIFACTS_CONTRACT: PortContract = {
  port: ARTIFACTS_PORT,
  kind: 'kit',
  capabilities: contractJson.capabilities,
  readMembers: contractJson.readMembers,
  description: contractJson.description,
};

export type ArtifactKind = 'draft' | 'evidence' | 'report' | 'data';

/**
 * `ArtifactRecord.metadata` key naming the tool whose result an evidence artifact holds, set by the
 * trusted code that ran the tool and saved the result (procedure-executor stamps every evidence
 * artifact it saves). A gate that accepts evidence saved by another task checks it against the tools
 * its policy names, so the trusted result of one tool never stands in for another's.
 */
export const ARTIFACT_METADATA_PRODUCED_BY_TOOL = 'producedByTool' as const;

export interface ArtifactRecord {
  readonly id: string;
  /** Logical key within the tenant (e.g. `drafts/summary.md`). */
  readonly key: string;
  /** Monotonic immutable version number for this key (1, 2, 3, ...). */
  readonly version: number;
  readonly tenantId: string;
  readonly kind: ArtifactKind;
  readonly contentType: string;
  /** Content-addressed SHA-256 digest in `blobs@1`. */
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly taskId?: string;
  readonly runId?: string;
  readonly goalId?: string;
  readonly evidenceIds?: readonly string[];
  readonly metadata?: Readonly<Record<string, unknown>>;
  /**
   * Set when the saver vouched for the content (review #76). Anything else, which is everything an
   * agent saves through the `artifacts.save` tool and every artifact saved before the flag existed,
   * is untrusted: `artifacts.read` hands it to the model as untrusted data, which taints the run.
   */
  readonly trusted?: true;
  /**
   * Saved by evaluation work: a run in a non-live mode (an `evals` replay is `shadow`) or a task of a
   * live sandbox trial (`evalTrial`). A live task's run never sees it (not listed, not read), so
   * held-out cases and their outputs cannot leak into the work they are meant to judge. Set by the
   * provider from the saving context, never by the caller.
   */
  readonly evalInternal?: true;
  readonly previousVersionId?: string;
  readonly createdAt: string;
}

export interface SaveArtifactInput {
  key: string;
  kind?: ArtifactKind;
  content: string | Uint8Array;
  contentType?: string;
  taskId?: string;
  runId?: string;
  goalId?: string;
  evidenceIds?: readonly string[];
  metadata?: Readonly<Record<string, unknown>>;
  /**
   * The caller vouches for the content (a host saving an operator's document, say). Never set from
   * model output: what a run writes may carry what the run read. Default untrusted.
   */
  trusted?: boolean;
}

export interface SaveArtifactResult {
  readonly artifact: ArtifactRecord;
  /** True when the latest version for `key` already stored identical content (same SHA-256). */
  readonly deduplicated: boolean;
}

export interface ArtifactWithContent {
  readonly artifact: ArtifactRecord;
  readonly content: Uint8Array;
  readonly text?: string;
}

export interface ListArtifactsFilter {
  key?: string;
  taskId?: string;
  goalId?: string;
  kind?: ArtifactKind;
  /** Maximum number of records returned (uses descending `id` order when `limit` or `afterId` is given). */
  limit?: number;
  /** Keyset cursor: returns only artifacts strictly after `afterId` in descending `id` order. */
  afterId?: string;
}

export interface ArtifactsPort {
  saveArtifact(ctx: RuntimeContext, input: SaveArtifactInput): Promise<SaveArtifactResult>;
  getArtifact(ctx: RuntimeContext, id: string): Promise<ArtifactRecord | undefined>;
  getArtifactContent(ctx: RuntimeContext, id: string): Promise<ArtifactWithContent | undefined>;
  getLatestByKey(ctx: RuntimeContext, key: string): Promise<ArtifactRecord | undefined>;
  listVersions(ctx: RuntimeContext, key: string): Promise<readonly ArtifactRecord[]>;
  listArtifacts(ctx: RuntimeContext, filter?: ListArtifactsFilter): Promise<readonly ArtifactRecord[]>;
}

export interface ArtifactsContractFixture {
  artifacts: ArtifactsPort;
  ctx: RuntimeContext;
  otherTenantCtx: RuntimeContext;
  cleanup?: () => Promise<void> | void;
}

export interface ArtifactsContractCase {
  name: string;
  run(): Promise<void>;
}

export function buildArtifactsContractCases(
  createFixture: () => Promise<ArtifactsContractFixture> | ArtifactsContractFixture
): readonly ArtifactsContractCase[] {
  return [
    {
      name: 'saves artifact v1, deduplicates identical repeat save, and creates immutable v2 on edit',
      run: async () => {
        const fixture = await createFixture();
        try {
          const v1 = await fixture.artifacts.saveArtifact(fixture.ctx, {
            key: 'reports/summary.md',
            kind: 'draft',
            content: 'Initial draft v1',
            taskId: 'task-1',
          });
          assert.equal(v1.deduplicated, false);
          assert.equal(v1.artifact.version, 1);
          assert.equal(v1.artifact.kind, 'draft');

          // Identical save deduplicates without bumping version
          const dup = await fixture.artifacts.saveArtifact(fixture.ctx, {
            key: 'reports/summary.md',
            kind: 'draft',
            content: 'Initial draft v1',
            taskId: 'task-1',
          });
          assert.equal(dup.deduplicated, true);
          assert.equal(dup.artifact.id, v1.artifact.id);
          assert.equal(dup.artifact.version, 1);

          // Edit creates immutable v2 while preserving v1
          const v2 = await fixture.artifacts.saveArtifact(fixture.ctx, {
            key: 'reports/summary.md',
            kind: 'draft',
            content: 'Revised draft v2',
            taskId: 'task-1',
          });
          assert.equal(v2.deduplicated, false);
          assert.equal(v2.artifact.version, 2);
          assert.equal(v2.artifact.previousVersionId, v1.artifact.id);
          assert.notEqual(v2.artifact.sha256, v1.artifact.sha256);

          const v1Content = await fixture.artifacts.getArtifactContent(fixture.ctx, v1.artifact.id);
          const v2Content = await fixture.artifacts.getArtifactContent(fixture.ctx, v2.artifact.id);
          assert.equal(v1Content?.text, 'Initial draft v1');
          assert.equal(v2Content?.text, 'Revised draft v2');

          const versions = await fixture.artifacts.listVersions(fixture.ctx, 'reports/summary.md');
          assert.deepEqual(
            versions.map((a) => a.version),
            [1, 2]
          );
          assert.equal((await fixture.artifacts.getLatestByKey(fixture.ctx, 'reports/summary.md'))?.id, v2.artifact.id);
        } finally {
          await fixture.cleanup?.();
        }
      },
    },
    {
      name: 'isolates artifacts by tenant and filters by taskId and kind',
      run: async () => {
        const fixture = await createFixture();
        try {
          const ev = await fixture.artifacts.saveArtifact(fixture.ctx, {
            key: 'evidence/check-1.json',
            kind: 'evidence',
            content: '{"ok":true}',
            contentType: 'application/json',
            taskId: 'task-42',
            goalId: 'goal-7',
          });
          await fixture.artifacts.saveArtifact(fixture.ctx, {
            key: 'drafts/note.txt',
            kind: 'draft',
            content: 'note',
            taskId: 'task-42',
          });

          const evidenceOnly = await fixture.artifacts.listArtifacts(fixture.ctx, {
            taskId: 'task-42',
            kind: 'evidence',
          });
          assert.deepEqual(
            evidenceOnly.map((a) => a.id),
            [ev.artifact.id]
          );

          // Tenant B cannot see Tenant A's artifact
          assert.equal(await fixture.artifacts.getArtifact(fixture.otherTenantCtx, ev.artifact.id), undefined);
          assert.equal(await fixture.artifacts.getLatestByKey(fixture.otherTenantCtx, 'evidence/check-1.json'), undefined);
        } finally {
          await fixture.cleanup?.();
        }
      },
    },
  ];
}
