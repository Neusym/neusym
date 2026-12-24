import type { EVENT_MODEL_LIMIT_REACHED, ModelLimitReachedPayload } from '@neusym/contract-executor';
import { sha256Hex, type RuntimeContext, type TenantStoreView } from '@neusym/sdk';
import { withCasRetry } from './cas.js';

/** `executor@1`'s event (this lib takes contract types only: the type keeps the name in step). */
const MODEL_LIMIT_REACHED: typeof EVENT_MODEL_LIMIT_REACHED = 'model.limit_reached';

/**
 * Per tenant, the model provider limits executors met, one document per limited route (a CLI
 * adapter, a model driver): until `untilMs`, no run for that route calls it. An `executor@1`
 * provider that handles limits declares this collection (no indexes), as it does `agent_defs`.
 */
export const PROVIDER_LIMITS_COLLECTION = 'provider_limits' as const;

/** The shortest wait a limit imposes: a reset time already past (clock skew) still waits this long. */
export const MIN_PROVIDER_LIMIT_WAIT_MS = 1_000;

/** The store reads and writes these helpers make: a kit's `handles.storeFor(ctx)`. */
export type ProviderLimitStore = Pick<TenantStoreView, 'get' | 'commit'>;

export interface StoredProviderLimit {
  /** What met the limit: a CLI adapter name, or `model:<driver model id>`. */
  readonly adapter: string;
  /** Runs for the route wait until then (epoch ms). */
  readonly untilMs: number;
  /** When the provider said the limit resets (epoch ms), when it said. */
  readonly resetsAtMs?: number;
  /** When this limit was first met (epoch ms). */
  readonly sinceMs: number;
  /** Which signal said so (a matched error code, a model error code). */
  readonly signal: string;
  readonly taskId: string;
  readonly runId: string;
}

export interface RecordProviderLimitInput {
  readonly adapter: string;
  readonly signal: string;
  readonly resetsAtMs?: number;
  /** The wait when the provider gave no reset time. */
  readonly waitMs: number;
  /** The longest wait, whatever reset time was given. */
  readonly maxWaitMs: number;
  /** The halt code runs are requeued with, carried on the event. */
  readonly code: string;
  /** The kit publishing `model.limit_reached` (its manifest id). */
  readonly source: string;
  readonly taskId: string;
  readonly runId: string;
  readonly goalId?: string;
  readonly scopeId?: string;
}

/** The last moment a `Date` can hold (epoch ms). */
const LAST_DATE_MS = 8.64e15;

/**
 * When a limit resets, as a provider said it, or undefined when it is no moment at all (not a number,
 * or past the last date there is): the wait without a reset time applies then.
 */
export const readableResetTime = (resetsAtMs: number | undefined): number | undefined =>
  resetsAtMs !== undefined && resetsAtMs >= 0 && resetsAtMs <= LAST_DATE_MS ? resetsAtMs : undefined;

const limitDocId = (adapter: string): string => `limit_${sha256Hex(adapter).slice(0, 32)}`;

/** The limit known for `adapter` while it still holds, else undefined. */
export async function activeProviderLimit(
  store: ProviderLimitStore,
  ctx: RuntimeContext,
  adapter: string
): Promise<StoredProviderLimit | undefined> {
  const doc = await store.get<StoredProviderLimit>(PROVIDER_LIMITS_COLLECTION, limitDocId(adapter));
  return doc !== undefined && doc.data.untilMs > ctx.nowMs() ? doc.data : undefined;
}

/**
 * Records a limit a run met and returns until when runs for the route wait: the reset time
 * (`waitMs` from now when there is none), at least `MIN_PROVIDER_LIMIT_WAIT_MS` and at most
 * `maxWaitMs` away. The first run to meet a limit (none known, or the known one has passed)
 * publishes `model.limit_reached` in the same commit as the record, so a limit is announced once
 * however many runs meet it at the same time; a later run that meets it extends the wait when its
 * reset time is later.
 */
export async function recordProviderLimit(
  store: ProviderLimitStore,
  ctx: RuntimeContext,
  input: RecordProviderLimitInput
): Promise<number> {
  const id = limitDocId(input.adapter);
  const resetsAtMs = readableResetTime(input.resetsAtMs);
  return withCasRetry({ attempts: 5, seed: `${input.runId}:${id}` }, async () => {
    const nowMs = ctx.nowMs();
    const wanted = resetsAtMs ?? nowMs + input.waitMs;
    const untilMs = Math.min(nowMs + input.maxWaitMs, Math.max(nowMs + MIN_PROVIDER_LIMIT_WAIT_MS, wanted));
    const existing = await store.get<StoredProviderLimit>(PROVIDER_LIMITS_COLLECTION, id);
    const ongoing = existing !== undefined && existing.data.untilMs > nowMs ? existing.data : undefined;
    if (ongoing !== undefined && ongoing.untilMs >= untilMs) return ongoing.untilMs;
    const next: StoredProviderLimit = {
      adapter: input.adapter,
      untilMs,
      ...(resetsAtMs !== undefined ? { resetsAtMs } : {}),
      sinceMs: ongoing?.sinceMs ?? nowMs,
      signal: input.signal,
      taskId: input.taskId,
      runId: input.runId,
    };
    const payload: ModelLimitReachedPayload = {
      taskId: input.taskId,
      runId: input.runId,
      ...(input.goalId !== undefined ? { goalId: input.goalId } : {}),
      ...(input.scopeId !== undefined ? { scopeId: input.scopeId } : {}),
      adapter: input.adapter,
      code: input.code,
      ...(resetsAtMs !== undefined ? { resetsAt: new Date(resetsAtMs).toISOString() } : {}),
      waitUntil: new Date(untilMs).toISOString(),
    };
    await store.commit({
      writes: [
        {
          kind: 'put',
          collection: PROVIDER_LIMITS_COLLECTION,
          id,
          data: next as unknown as Record<string, unknown>,
          expectedVersion: existing?.version ?? 0,
        },
      ],
      ...(ongoing === undefined
        ? { events: [{ type: MODEL_LIMIT_REACHED, source: input.source, traceId: ctx.traceId, payload }] }
        : {}),
    });
    return untilMs;
  });
}
