import { ARTIFACTS_CONTRACT } from '@nsym/contract-artifacts';
import { BLACKBOARD_CONTRACT } from '@nsym/contract-blackboard';
import { BUDGET_CONTRACT, BUDGET_PORT, type BudgetPort } from '@nsym/contract-budget';
import { CONSTRAINTS_CONTRACT } from '@nsym/contract-constraints';
import { CONVERGENCE_CONTRACT } from '@nsym/contract-convergence';
import { EXECUTOR_POINTS } from '@nsym/contract-executor';
import { GOALS_CONTRACT, GOALS_EVENTS, GOALS_PORT, type GoalsPort } from '@nsym/contract-goals';
import { PLANNER_CONTRACT, PLANNER_EVENTS, PLANNER_PORT } from '@nsym/contract-planner';
import { SCHEDULER_CONTRACT, SCHEDULER_PORT, type SchedulerPort } from '@nsym/contract-scheduler';
import { SECRETS_CONTRACT } from '@nsym/contract-secrets';
import { TASKS_CONTRACT, TASKS_EVENTS, TASKS_PORT, type TasksPort } from '@nsym/contract-tasks';
import { TOOLS_CONTRACT } from '@nsym/contract-tools';
import type { KitDefinition } from '@nsym/sdk';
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
      SECRETS_CONTRACT,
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
    const defaultCheckIntervalMs =
      typeof config.defaultCheckIntervalMs === 'number' ? config.defaultCheckIntervalMs : 60_000;
    const maxParallelSteps = typeof config.maxParallelSteps === 'number' ? config.maxParallelSteps : 1;
    const allowModelProcedureInput = config.allowModelProcedureInput === true;

    const rt: PlannerRuntime = {
      handles,
      goals,
      tasks,
      budget,
      scheduler,
      maxSubtasksPerGoal,
      defaultCheckIntervalMs,
      maxParallelSteps,
      allowModelProcedureInput,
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
