import type { DeferredJob } from '@neusym/contract-jobs';
import { RETRIEVAL_PORT, type RetrievalPort } from '@neusym/contract-retrieval';
import { sha256Hex, type RuntimeContext } from '@neusym/sdk';
import { DOC_FENCE_PREFIX, EMBED_JOB_MAX_DOCS, SOURCE_FENCE_PREFIX } from './constants.js';
import { syncFromIndexByIds } from './indexing.js';
import type { EmbedJobPayload, SearchVectorRuntime } from './types.js';

/** Most bytes of document ids one job carries (the jobs@1 payload limit is 16 KiB). */
const EMBED_JOB_MAX_ID_BYTES = 12_000;

/** The fence a source's embeddings are written under, and its deletion advances. */
export const sourceFence = (sourceId: string): string => `${SOURCE_FENCE_PREFIX}${sha256Hex(sourceId)}`;
/** The fence one document's embedding is written under, and its deletion advances. */
export const docFence = (docId: string): string => `${DOC_FENCE_PREFIX}${sha256Hex(docId)}`;

/**
 * Takes `fence` before embeddings are deleted: an embedding job that read the index before this
 * deletion has its write refused (`FENCE_STALE`) and runs again, so it cannot put back what the
 * deletion removed (a revoked or invalidated document, an updated source's old text). Only deferred
 * jobs race a handler; without `jobs@1` the embedding runs in the delivery, after the deletion.
 */
export const fenceOff = async (rt: SearchVectorRuntime, ctx: RuntimeContext, fences: readonly string[]): Promise<void> => {
  if (rt.jobs.deferral === undefined) return;
  const store = rt.handles.storeFor(ctx);
  for (const fence of new Set(fences)) await store.acquireFence(fence);
};

/**
 * Embeds the index documents `docIds` after this delivery: in `jobs@1` jobs the host's workers run
 * (each at most `EMBED_JOB_MAX_DOCS` documents, one `embedding@1` call), so a slow or failing
 * embedding service never holds event delivery. Without `jobs@1` bound, there is no worker to run
 * them, and they are embedded now, as before.
 */
export const embedLater = async (
  rt: SearchVectorRuntime,
  ctx: RuntimeContext,
  fence: string,
  docIds: readonly string[]
): Promise<void> => {
  const deferral = rt.jobs.deferral;
  const ids = [...new Set(docIds)];
  if (ids.length === 0) return;
  if (deferral === undefined) {
    await syncFromIndexByIds(rt, ctx, ids);
    return;
  }
  let batch: string[] = [];
  let bytes = 0;
  const flush = async (): Promise<void> => {
    if (batch.length === 0) return;
    const payload: EmbedJobPayload = { docIds: batch, fence };
    // Keyed by what it embeds: the same documents changing again before the job starts run once.
    await deferral.port.defer(ctx, deferral.token, { key: sha256Hex(JSON.stringify([fence, batch])), payload });
    batch = [];
    bytes = 0;
  };
  for (const id of ids) {
    const size = new TextEncoder().encode(id).length + 3;
    if (batch.length >= EMBED_JOB_MAX_DOCS || (batch.length > 0 && bytes + size > EMBED_JOB_MAX_ID_BYTES)) await flush();
    batch.push(id);
    bytes += size;
  }
  await flush();
};

/**
 * Runs one embedding job under the context of the delivery that deferred it. The fence is read
 * before the index is: a deletion of these documents after that advances it, the write below is
 * refused, and the job runs again from the index as it then is.
 */
export const runEmbedJob = async (
  rt: SearchVectorRuntime,
  ctx: RuntimeContext,
  job: DeferredJob<EmbedJobPayload>
): Promise<void> => {
  const { docIds, fence } = job.payload;
  const epoch = await rt.handles.storeFor(ctx).getFenceEpoch(fence);
  const written = await syncFromIndexByIds(rt, ctx, docIds, undefined, { scope: fence, epoch });
  if (written > 0) {
    // retrieval@1 invalidated its cache when the change was delivered, and a search since then may
    // have cached hits without these embeddings; nothing else tells it they arrived. Like a new
    // source, they can match any cached query.
    await rt.handles.getPort<RetrievalPort>(RETRIEVAL_PORT)?.invalidateCache(ctx);
  }
};
