import type { BudgetPort } from '@neusym/contract-budget';
import type { GoalsPort } from '@neusym/contract-goals';
import type { PlanStep, PlanStepFailure, StepContextRef, StepForEachItem } from '@neusym/contract-planner';
import type { SchedulerPort } from '@neusym/contract-scheduler';
import type { TasksPort, TaskUrgency } from '@neusym/contract-tasks';
import type { RuntimeHandles } from '@neusym/sdk';

export interface ClaimedTaskSpec {
  readonly taskId: string;
  readonly stepId: string;
  readonly prompt: string;
  readonly workerRole?: string;
  readonly agentDefId?: string;
  readonly agentDefName?: string;
  readonly procedureInput?: Readonly<Record<string, unknown>>;
  readonly contextFromSteps?: readonly StepContextRef[];
  readonly blackboardContractsScope?: string;
  readonly acceptanceCriteria?: PlanStep['acceptanceCriteria'];
  readonly lastFailure?: PlanStepFailure;
  readonly forEachItem?: StepForEachItem;
  /** The step's own priority and urgency, else the plan's. */
  readonly priority?: number;
  readonly urgency?: TaskUrgency;
  readonly outputSchema?: PlanStep['outputSchema'];
}

export interface PlannerRuntime {
  readonly handles: RuntimeHandles;
  readonly goals: GoalsPort;
  readonly tasks: TasksPort;
  readonly budget: BudgetPort;
  readonly scheduler: SchedulerPort;
  readonly maxSubtasksPerGoal: number;
  readonly subtaskWindowMs?: number;
  readonly defaultCheckIntervalMs: number;
  readonly maxParallelSteps: number;
  readonly allowModelProcedureInput: boolean;
  /** Whether a planner tool call a model may have chosen can set priority or urgency (`allowModelPriority`). */
  readonly allowModelPriority: boolean;
  /** Task failure codes a step is neither retried nor replanned for (`noRetryCodes`). */
  readonly noRetryCodes: ReadonlySet<string>;
}
