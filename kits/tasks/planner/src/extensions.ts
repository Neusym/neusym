import type { ContextBuildInput, HarnessStepInput } from '@nsym/contract-executor';
import { PLAN_INACTIVE, PLAN_STALE_GOAL_REVISION, type PlannerPort } from '@nsym/contract-planner';
import type { ContextItem, KitInstance, RuntimeContext } from '@nsym/sdk';
import { PLAN_CONTEXT_KIND, POLICY_SOURCE } from './constants.js';
import type { PlannerRuntime } from './types.js';

export function createPlannerExtensions(rt: PlannerRuntime, plannerPort: PlannerPort): Pick<KitInstance, 'collectors' | 'guards'> {
  return {
    collectors: {
      'active-plan': async (ctx: RuntimeContext, input: ContextBuildInput): Promise<readonly ContextItem[]> => {
        if (!input?.goalId) return [];
        const plan = await plannerPort.getPlanForGoal(ctx, input.goalId);
        if (!plan) return [];
        return [
          {
            id: `plan:${plan.id}:r${plan.goalRevision}`,
            source: POLICY_SOURCE,
            tenantId: ctx.tenantId,
            kind: PLAN_CONTEXT_KIND,
            content: {
              planId: plan.id,
              goalId: plan.goalId,
              goalKind: plan.goalKind,
              goalRevision: plan.goalRevision,
              stale: plan.stale,
              status: plan.status,
              // procedureInput is the creator's input to the step's procedure, not model context: the
              // model sees only that a step carries one (and may not rewrite it, see revise_plan).
              steps: plan.steps.map(({ procedureInput, ...st }) =>
                procedureInput !== undefined ? { ...st, hasProcedureInput: true } : st
              ),
              checksCompleted: plan.checksCompleted,
              subtasksCreated: plan.subtasksCreated,
              ...(plan.checkIntervalMs !== undefined ? { checkIntervalMs: plan.checkIntervalMs } : {}),
              ...(plan.lastCheckOutcome !== undefined ? { lastCheckOutcome: plan.lastCheckOutcome } : {}),
            },
            tainted: false,
          },
        ];
      },
    },
    guards: {
      'plan-progress': async ({ ctx }, input: HarnessStepInput) => {
        if (!input?.goalId) return { decision: 'abstain' };
        const plan = await plannerPort.getPlanForGoal(ctx, input.goalId);
        if (!plan) return { decision: 'abstain' };
        if (plan.stale) {
          return {
            decision: 'deny',
            code: PLAN_STALE_GOAL_REVISION,
            reason: `Plan "${plan.id}" targets stale goal revision ${plan.goalRevision} and must be revised before continuing.`,
          };
        }
        if (plan.status === 'paused' || plan.status === 'cancelled') {
          return {
            decision: 'deny',
            code: PLAN_INACTIVE,
            reason: `Plan "${plan.id}" is "${plan.status}".`,
          };
        }
        return { decision: 'abstain' };
      },
    },
  };
}
