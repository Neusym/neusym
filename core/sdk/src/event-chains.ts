import {
  CODE_EVENT_CHAIN_ANCHOR_NOT_FOUND,
  CODE_EVENT_CHAIN_BUDGET_SPENT,
  type EventChainsHandle,
  type RuntimeContext,
} from './context.js';

/**
 * Runs `fn` from an event chain anchor when there is one with budget left (`eventChains.resume`), else
 * with `ctx` itself, as deep as the event at hand: without `handles.eventChains` (a kit in a worker
 * isolate), without an anchor (a record from before the kit kept one), or with its budget used up.
 * `fn` runs once; its own errors pass through. It was handed `ctx` itself only when nothing was resumed.
 */
export async function resumeEventChain<T>(
  chains: EventChainsHandle | undefined,
  ctx: RuntimeContext,
  anchorId: string | undefined,
  fn: (ctx: RuntimeContext) => Promise<T>
): Promise<T> {
  if (chains === undefined || anchorId === undefined) return fn(ctx);
  let entered = false;
  try {
    return await chains.resume(ctx, anchorId, (anchored) => {
      entered = true;
      return fn(anchored);
    });
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    if (!entered && (code === CODE_EVENT_CHAIN_BUDGET_SPENT || code === CODE_EVENT_CHAIN_ANCHOR_NOT_FOUND)) return fn(ctx);
    throw err;
  }
}
