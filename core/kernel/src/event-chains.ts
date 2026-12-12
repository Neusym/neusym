import {
  CODE_EVENT_CHAIN_ANCHOR_INVALID,
  CODE_EVENT_CHAIN_ANCHOR_NOT_FOUND,
  CODE_EVENT_CHAIN_BUDGET_SPENT,
  MAX_EVENT_CHAIN_ANCHOR_BUDGET,
  StoreError,
  type CollectionSpec,
  type EventChainsHandle,
  type IdGenerator,
  type RuntimeContext,
  type StoreSlot,
} from '@neusym/sdk';
import type { ContextIssuer } from './context-binding.js';
import { runInDelivery } from './delivery-depth.js';

// Event chain anchors (`handles.eventChains`): work that advances in bounded steps over many events
// continues each step from a recorded place in its chain instead of one hop below the step before.
// The kernel keeps the anchors and counts their use, so a kit cannot reset its depth unboundedly.

/** The kernel's own collection of anchors, per tenant. No kit may declare a `__event_` collection (Z2). */
export const EVENT_CHAIN_ANCHORS_COLLECTION = '__event_chain_anchors' as const;

export const EVENT_CHAIN_ANCHORS_SPEC: CollectionSpec = { name: EVENT_CHAIN_ANCHORS_COLLECTION, indexes: [] };

/** How often a resume retries when another resume of the same anchor committed first. */
const MAX_RESUME_CAS_RETRIES = 16;

interface StoredAnchor {
  /** The kit that anchored it: only that kit may resume it. */
  readonly kitId: string;
  /** The depth the anchoring context's events got. */
  readonly depth: number;
  readonly budget: number;
  readonly used: number;
  readonly createdAt: string;
}

export interface EventChainsWiring {
  /** The store view every commit goes through (it enforces the depth limit). */
  readonly store: StoreSlot;
  readonly contexts: ContextIssuer;
  readonly ids: IdGenerator;
}

const isCasConflict = (err: unknown): boolean => (err as { code?: unknown } | null)?.code === 'CAS_CONFLICT';

/** `handles.eventChains` for the kit `kitId`. */
export function createEventChains(w: EventChainsWiring, kitId: string): EventChainsHandle {
  return {
    async anchor(ctx, input) {
      const checked = w.contexts.checkedContext(ctx, kitId);
      const budget = (input as { budget?: unknown } | null)?.budget;
      if (typeof budget !== 'number' || !Number.isInteger(budget) || budget < 1 || budget > MAX_EVENT_CHAIN_ANCHOR_BUDGET) {
        throw new StoreError(
          CODE_EVENT_CHAIN_ANCHOR_INVALID,
          `An event chain anchor needs a budget that is an integer from 1 to ${MAX_EVENT_CHAIN_ANCHOR_BUDGET}, got ${JSON.stringify(budget)}.`,
          { kitId }
        );
      }
      // The depth this context's own events get: never shallower than the delivery being handled.
      const depth = w.contexts.eventRunContextFor(checked).depth ?? 0;
      const id = w.ids.next('chain');
      const record: StoredAnchor = { kitId, depth, budget, used: 0, createdAt: checked.nowIso() };
      await w.store.commit({
        tenantId: checked.tenantId,
        writes: [
          {
            kind: 'put',
            collection: EVENT_CHAIN_ANCHORS_COLLECTION,
            id,
            data: record as unknown as Record<string, unknown>,
            expectedVersion: 0,
          },
        ],
      });
      return id;
    },

    async resume<T>(ctx: RuntimeContext, anchorId: string, fn: (ctx: RuntimeContext) => Promise<T>): Promise<T> {
      const checked = w.contexts.checkedContext(ctx, kitId);
      const notFound = (): StoreError =>
        new StoreError(
          CODE_EVENT_CHAIN_ANCHOR_NOT_FOUND,
          `Kit "${kitId}" has no event chain anchor "${anchorId}" in tenant "${checked.tenantId}".`,
          { kitId, anchorId }
        );
      if (typeof anchorId !== 'string' || anchorId.length === 0) throw notFound();
      let anchor: StoredAnchor | undefined;
      for (let attempt = 0; ; attempt++) {
        const doc = await w.store.get(checked.tenantId, EVENT_CHAIN_ANCHORS_COLLECTION, anchorId);
        const data = doc?.data as StoredAnchor | undefined;
        if (doc === undefined || data === undefined || data.kitId !== kitId) throw notFound();
        if (data.used >= data.budget) {
          throw new StoreError(
            CODE_EVENT_CHAIN_BUDGET_SPENT,
            `Event chain anchor "${anchorId}" of kit "${kitId}" was resumed ${data.used} times, its whole budget.`,
            { kitId, anchorId, budget: data.budget }
          );
        }
        try {
          await w.store.commit({
            tenantId: checked.tenantId,
            writes: [
              {
                kind: 'put',
                collection: EVENT_CHAIN_ANCHORS_COLLECTION,
                id: anchorId,
                data: { ...data, used: data.used + 1 } as unknown as Record<string, unknown>,
                expectedVersion: doc.version,
              },
            ],
          });
          anchor = data;
          break;
        } catch (err) {
          if (!isCasConflict(err) || attempt >= MAX_RESUME_CAS_RETRIES) throw err;
        }
      }
      const depth = anchor.depth + 1;
      // A context the kernel issues, at that depth: the delivery depth inside `fn` is set to it too,
      // so its commits are not pulled back down to the event being handled. Outside `fn` that
      // context is worth nothing more than any other (the delivery's depth wins again).
      const resumed = w.contexts.issueContext({ ...checked, eventDepth: depth });
      return runInDelivery(depth, () => fn(resumed));
    },
  };
}
