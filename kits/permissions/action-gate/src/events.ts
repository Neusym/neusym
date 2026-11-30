import { EVENT_GOAL_REVISED, type GoalRevisedPayload } from '@neusym/contract-goals';
import type { GrantsPort } from '@neusym/contract-grants';
import type { KitInstance } from '@neusym/sdk';
import { revokeGrantInternal } from './port.js';
import type { ActionGateRuntime } from './types.js';

export function createActionGateEvents(rt: ActionGateRuntime, grantsPort: GrantsPort): NonNullable<KitInstance['events']> {
  return {
    [EVENT_GOAL_REVISED]: async (ev, ctx) => {
      const payload = (ev.payload ?? {}) as Partial<GoalRevisedPayload>;
      if (typeof payload.goalId !== 'string' || typeof payload.revision !== 'number') return;
      const active = await grantsPort.listGrants(ctx, { goalId: payload.goalId, status: 'active' });
      for (const g of active) {
        if (g.goalRevision !== undefined && g.goalRevision < payload.revision) {
          await revokeGrantInternal(
            rt,
            ctx,
            g.id,
            `Goal "${payload.goalId}" revised to revision ${payload.revision}.`
          );
        }
      }
    },
  };
}
