import { CODE_READER_WRITE_FORBIDDEN, type DelegationRecord } from '@neusym/contract-delegation';
import type { ActionAuthorizeInput } from '@neusym/contract-tools';
import type { KitInstance } from '@neusym/sdk';
import { DELEGATIONS_COLLECTION } from './constants.js';

/**
 * `isolated-reader` (action.authorize, policy phase): a call made inside an isolated reader, or
 * anything it delegated, may only read. A write is refused before it is authorized, so its tool
 * never runs and its credential is never leased, whichever executor runs the reader.
 */
export function createDelegationGuards(): NonNullable<KitInstance['guards']> {
  return {
    'isolated-reader': async ({ ctx, store }, proposal: ActionAuthorizeInput) => {
      if (proposal.effect === 'read' || ctx.taskId === undefined) return { decision: 'abstain' };
      const links = await store.query<DelegationRecord>(DELEGATIONS_COLLECTION, {
        index: 'by_child',
        values: [ctx.taskId],
      });
      if (!links.some((l) => l.data.isolatedReader === true)) return { decision: 'abstain' };
      return {
        decision: 'deny',
        code: CODE_READER_WRITE_FORBIDDEN,
        reason: `Task "${ctx.taskId}" is an isolated reader: "${proposal.toolName}" (${proposal.effect}) is refused; a reader only reads.`,
      };
    },
  };
}
