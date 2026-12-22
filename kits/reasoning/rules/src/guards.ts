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
    'action-rules': ({ ctx }, proposal: ActionAuthorizeInput) =>
      evaluate(rt, POINT_ACTION_AUTHORIZE, ctx, proposal, matchesActionRule, {
        approved: (code) => isApprovedCall(rt, ctx, proposal, code),
      }),
    'completion-rules': ({ ctx }, input: TaskCompleteInput) =>
      evaluate(rt, POINT_TASK_COMPLETE, ctx, input, matchesCompletionRule, { taskId: input.taskId }),
  };
}
