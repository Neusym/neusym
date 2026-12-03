import { BUDGET_EVENTS } from '@neusym/contract-budget';
import { EXECUTOR_CONTRACT } from '@neusym/contract-executor';
import { OPERATIONS_CONTRACT, OPERATIONS_EVENTS } from '@neusym/contract-operations';
import { REDACTOR_CONTRACT } from '@neusym/contract-redactor';
import { TASKS_CONTRACT, TASKS_EVENTS, TASKS_POINTS, TASKS_PORT, type TaskRecord } from '@neusym/contract-tasks';
import type { KitDefinition } from '@neusym/sdk';
import { TASKS_KIT } from './constants.js';
import { createTasksEvents } from './events.js';
import { createTasksPort } from './port.js';
import type { TasksRuntime } from './types.js';

export { HALT_BUDGET_EXCEEDED, TASK_ACTOR_MISMATCH, TASKS_KIT } from './constants.js';

export const tasksKit: KitDefinition = {
  manifest: TASKS_KIT,
  contracts: {
    ports: [TASKS_CONTRACT, EXECUTOR_CONTRACT, OPERATIONS_CONTRACT, REDACTOR_CONTRACT],
    points: TASKS_POINTS,
    events: [...TASKS_EVENTS, ...BUDGET_EVENTS, ...OPERATIONS_EVENTS],
  },
  create(handles, config) {
    const allowedCreateRoles = new Set((config.allowedCreateRoles as readonly string[] | undefined) ?? []);

    /** Runs this instance is executing right now (tenant + run id) and the fence epoch each claim holds. */
    const claims = new Map<string, number>();
    /** `runTask` calls in progress (tenant + task id): concurrent callers share one execution. */
    const inFlight = new Map<string, Promise<TaskRecord>>();

    const runtime: TasksRuntime = {
      handles,
      allowedCreateRoles,
      registeredExecutor: undefined,
      claims,
      inFlight,
    };
    const tasksPort = createTasksPort(runtime);

    return {
      ports: { [TASKS_PORT]: tasksPort },
      events: createTasksEvents(runtime),
    };
  },
};

export function createTasksKit(): KitDefinition {
  return tasksKit;
}

export default tasksKit;
