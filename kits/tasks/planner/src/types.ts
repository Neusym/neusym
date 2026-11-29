import type { BudgetPort } from '@nsym/contract-budget';
import type { GoalsPort } from '@nsym/contract-goals';
import type { PlanStep, PlanStepFailure, StepContextRef, StepForEachItem } from '@nsym/contract-planner';
import type { SchedulerPort } from '@nsym/contract-scheduler';
import type { TasksPort } from '@nsym/contract-tasks';
import type { RuntimeHandles } from '@nsym/sdk';

export interface ClaimedTaskSpec {
  readonly taskId: string;
  readonly stepId: string;
  readonly prompt: string;
  readonly workerRole?: string;
  readonly agentDefId?: string;
  readonly procedureInput?: Readonly<Record<string, unknown>>;
  readonly contextFromSteps?: readonly StepContextRef[];
  readonly blackboardContractsScope?: string;
  readonly acceptanceCriteria?: PlanStep['acceptanceCriteria'];
  readonly lastFailure?: PlanStepFailure;
  readonly forEachItem?: StepForEachItem;
}

export interface PlannerRuntime {
  readonly handles: RuntimeHandles;
  readonly goals: GoalsPort;
  readonly tasks: TasksPort;
  readonly budget: BudgetPort;
  readonly scheduler: SchedulerPort;
  readonly maxSubtasksPerGoal: number;
  readonly defaultCheckIntervalMs: number;
  readonly maxParallelSteps: number;
  readonly allowModelProcedureInput: boolean;
}
