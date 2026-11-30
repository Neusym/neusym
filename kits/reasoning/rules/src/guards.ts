import { POINT_TRIGGER_ADMIT, type TriggerAdmitInput } from '@neusym/contract-intake';
import { POINT_TASK_COMPLETE, type TaskCompleteInput } from '@neusym/contract-tasks';
import { POINT_ACTION_AUTHORIZE, type ActionAuthorizeInput } from '@neusym/contract-tools';
import type { KitInstance } from '@neusym/sdk';
import { evaluate } from './evaluation.js';
import { matchesActionRule, matchesCompletionRule, matchesTriggerRule } from './matching.js';
import { isApprovedCall } from './store.js';
import type { RulesRuntime } from './types.js';

export function createRulesGuards(rt: RulesRuntime): NonNullable<KitInstance['guards']> {
  return {
    'admission-rules': ({ ctx }, input: TriggerAdmitInput) =>
      evaluate(rt, POINT_TRIGGER_ADMIT, ctx, input, matchesTriggerRule),
    'action-rules': async ({ ctx }, proposal: ActionAuthorizeInput) => {
      const vote = await evaluate(rt, POINT_ACTION_AUTHORIZE, ctx, proposal, matchesActionRule);
      if (vote.decision === 'require_approval' && (await isApprovedCall(rt, ctx, proposal))) {
        return { decision: 'abstain' };
      }
      return vote;
    },
    'completion-rules': ({ ctx }, input: TaskCompleteInput) =>
      evaluate(rt, POINT_TASK_COMPLETE, ctx, input, matchesCompletionRule, input.taskId),
  };
}
