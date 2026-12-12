import { ARTIFACTS_CONTRACT } from '@neusym/contract-artifacts';
import { BLACKBOARD_CONTRACT } from '@neusym/contract-blackboard';
import { BUDGET_CONTRACT, BUDGET_PORT, type BudgetPort } from '@neusym/contract-budget';
import { CONSTRAINTS_CONTRACT } from '@neusym/contract-constraints';
import { CONVERGENCE_CONTRACT } from '@neusym/contract-convergence';
import { EXECUTOR_POINTS } from '@neusym/contract-executor';
import { GOALS_CONTRACT, GOALS_EVENTS, GOALS_PORT, type GoalsPort } from '@neusym/contract-goals';
import { PLANNER_CONTRACT, PLANNER_EVENTS, PLANNER_PORT } from '@neusym/contract-planner';
import { SCHEDULER_CONTRACT, SCHEDULER_PORT, type SchedulerPort } from '@neusym/contract-scheduler';
import { REDACTOR_CONTRACT } from '@neusym/contract-redactor';
import { TASKS_CONTRACT, TASKS_EVENTS, TASKS_PORT, type TasksPort } from '@neusym/contract-tasks';
import { TOOLS_CONTRACT } from '@neusym/contract-tools';
import type { KitDefinition } from '@neusym/sdk';
import { PLANNER_KIT } from './constants.js';
import { createPlannerEvents } from './events.js';
import { createPlannerExtensions } from './extensions.js';
import { createPlannerPort } from './port.js';
import { registerPlannerTools } from './tools.js';
import type { PlannerRuntime } from './types.js';

export { PLANNER_KIT } from './constants.js';

export const plannerKit: KitDefinition = {
  manifest: PLANNER_KIT,
  contracts: {
    ports: [
      PLANNER_CONTRACT,
      GOALS_CONTRACT,
      TASKS_CONTRACT,
      BUDGET_CONTRACT,
      SCHEDULER_CONTRACT,
      REDACTOR_CONTRACT,
      TOOLS_CONTRACT,
      ARTIFACTS_CONTRACT,
      BLACKBOARD_CONTRACT,
      CONVERGENCE_CONTRACT,
      CONSTRAINTS_CONTRACT,
    ],
    points: [...EXECUTOR_POINTS],
    events: [...GOALS_EVENTS, ...TASKS_EVENTS, ...PLANNER_EVENTS],
  },
  create(handles, config) {
    const goals = handles.requirePort<GoalsPort>(GOALS_PORT);
    const tasks = handles.requirePort<TasksPort>(TASKS_PORT);
    const budget = handles.requirePort<BudgetPort>(BUDGET_PORT);
    const scheduler = handles.requirePort<SchedulerPort>(SCHEDULER_PORT);

    const maxSubtasksPerGoal = typeof config.maxSubtasksPerGoal === 'number' ? config.maxSubtasksPerGoal : 12;
    const subtaskWindowMs =
      typeof config.subtaskWindowMs === 'number' && Number.isFinite(config.subtaskWindowMs) && config.subtaskWindowMs >= 1000
        ? Math.floor(config.subtaskWindowMs)
        : undefined;
    const defaultCheckIntervalMs =
      typeof config.defaultCheckIntervalMs === 'number' ? config.defaultCheckIntervalMs : 60_000;
    const maxParallelSteps = typeof config.maxParallelSteps === 'number' ? config.maxParallelSteps : 1;
    const allowModelProcedureInput = config.allowModelProcedureInput === true;
    const allowModelPriority = config.allowModelPriority === true;
    const noRetryCodes = new Set(
      Array.isArray(config.noRetryCodes)
        ? (config.noRetryCodes as unknown[]).filter((c): c is string => typeof c === 'string' && c.length > 0)
        : []
    );

    const rt: PlannerRuntime = {
      handles,
      goals,
      tasks,
      budget,
      scheduler,
      maxSubtasksPerGoal,
      ...(subtaskWindowMs !== undefined ? { subtaskWindowMs } : {}),
      defaultCheckIntervalMs,
      maxParallelSteps,
      allowModelProcedureInput,
      allowModelPriority,
      noRetryCodes,
    };
    const plannerPort = createPlannerPort(rt);

    return {
      ports: { [PLANNER_PORT]: plannerPort },
      start() {
        return registerPlannerTools(rt, plannerPort);
      },
      ...createPlannerExtensions(rt, plannerPort),
      events: createPlannerEvents(rt, plannerPort),
    };
  },
};

export function createPlannerKit(): KitDefinition {
  return plannerKit;
}

export default plannerKit;
