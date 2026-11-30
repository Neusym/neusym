import type { RuntimeContext, WriteOp } from '@neusym/sdk';
import { INTAKE_RECORDS_COLLECTION, INTENT_HEADS_COLLECTION } from './constants.js';
import { intentHeadId } from './helpers.js';
import type { IntakeRuntime, StoredIntakeRecord, StoredIntentHead } from './types.js';

/** The newest accepted timestamp of one producer's intent, and the head version to write against. */
export interface IntentHeadRead {
  readonly id: string;
  readonly version: number;
  readonly newestMs: number;
}

/**
 * Reads the newest accepted timestamp of `(kind, source, intentKey)` from its head document, one
 * read however many events the intent has had. An intent with no head yet (new, or last accepted
 * before heads existed) is ordered against its stored records once; the admission that follows
 * writes its head.
 */
export const readIntentHead = async (
  rt: IntakeRuntime,
  ctx: RuntimeContext,
  kind: StoredIntentHead['kind'],
  source: string,
  intentKey: string
): Promise<IntentHeadRead> => {
  const store = rt.handles.storeFor(ctx);
  const id = intentHeadId(kind, source, intentKey);
  const head = await store.get<StoredIntentHead>(INTENT_HEADS_COLLECTION, id);
  if (head) return { id, version: head.version, newestMs: head.data.newestEventTimestampMs };
  const records = await store.query<StoredIntakeRecord>(INTAKE_RECORDS_COLLECTION, {
    index: 'by_intent',
    values: [intentKey],
  });
  const newestMs = records
    .filter(
      (d) =>
        d.data.source === source && (kind === 'external_event') === (d.data.kind === 'external_event')
    )
    .reduce((max, d) => (d.data.eventTimestampMs > max ? d.data.eventTimestampMs : max), -Infinity);
  return { id, version: 0, newestMs };
};

/** The write that moves an intent's head to an accepted event, against the head version read. */
export const intentHeadWrite = (
  ctx: RuntimeContext,
  head: IntentHeadRead,
  kind: StoredIntentHead['kind'],
  source: string,
  intentKey: string,
  eventTimestampMs: number
): WriteOp => {
  const data: StoredIntentHead = {
    id: head.id,
    kind,
    source,
    intentKey,
    newestEventTimestampMs: Math.max(head.newestMs, eventTimestampMs),
    updatedAtMs: ctx.nowMs(),
  };
  return {
    kind: 'put',
    collection: INTENT_HEADS_COLLECTION,
    id: head.id,
    data: data as unknown as Record<string, unknown>,
    expectedVersion: head.version,
  };
};
