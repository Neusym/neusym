import { PLANNER_CREATE_PLAN_TOOL, PLANNER_REVISE_PLAN_TOOL, type PlannerPort } from '@neusym/contract-planner';
import { TOOLS_PORT, type ToolsPort } from '@neusym/contract-tools';
import { activeIdsOf } from './planning/dag.js';
import { parseStepsFromToolArg } from './planning/validation.js';
import type { PlannerRuntime } from './types.js';

export function registerPlannerTools(rt: PlannerRuntime, plannerPort: PlannerPort): void {
  const { handles, allowModelProcedureInput } = rt;
  const tools = handles.getPort<ToolsPort>(TOOLS_PORT);
  if (!tools) return;

  if (!tools.getTool(PLANNER_CREATE_PLAN_TOOL)) {
    tools.registerTool({
      name: PLANNER_CREATE_PLAN_TOOL,
      description: 'Create an execution plan for a goal.',
      effect: 'draft',
      inputSchema: {
        type: 'object',
        required: ['goalId'],
        additionalProperties: false,
        properties: {
          goalId: { type: 'string', minLength: 1 },
          steps: { type: 'array' },
          checkIntervalMs: { type: 'integer', minimum: 1000 },
          checkPrompt: { type: 'string', minLength: 1 },
          startImmediately: { type: 'boolean' },
          continueOnStepFailure: { type: 'boolean' },
        },
      },
      async execute(args, env) {
        if ((env.ctx.mode ?? 'live') !== 'live') {
          return {
            untrusted: false,
            data: { status: 'skipped', reason: 'Plan creation is skipped outside live mode.' },
          };
        }
        const plan = await plannerPort.createPlan(env.ctx, {
          goalId: args.goalId as string,
          ...(args.steps !== undefined
            ? { steps: parseStepsFromToolArg(args.steps, allowModelProcedureInput) }
            : {}),
          ...(typeof args.checkIntervalMs === 'number' ? { checkIntervalMs: args.checkIntervalMs } : {}),
          ...(typeof args.checkPrompt === 'string' ? { checkPrompt: args.checkPrompt } : {}),
          ...(typeof args.startImmediately === 'boolean' ? { startImmediately: args.startImmediately } : {}),
          ...(typeof args.continueOnStepFailure === 'boolean'
            ? { continueOnStepFailure: args.continueOnStepFailure }
            : {}),
        });
        return {
          untrusted: false,
          data: {
            status: 'ok',
            planId: plan.id,
            goalId: plan.goalId,
            planStatus: plan.status,
            activeTaskIds: activeIdsOf(plan),
            stepCount: plan.steps.length,
          },
        };
      },
    });
  }

  if (!tools.getTool(PLANNER_REVISE_PLAN_TOOL)) {
    tools.registerTool({
      name: PLANNER_REVISE_PLAN_TOOL,
      description: 'Revise an existing goal plan.',
      effect: 'draft',
      inputSchema: {
        type: 'object',
        required: ['planId'],
        additionalProperties: false,
        properties: {
          planId: { type: 'string', minLength: 1 },
          steps: { type: 'array' },
          checkIntervalMs: { type: 'integer', minimum: 1000 },
          checkPrompt: { type: 'string', minLength: 1 },
        },
      },
      async execute(args, env) {
        if ((env.ctx.mode ?? 'live') !== 'live') {
          return {
            untrusted: false,
            data: { status: 'skipped', reason: 'Plan revision is skipped outside live mode.' },
          };
        }
        let revisedSteps = args.steps !== undefined ? parseStepsFromToolArg(args.steps, allowModelProcedureInput) : undefined;
        if (revisedSteps !== undefined) {
          const current = await plannerPort.getPlan(env.ctx, args.planId as string);
          const inputsById = !allowModelProcedureInput
            ? new Map(
                (current?.steps ?? [])
                  .filter((st) => st.procedureInput !== undefined)
                  .map((st) => [st.id, st.procedureInput!] as const)
              )
            : undefined;
          const mandatoryIds = new Set(
            (current?.steps ?? []).filter((st) => st.mandatory === true).map((st) => st.id)
          );
          revisedSteps = revisedSteps.map((st) => {
            const id = typeof st?.id === 'string' ? st.id.trim() : undefined;
            const carriedInput = id !== undefined ? inputsById?.get(id) : undefined;
            const carriedMandatory = id !== undefined && mandatoryIds.has(id);
            return {
              ...st,
              ...(carriedInput !== undefined ? { procedureInput: carriedInput } : {}),
              ...(carriedMandatory ? { mandatory: true } : {}),
            };
          });
        }
        const plan = await plannerPort.revisePlan(env.ctx, args.planId as string, {
          ...(revisedSteps !== undefined ? { steps: revisedSteps } : {}),
          ...(typeof args.checkIntervalMs === 'number' ? { checkIntervalMs: args.checkIntervalMs } : {}),
          ...(typeof args.checkPrompt === 'string' ? { checkPrompt: args.checkPrompt } : {}),
          preserveFrozen: true,
        });
        return {
          untrusted: false,
          data: {
            status: 'ok',
            planId: plan.id,
            goalId: plan.goalId,
            goalRevision: plan.goalRevision,
            stale: plan.stale,
            stepCount: plan.steps.length,
          },
        };
      },
    });
  }
}
