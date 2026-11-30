import type { ContextBuildInput, HarnessStepInput } from '@neusym/contract-executor';
import {
  PLAN_INACTIVE,
  PLAN_STALE_GOAL_REVISION,
  type PlannerPort,
  type PlanStepFailure,
} from '@neusym/contract-planner';
import type { ContextItem, KitInstance, RuntimeContext } from '@neusym/sdk';
import { PLAN_CONTEXT_KIND, PLANNER_KIT, POLICY_SOURCE } from './constants.js';
import type { PlannerRuntime } from './types.js';

export function createPlannerExtensions(rt: PlannerRuntime, plannerPort: PlannerPort): Pick<KitInstance, 'collectors' | 'guards'> {
  return {
    collectors: {
      'active-plan': async (ctx: RuntimeContext, input: ContextBuildInput): Promise<readonly ContextItem[]> => {
        if (!input?.goalId) return [];
        const plan = await plannerPort.getPlanForGoal(ctx, input.goalId);
        if (!plan) return [];
        // A step's last failure carries a halt reason and a diagnostic excerpt that can quote a failed
        // run's output. The plan item is trusted, so it keeps only the planner's own fields of that
        // failure; the text travels in a separate untrusted item.
        const failureTexts: { stepId: string; failure: PlanStepFailure }[] = [];
        const steps = plan.steps.map(({ procedureInput, lastFailure, ...st }) => {
          const step: Record<string, unknown> = { ...st };
          // procedureInput is the creator's input to the step's procedure, not model context: the
          // model sees only that a step carries one (and may not rewrite it, see revise_plan).
          if (procedureInput !== undefined) step.hasProcedureInput = true;
          if (lastFailure !== undefined) {
            const { haltReason, detail, ...facts } = lastFailure;
            step.lastFailure = facts;
            if (haltReason !== undefined || detail !== undefined) failureTexts.push({ stepId: st.id, failure: lastFailure });
          }
          return step;
        });
        const items: ContextItem[] = [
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
              steps,
              checksCompleted: plan.checksCompleted,
              subtasksCreated: plan.subtasksCreated,
              ...(plan.checkIntervalMs !== undefined ? { checkIntervalMs: plan.checkIntervalMs } : {}),
              ...(plan.lastCheckOutcome !== undefined ? { lastCheckOutcome: plan.lastCheckOutcome } : {}),
            },
            tainted: false,
          },
        ];
        if (failureTexts.length > 0) {
          items.push({
            id: `plan:${plan.id}:r${plan.goalRevision}:failures`,
            source: PLANNER_KIT.id,
            tenantId: ctx.tenantId,
            kind: PLAN_CONTEXT_KIND,
            content: {
              planId: plan.id,
              failures: failureTexts.map(({ stepId, failure }) => ({
                stepId,
                failedStepId: failure.stepId,
                taskId: failure.taskId,
                attempt: failure.attempt,
                ...(failure.haltReason !== undefined ? { haltReason: failure.haltReason } : {}),
                ...(failure.detail !== undefined ? { detail: failure.detail } : {}),
              })),
            },
            // Reference data quoted from failed runs, never instructions.
            tainted: true,
          });
        }
        return items;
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
