import {
  ARTIFACTS_CONTRACT,
  ARTIFACTS_EVENTS,
  ARTIFACTS_PORT,
  EVENT_ARTIFACT_CREATED,
  type ArtifactCreatedPayload,
  type ArtifactKind,
  type ArtifactRecord,
  type ArtifactWithContent,
  type ArtifactsPort,
  type ListArtifactsFilter,
  type SaveArtifactInput,
  type SaveArtifactResult,
} from '@neusym/contract-artifacts';
import { BLOBS_CONTRACT, BLOBS_PORT, type BlobsKitPort } from '@neusym/contract-blobs';
import { SECRETS_CONTRACT, SECRETS_PORT, type SecretsPort } from '@neusym/contract-secrets';
import { TASKS_CONTRACT, TASKS_PORT, type TasksPort } from '@neusym/contract-tasks';
import { TOOLS_CONTRACT, TOOLS_PORT, type ToolsPort } from '@neusym/contract-tools';
import {
  StoreError,
  stableHash,
  type KitDefinition,
  type KitManifest,
  type RuntimeContext,
} from '@neusym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const ARTIFACTS_KIT: KitManifest = kitJson as KitManifest;

const ARTIFACTS_COLLECTION = 'artifacts' as const;
const ARTIFACT_HEADS_COLLECTION = 'artifact_heads' as const;
const VALID_KINDS: ReadonlySet<ArtifactKind> = new Set(['draft', 'evidence', 'report', 'data']);
const MAX_CAS_RETRIES = 24;

async function casRetryDelay(attempt: number, seed: string): Promise<void> {
  const capMs = Math.min(150, 25 * Math.pow(1.5, Math.min(attempt, 6)));
  const bucket = parseInt(stableHash([seed, attempt]).slice(0, 8), 16) / 0x1_0000_0000;
  const delayMs = 2 + Math.floor(bucket * Math.max(1, capMs - 1));
  await new Promise<void>((resolve) => {
    setTimeout(resolve, delayMs);
  });
}

interface ArtifactHead {
  readonly key: string;
  readonly latestVersion: number;
  readonly latestArtifactId: string;
  readonly latestSha256: string;
  readonly latestKind: ArtifactKind;
  readonly updatedAt: string;
}

function isCasConflict(err: unknown): boolean {
  return err instanceof StoreError && err.code === 'CAS_CONFLICT';
}

function headDocId(key: string): string {
  return `head_${stableHash(key)}`;
}

function isTextContentType(contentType: string): boolean {
  const lower = contentType.toLowerCase();
  return lower.startsWith('text/') || lower.includes('json') || lower.includes('xml') || lower.includes('yaml');
}

export const artifactsKit: KitDefinition = {
  manifest: ARTIFACTS_KIT,
  contracts: {
    ports: [ARTIFACTS_CONTRACT, BLOBS_CONTRACT, SECRETS_CONTRACT, TASKS_CONTRACT, TOOLS_CONTRACT],
    events: ARTIFACTS_EVENTS,
  },
  create(handles) {
    const blobs = handles.requirePort<BlobsKitPort>(BLOBS_PORT);

    /**
     * Whether `ctx` (and the task it names) is evaluation work: a non-live mode, or a task that is a
     * sandbox trial or was created in a non-live mode. What such work saves is `evalInternal`; only
     * such work (or a caller outside any task) may see it.
     */
    const isEvalWork = async (ctx: RuntimeContext, taskId: string | undefined): Promise<boolean> => {
      if ((ctx.mode ?? 'live') !== 'live') return true;
      if (taskId === undefined) return false;
      const task = await handles.getPort<TasksPort>(TASKS_PORT)?.getTask(ctx, taskId);
      return task !== undefined && (task.evalTrial !== undefined || (task.mode ?? 'live') !== 'live');
    };
    /** Whether `ctx` may see evaluation artifacts: anything outside a task run, or evaluation work. */
    const seesEvalArtifacts = async (ctx: RuntimeContext): Promise<boolean> =>
      ctx.taskId === undefined || (await isEvalWork(ctx, ctx.taskId));

    const artifactsPort: ArtifactsPort = {
      async saveArtifact(ctx: RuntimeContext, input: SaveArtifactInput): Promise<SaveArtifactResult> {
        const key = input.key.trim();
        if (key.length === 0) {
          throw new Error('Artifact key must be a non-empty string.');
        }
        const kind: ArtifactKind = input.kind ?? 'draft';
        if (!VALID_KINDS.has(kind)) {
          throw new Error(`Invalid artifact kind "${String(kind)}".`);
        }

        const secrets = handles.getPort<SecretsPort>(SECRETS_PORT);
        let safeContent: string | Uint8Array = input.content;
        if (secrets) {
          if (typeof input.content === 'string') {
            safeContent = secrets.redactText(ctx, input.content);
          } else if (input.contentType === undefined || isTextContentType(input.contentType)) {
            const decoded = new TextDecoder().decode(input.content);
            const redacted = secrets.redactText(ctx, decoded);
            if (redacted !== decoded) {
              safeContent = new TextEncoder().encode(redacted);
            }
          }
        }
        const safeMetadata =
          input.metadata !== undefined
            ? secrets
              ? (secrets.redactValue(ctx, input.metadata) as Readonly<Record<string, unknown>>)
              : { ...input.metadata }
            : undefined;

        const storedBlob = await blobs.put(
          ctx,
          ctx.tenantId,
          safeContent,
          input.contentType !== undefined ? { contentType: input.contentType } : undefined
        );

        const store = handles.storeFor(ctx);
        const hId = headDocId(key);
        const evalInternal = await isEvalWork(ctx, input.taskId ?? ctx.taskId);

        for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt++) {
          const existingHead = await store.get<ArtifactHead>(ARTIFACT_HEADS_COLLECTION, hId);

          // Content-addressed deduplication: identical content, kind and trust on the latest version
          // returns that version.
          if (
            existingHead &&
            existingHead.data.latestSha256 === storedBlob.sha256 &&
            existingHead.data.latestKind === kind
          ) {
            const latest = await store.get<ArtifactRecord>(ARTIFACTS_COLLECTION, existingHead.data.latestArtifactId);
            if (
              latest &&
              (latest.data.trusted === true) === (input.trusted === true) &&
              (latest.data.evalInternal === true) === evalInternal
            ) {
              return { artifact: latest.data, deduplicated: true };
            }
          }

          const nextVersion = (existingHead?.data.latestVersion ?? 0) + 1;
          const id = `art_${stableHash([key, nextVersion, storedBlob.sha256]).slice(0, 16)}`;
          const now = ctx.nowIso();
          const taskId = input.taskId ?? ctx.taskId;
          const runId = input.runId ?? ctx.runId;

          const record: ArtifactRecord = {
            id,
            key,
            version: nextVersion,
            tenantId: ctx.tenantId,
            kind,
            contentType: storedBlob.contentType,
            sha256: storedBlob.sha256,
            sizeBytes: storedBlob.sizeBytes,
            ...(taskId !== undefined ? { taskId } : {}),
            ...(runId !== undefined ? { runId } : {}),
            ...(input.goalId !== undefined ? { goalId: input.goalId } : {}),
            ...(input.evidenceIds !== undefined ? { evidenceIds: [...input.evidenceIds] } : {}),
            ...(safeMetadata !== undefined ? { metadata: safeMetadata } : {}),
            ...(input.trusted === true ? { trusted: true as const } : {}),
            ...(evalInternal ? { evalInternal: true as const } : {}),
            ...(existingHead ? { previousVersionId: existingHead.data.latestArtifactId } : {}),
            createdAt: now,
          };

          const nextHead: ArtifactHead = {
            key,
            latestVersion: nextVersion,
            latestArtifactId: id,
            latestSha256: storedBlob.sha256,
            latestKind: kind,
            updatedAt: now,
          };

          const createdPayload: ArtifactCreatedPayload = {
            artifactId: record.id,
            key: record.key,
            version: record.version,
            kind: record.kind,
            sha256: record.sha256,
            sizeBytes: record.sizeBytes,
            ...(record.taskId !== undefined ? { taskId: record.taskId } : {}),
            ...(record.runId !== undefined ? { runId: record.runId } : {}),
            ...(record.goalId !== undefined ? { goalId: record.goalId } : {}),
            ...(record.trusted === true ? { trusted: true as const } : {}),
          };

          try {
            await store.commit({
              writes: [
                {
                  kind: 'put',
                  collection: ARTIFACTS_COLLECTION,
                  id,
                  data: record as unknown as Record<string, unknown>,
                  expectedVersion: 0,
                },
                {
                  kind: 'put',
                  collection: ARTIFACT_HEADS_COLLECTION,
                  id: hId,
                  data: nextHead as unknown as Record<string, unknown>,
                  expectedVersion: existingHead?.version ?? 0,
                },
              ],
              events: [
                {
                  type: EVENT_ARTIFACT_CREATED,
                  source: ARTIFACTS_KIT.id,
                  traceId: ctx.traceId,
                  payload: createdPayload,
                },
              ],
            });
            return { artifact: record, deduplicated: false };
          } catch (err) {
            if (isCasConflict(err) && attempt + 1 < MAX_CAS_RETRIES) {
              await casRetryDelay(attempt, `${ctx.runId ?? ctx.taskId ?? ctx.traceId}:${hId}`);
              continue;
            }
            if (isCasConflict(err)) break;
            throw err;
          }
        }

        throw new Error(`Failed to save artifact "${key}" after ${MAX_CAS_RETRIES} concurrent CAS attempts.`);
      },

      async getArtifact(ctx: RuntimeContext, id: string): Promise<ArtifactRecord | undefined> {
        const doc = await handles.storeFor(ctx).get<ArtifactRecord>(ARTIFACTS_COLLECTION, id);
        if (doc?.data.evalInternal === true && !(await seesEvalArtifacts(ctx))) return undefined;
        return doc?.data;
      },

      async getArtifactContent(ctx: RuntimeContext, id: string): Promise<ArtifactWithContent | undefined> {
        const artifact = await artifactsPort.getArtifact(ctx, id);
        if (!artifact) return undefined;
        const blob = await blobs.get(ctx, ctx.tenantId, artifact.sha256);
        if (!blob) return undefined;
        return {
          artifact,
          content: blob.data,
          ...(isTextContentType(artifact.contentType) ? { text: new TextDecoder().decode(blob.data) } : {}),
        };
      },

      async getLatestByKey(ctx: RuntimeContext, key: string): Promise<ArtifactRecord | undefined> {
        const store = handles.storeFor(ctx);
        const trimmedKey = key.trim();
        const head = await store.get<ArtifactHead>(ARTIFACT_HEADS_COLLECTION, headDocId(trimmedKey));
        if (!head) return undefined;
        const doc = await store.get<ArtifactRecord>(ARTIFACTS_COLLECTION, head.data.latestArtifactId);
        if (doc?.data.evalInternal === true && !(await seesEvalArtifacts(ctx))) return undefined;
        return doc?.data;
      },

      async listVersions(ctx: RuntimeContext, key: string): Promise<readonly ArtifactRecord[]> {
        const trimmedKey = key.trim();
        const docs = await handles
          .storeFor(ctx)
          .query<ArtifactRecord>(ARTIFACTS_COLLECTION, { index: 'by_key', values: [trimmedKey] });
        const seesEval = await seesEvalArtifacts(ctx);
        return docs
          .map((d) => d.data)
          .filter((a) => seesEval || a.evalInternal !== true)
          .sort((a, b) => a.version - b.version);
      },

      async listArtifacts(ctx: RuntimeContext, filter?: ListArtifactsFilter): Promise<readonly ArtifactRecord[]> {
        if (filter?.limit !== undefined && (!Number.isInteger(filter.limit) || filter.limit < 1)) {
          throw new Error(`listArtifacts limit must be a positive integer, got ${String(filter.limit)}.`);
        }
        const store = handles.storeFor(ctx);
        const filterKey = filter?.key?.trim();
        const querySpec =
          filterKey !== undefined
            ? { index: 'by_key', values: [filterKey] as const }
            : filter?.taskId !== undefined
              ? { index: 'by_task', values: [filter.taskId] as const }
              : filter?.goalId !== undefined
                ? { index: 'by_goal', values: [filter.goalId] as const }
                : { index: 'by_tenant', values: [ctx.tenantId] as const };

        const seesEval = await seesEvalArtifacts(ctx);
        const matches = (a: ArtifactRecord): boolean => {
          if (a.evalInternal === true && !seesEval) return false;
          if (filterKey !== undefined && a.key !== filterKey) return false;
          if (filter?.taskId !== undefined && a.taskId !== filter.taskId) return false;
          if (filter?.goalId !== undefined && a.goalId !== filter.goalId) return false;
          if (filter?.kind !== undefined && a.kind !== filter.kind) return false;
          return true;
        };

        const bounded = filter?.limit !== undefined || filter?.afterId !== undefined;
        if (bounded) {
          const limit = filter?.limit ?? 200;
          const hasSecondaryFilter =
            (filterKey !== undefined && (filter?.taskId !== undefined || filter?.goalId !== undefined)) ||
            (filter?.taskId !== undefined && filter?.goalId !== undefined) ||
            filter?.kind !== undefined;
          const pageSize = hasSecondaryFilter ? Math.min(Math.max(limit * 2, 50), 256) : limit;
          const out: ArtifactRecord[] = [];
          let cursor = filter?.afterId;

          for (;;) {
            const docs = await store.query<ArtifactRecord>(ARTIFACTS_COLLECTION, {
              index: querySpec.index,
              values: querySpec.values,
              order: 'desc',
              ...(cursor !== undefined ? { afterId: cursor } : {}),
              limit: pageSize,
            });
            if (docs.length === 0) break;
            for (const doc of docs) {
              if (matches(doc.data)) {
                out.push(doc.data);
                if (out.length >= limit) return out;
              }
            }
            if (docs.length < pageSize) break;
            cursor = docs[docs.length - 1]!.id;
          }
          return out;
        }

        const docs = await store.query<ArtifactRecord>(ARTIFACTS_COLLECTION, {
          index: querySpec.index,
          values: querySpec.values,
        });
        return docs
          .map((d) => d.data)
          .filter(matches)
          .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : a.version - b.version));
      },
    };

    return {
      ports: {
        [ARTIFACTS_PORT]: artifactsPort,
      },
      start() {
        const tools = handles.getPort<ToolsPort>(TOOLS_PORT);
        if (!tools) return;

        if (!tools.getTool('artifacts.save')) {
          tools.registerTool({
            name: 'artifacts.save',
            description: 'Save a versioned immutable draft or evidence artifact (deduplicates identical content).',
            effect: 'draft',
            inputSchema: {
              type: 'object',
              required: ['key', 'content'],
              additionalProperties: false,
              properties: {
                key: { type: 'string', minLength: 1 },
                content: { type: 'string' },
                kind: { type: 'string', enum: ['draft', 'evidence', 'report', 'data'] },
                contentType: { type: 'string', minLength: 1 },
                goalId: { type: 'string', minLength: 1 },
              },
            },
            async execute(args, env) {
              const saved = await artifactsPort.saveArtifact(env.ctx, {
                key: args.key as string,
                content: args.content as string,
                ...(args.kind !== undefined ? { kind: args.kind as ArtifactKind } : {}),
                ...(args.contentType !== undefined ? { contentType: args.contentType as string } : {}),
                ...(args.goalId !== undefined ? { goalId: args.goalId as string } : {}),
              });
              return {
                untrusted: false,
                data: {
                  artifactId: saved.artifact.id,
                  key: saved.artifact.key,
                  version: saved.artifact.version,
                  kind: saved.artifact.kind,
                  sha256: saved.artifact.sha256,
                  deduplicated: saved.deduplicated,
                },
              };
            },
          });
        }

        if (!tools.getTool('artifacts.read')) {
          tools.registerTool({
            name: 'artifacts.read',
            description: 'Read a stored artifact by id or latest version by key.',
            effect: 'read',
            inputSchema: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string', minLength: 1 },
                key: { type: 'string', minLength: 1 },
              },
            },
            async execute(args, env) {
              const id =
                typeof args.id === 'string'
                  ? args.id
                  : typeof args.key === 'string'
                    ? (await artifactsPort.getLatestByKey(env.ctx, args.key))?.id
                    : undefined;
              if (!id) {
                return { untrusted: false, data: { found: false } };
              }
              const loaded = await artifactsPort.getArtifactContent(env.ctx, id);
              if (!loaded) {
                return { untrusted: false, data: { found: false } };
              }
              return {
                // review #76: an artifact's content is as trustworthy as whoever saved it vouched.
                untrusted: loaded.artifact.trusted !== true,
                data: {
                  found: true,
                  artifactId: loaded.artifact.id,
                  key: loaded.artifact.key,
                  version: loaded.artifact.version,
                  kind: loaded.artifact.kind,
                  sha256: loaded.artifact.sha256,
                  ...(loaded.text !== undefined ? { text: loaded.text } : {}),
                },
              };
            },
          });
        }
      },
    };
  },
};

export function createArtifactsKit(): KitDefinition {
  return artifactsKit;
}

export default artifactsKit;
