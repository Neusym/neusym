import type { AdmissionRecord } from '@neusym/contract-admission';
import {
  CODE_EVENT_CHAIN_ANCHOR_NOT_FOUND,
  CODE_EVENT_CHAIN_BUDGET_SPENT,
  MAX_EVENT_CHAIN_ANCHOR_BUDGET,
  type RuntimeContext,
} from '@neusym/sdk';
import type { AdmissionRuntime } from './types.js';

/**
 * Keeps a submission's place in its event chain. The queue moves on when other work ends, so without
 * it each piece of work would start some hops deeper than the one before, and the kernel's event depth
 * limit would stop the queue after a few of them. Work that submits more work still goes deeper each
 * time, so agents that keep starting each other are stopped as before. Undefined without
 * `handles.eventChains` (a kit in a worker isolate).
 */
export const anchorChain = async (rt: AdmissionRuntime, ctx: RuntimeContext): Promise<string | undefined> =>
  rt.handles.eventChains?.anchor(ctx, { budget: MAX_EVENT_CHAIN_ANCHOR_BUDGET });

/**
 * Runs `fn` one hop below where `rec` was submitted. As it is, with `ctx`: outside any event chain, or
 * when the record has no place kept (or none left). Errors of `fn` itself pass through.
 */
export async function inChainOf<T>(
  rt: AdmissionRuntime,
  ctx: RuntimeContext,
  rec: Pick<AdmissionRecord, 'chainAnchorId'>,
  fn: (ctx: RuntimeContext) => Promise<T>
): Promise<T> {
  const chains = rt.handles.eventChains;
  if (chains === undefined || rec.chainAnchorId === undefined || (ctx.eventDepth ?? 0) === 0) return fn(ctx);
  let entered = false;
  try {
    return await chains.resume(ctx, rec.chainAnchorId, (anchored) => {
      entered = true;
      return fn(anchored);
    });
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    if (!entered && (code === CODE_EVENT_CHAIN_BUDGET_SPENT || code === CODE_EVENT_CHAIN_ANCHOR_NOT_FOUND)) return fn(ctx);
    throw err;
  }
}
