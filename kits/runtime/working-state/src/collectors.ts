import type { ContextBuildInput } from '@neusym/contract-executor';
import {
  WORKING_STATE_CONTEXT_KIND,
  WORKING_STATE_FRAME_CONTEXT_KIND,
  type WorkingStatePort,
} from '@neusym/contract-working-state';
import type { ContextItem, KitInstance, RuntimeContext } from '@neusym/sdk';
import { LEDGER_SOURCE, POLICY_SOURCE } from './constants.js';
import type { WorkingStateRuntime } from './types.js';

export function createWorkingStateCollectors(rt: WorkingStateRuntime, workingStatePort: WorkingStatePort): NonNullable<KitInstance['collectors']> {
  return {
    'working-state': async (ctx: RuntimeContext, input: ContextBuildInput): Promise<readonly ContextItem[]> => {
      const scopeId = input?.goalId ?? input?.taskId ?? ctx.taskId;
      if (!scopeId) return [];
      const state = await workingStatePort.getState(ctx, scopeId);
      if (!state) return [];
      const items: ContextItem[] = [];
      if (state.operatorGoalSummary !== undefined || state.fence !== undefined) {
        items.push({
          id: `working-state:frame:${scopeId}`,
          source: POLICY_SOURCE,
          tenantId: ctx.tenantId,
          kind: WORKING_STATE_FRAME_CONTEXT_KIND,
          tainted: false,
          content: {
            scopeId,
            ...(state.operatorGoalSummary !== undefined ? { goalSummary: state.operatorGoalSummary } : {}),
            ...(state.fence !== undefined ? { fence: state.fence } : {}),
          },
          meta: {
            artifactKind: 'working_state',
            artifactId: scopeId,
            artifactVersion: state.version,
          },
        });
      }
      items.push({
        id: `working-state:ledger:${scopeId}`,
        source: LEDGER_SOURCE,
        tenantId: ctx.tenantId,
        kind: WORKING_STATE_CONTEXT_KIND,
        tainted: state.modelWritten,
        content: {
          scopeId,
          goalSummary: state.goalSummary,
          known: state.known,
          tried: state.tried,
          next: state.next,
          never: state.never,
          version: state.version,
        },
        meta: {
          artifactKind: 'working_state',
          artifactId: scopeId,
          artifactVersion: state.version,
        },
      });
      return items;
    },
  };
}
