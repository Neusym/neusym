import assert from 'node:assert/strict';
import type { GoalKind, GoalsPort } from '@neusym/contract-goals';
import type { TaskAcceptanceCriterion, TasksPort, TaskUrgency } from '@neusym/contract-tasks';
import type { ContextItem, EventContract, JsonSchema, PortContract, RuntimeContext } from '@neusym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const PLANNER_PORT = 'planner@1' as const;

export const EVENT_PLAN_STEP_FAILED = 'plan.step_failed' as const;
export const EVENT_PLAN_COMPLETED = 'plan.completed' as const;
export const EVENT_PLAN_BUDGET_EXHAUSTED = 'plan.budget_exhausted' as const;

export const PLANNER_EVENTS: readonly EventContract[] = (contractJson.events ?? []) as readonly EventContract[];

export interface PlanStepFailedPayload {
  readonly planId: string;
  readonly goalId: string;
  readonly stepId: string;
  readonly taskId?: string;
  readonly failureCode?: string;
}

export interface PlanCompletedPayload {
  readonly planId: string;
  readonly goalId: string;
  readonly stepsCount: number;
}

export interface PlanBudgetExhaustedPayload {
  readonly planId: string;
  readonly goalId: string;
  readonly goalKind: GoalKind;
  readonly subtasksCreated: number;
  readonly maxSubtasksPerGoal: number;
  /**
   * Which limit paused the plan: `PLAN_BUDGET_LIMIT_EXCEEDED` (its subtask allowance),
   * `PLAN_BUDGET_BLOCKED` (the goal's budget or the tenant kill switch) or
   * `PLAN_EVENT_DEPTH_EXCEEDED` (the kernel's event depth limit).
   */
  readonly haltCode?: string;
}

export const PLANNER_CONTRACT: PortContract = {
  port: PLANNER_PORT,
  kind: 'kit',
  capabilities: contractJson.capabilities,
  description: contractJson.description,
};

export const PLAN_STALE_GOAL_REVISION = 'PLAN_STALE_GOAL_REVISION' as const;
export const PLAN_INACTIVE = 'PLAN_INACTIVE' as const;
/**
 * The plan used up the provider's subtask allowance for its goal: it is paused with this
 * `haltCode`, and refuses to resume with it (contract review #18).
 */
export const PLAN_BUDGET_LIMIT_EXCEEDED = 'MAX_SUBTASKS_EXCEEDED' as const;
/**
 * Nothing of the plan is running and it may not start more: the goal's budget scope is spent, or
 * the tenant kill switch is on. The plan is paused with this `haltCode` (and `plan.budget_exhausted`
 * is published) instead of waiting unseen. It resumes on its own when the kill switch is turned off,
 * or with `setPlanStatus(..., 'active')` once the budget allows; still blocked, it pauses again.
 */
export const PLAN_BUDGET_BLOCKED = 'PLAN_BUDGET_BLOCKED' as const;
/**
 * The plan's work reached the kernel's event depth limit (`EVENT_DEPTH_EXCEEDED`): it is paused with
 * this `haltCode` (and `plan.budget_exhausted` is published when the kernel lets that event through)
 * instead of its delivery failing on every retry. A plan dispatches its steps from its own place in
 * its event chain, so this comes from a step whose own work runs deeper than the limit, or from a
 * plan made before plans kept that place.
 */
export const PLAN_EVENT_DEPTH_EXCEEDED = 'PLAN_EVENT_DEPTH_EXCEEDED' as const;
/**
 * A finite plan's step failed: its task did not complete, or the tasks kit refused to create it
 * (the step's `failureCode` says why). The plan is paused with this `haltCode`.
 */
export const PLAN_STEP_FAILED = 'PLAN_STEP_FAILED' as const;
/** A finite plan's retried step stalled with identical failure fingerprints (`convergence@1`). */
export const PLAN_STEP_STALLED = 'PLAN_STEP_STALLED' as const;
/** `setPlanStatus` on a completed or cancelled plan: a closed plan is never reopened. */
export const PLAN_CLOSED = 'PLAN_CLOSED' as const;
export const CODE_INVALID_PLAN_CYCLE = 'INVALID_PLAN_CYCLE' as const;
export const CODE_INVALID_PLAN_DEPENDENCY = 'INVALID_PLAN_DEPENDENCY' as const;
/** Refused when `revisePlan` drops a `mandatory: true` step while `preserveFrozen` is enabled. */
export const CODE_PLAN_MANDATORY_STEP_DROPPED = 'PLAN_MANDATORY_STEP_DROPPED' as const;
/** Refused when a step's `when` condition is malformed or references a non-ancestor step. */
export const CODE_INVALID_STEP_CONDITION = 'INVALID_STEP_CONDITION' as const;
/** Refused when a plan step violates an active `constraints@1` `split_rule` (disjointPathPrefixes). */
export const CODE_PLAN_SPLIT_RULE_VIOLATION = 'PLAN_SPLIT_RULE_VIOLATION' as const;
/** Refused when a live sandbox evaluation trial task tries to create, revise, or change a production goal plan. */
export const CODE_PLAN_TRIAL_DENIED = 'PLAN_TRIAL_DENIED' as const;
/** Refused when a model tool call supplies `procedureInput` on a plan step without `allowModelProcedureInput: true`. */
export const CODE_PLAN_PROCEDURE_INPUT_FORBIDDEN = 'PLAN_PROCEDURE_INPUT_FORBIDDEN' as const;
/** A model's planner tool call set a plan's or a step's priority or urgency (`allowModelPriority` is off). */
export const CODE_PLAN_PRIORITY_FORBIDDEN = 'PLAN_PRIORITY_FORBIDDEN' as const;
export const HALT_PLAN_REVISED = 'PLAN_REVISED' as const;
export const HALT_PLAN_CANCELLED = 'PLAN_CANCELLED' as const;
export const PLANNER_CREATE_PLAN_TOOL = 'planner.create_plan' as const;
export const PLANNER_REVISE_PLAN_TOOL = 'planner.revise_plan' as const;

/**
 * A value inside a step's `procedureInput` that the planner replaces with an output of an earlier
 * step when it starts this step: `{ "$fromStep": "build", "select": "artifactId", "contentType": "…" }`.
 * The named step must be one this step depends on (directly or through other steps), so it has
 * completed by then. `taskId` and `runId` are those of its latest task; `artifactId` is that task's
 * newest artifact matching `contentType` / `kind` / `key` (the ones given); `structuredField` reads
 * a dotted own-property path from that task's `structuredOutput`. A reference that names no dependency
 * is refused when the plan is made (`CODE_INVALID_STEP_REFERENCE`); one that finds nothing when the
 * step starts fails the step (`CODE_STEP_REFERENCE_UNRESOLVED`).
 */
export interface StepOutputRef {
  readonly $fromStep: string;
  readonly select: 'taskId' | 'runId' | 'artifactId' | 'structuredField';
  readonly contentType?: string;
  readonly kind?: string;
  readonly key?: string;
  /** Dotted own-property path inside the referenced step task's `structuredOutput` (only for `select: 'structuredField'`). */
  readonly path?: string;
  /**
   * `previous`: read the step's own previous attempt instead of another step (`$fromStep` then
   * names the step itself; for a fan-out shard, the same shard). A rerun step can start from its
   * last attempt's work rather than from scratch. Requires `orElse`.
   */
  readonly attempt?: 'previous';
  /**
   * What the reference resolves to on the first attempt, or when the previous attempt's task left
   * nothing that matches: a plain value, or a reference to a step this one depends on.
   */
  readonly orElse?: unknown;
}

export interface StepCondition {
  readonly $fromStep: string;
  /** Dotted own-property path inside the ancestor task's `structuredOutput` (`EVIDENCE_FIELD_PATH_RE`). */
  readonly path: string;
  readonly equals?: string | number | boolean | null;
  readonly notEquals?: string | number | boolean | null;
  readonly exists?: boolean;
}

export interface StepContextRef {
  readonly $fromStep: string;
  /**
   * What the item holds: the step task's `output`, its `structuredOutput`, one field of it
   * (`structuredField`, with `path`), the id of its newest artifact matching `contentType` / `kind` /
   * `key` (`artifactId`), or that artifact's text (`artifactContent`: only a text or JSON artifact,
   * redacted and cut to `maxChars` like every item).
   */
  readonly select: 'output' | 'structuredOutput' | 'structuredField' | 'artifactId' | 'artifactContent';
  readonly path?: string;
  readonly label?: string;
  readonly contentType?: string;
  readonly kind?: string;
  readonly key?: string;
  /**
   * How many characters each item this reference brings may hold (every shard's, for a fan-in),
   * `MIN_STEP_CONTEXT_CHARS..MAX_STEP_CONTEXT_CHARS`; `DEFAULT_STEP_CONTEXT_CHARS` when unset. A longer
   * value is cut (JSON becomes a `_truncated` preview).
   */
  readonly maxChars?: number;
}

/** The characters a `contextFromSteps` item holds when its reference sets no `maxChars`. */
export const DEFAULT_STEP_CONTEXT_CHARS = 4_000 as const;
/** The bounds of `StepContextRef.maxChars`. */
export const MIN_STEP_CONTEXT_CHARS = 256 as const;
export const MAX_STEP_CONTEXT_CHARS = 320_000 as const;

/** At most this many `CreatePlanInput.contextItems`, and this many bytes of them as JSON. */
export const MAX_PLAN_CONTEXT_ITEMS = 8 as const;
export const MAX_PLAN_CONTEXT_BYTES = 65_536 as const;

export const STEP_OUTPUT_REF_KEY = '$fromStep' as const;
export const CODE_INVALID_STEP_REFERENCE = 'INVALID_STEP_REFERENCE' as const;
export const CODE_INVALID_STEP_FOREACH = 'INVALID_STEP_FOREACH' as const;
export const CODE_STEP_REFERENCE_UNRESOLVED = 'STEP_REFERENCE_UNRESOLVED' as const;
export const CODE_INVALID_STEP_RETRY = 'INVALID_STEP_RETRY' as const;
export const MAX_FOREACH_ITEMS = 32 as const;
export const MAX_PLAN_REPLANS = 2 as const;
/** The `kind` of the context item a retried step's next task gets, describing the failure. */
export const PLAN_RETRY_CONTEXT_KIND = 'plan.retry' as const;
/** The `kind` of the untrusted context item supplied to a bounded live replanning task. */
export const PLAN_REPLAN_CONTEXT_KIND = 'plan.replan' as const;
/** The `kind` of context items projected from ancestor steps via `contextFromSteps`. */
export const PLAN_STEP_CONTEXT_KIND = 'plan.step_context' as const;
/** The `kind` of context items injected from frozen `blackboard@1` contracts via `blackboardContractsScope`. */
export const PLAN_CONTRACT_CONTEXT_KIND = 'plan.contract' as const;

export type StepExhaustedAction = 'pause' | 'replan';

export interface StepForEachSpec {
  readonly $fromStep: string;
  readonly path: string;
  /** Hard ceiling on dynamically expanded parallel shards (1..32, default 32). */
  readonly maxItems?: number;
  /** Variable key injected into each expanded shard's `procedureInput` (default `'item'`). */
  readonly itemVar?: string;
  /**
   * When true the element reaches each shard only as its untrusted `plan.step_context` item, never
   * in `procedureInput`. The planner tools set it on every `forEach` a model writes while
   * `allowModelProcedureInput` is off: otherwise a model would choose executor inputs (a path
   * lease, a session source) through `itemVar`.
   */
  readonly contextOnly?: boolean;
}

/** The element a `forEach` shard handles (see `PlanStep.forEachItem`). */
export interface StepForEachItem {
  readonly fromStep: string;
  readonly path: string;
  readonly itemVar: string;
  readonly index: number;
  /** The element itself, kept here only for a `contextOnly` fan-out (otherwise it is `procedureInput[itemVar]`). */
  readonly value?: unknown;
}

/**
 * What a step does when its task does not complete (it fails, halts or is blocked): while it has
 * attempts left, the step and the steps named in `rerun` go back to `pending` instead of the plan
 * pausing. `rerun` names steps this step depends on (a verification step reruns the build it judged);
 * their next tasks, and this step's, get the failure as an untrusted `plan.retry` context item.
 */
export interface PlanStepRetry {
  /** Attempts in all, counting the first (2 to 10). */
  readonly maxAttempts: number;
  readonly rerun?: readonly string[];
  readonly onExhausted?: StepExhaustedAction;
}

/** The failure a retried step (and the steps it reran) carries into its next attempt. */
export interface PlanStepFailure {
  readonly stepId: string;
  readonly taskId: string;
  readonly attempt: number;
  readonly status: string;
  readonly haltCode?: string;
  readonly haltReason?: string;
  /** Bounded, redacted excerpt of diagnostic output from the failed step (carried as tainted context). */
  readonly detail?: string;
}

export type PlanStatus = 'active' | 'completed' | 'paused' | 'cancelled';
export type PlanStepStatus = 'pending' | 'running' | 'completed' | 'failed' | 'skipped';

export interface PlanStep {
  readonly id: string;
  readonly title: string;
  readonly prompt: string;
  readonly status: PlanStepStatus;
  /** Ids of steps that must be `completed` first. */
  readonly dependsOn?: readonly string[];
  readonly workerRole?: string;
  readonly agentDefId?: string;
  /**
   * The agent the step's tasks ask for by name (`TaskRecord.agentDefName`): each task resolves it
   * when its run starts, so a rerun of the step (a new task) runs the version active then.
   */
  readonly agentDefName?: string;
  readonly procedureInput?: Readonly<Record<string, unknown>>;
  /**
   * The attempt number of this step's latest task (its id ends `-a<attempt>`). A revision that keeps
   * a step id carries the number on, so a revised step never reuses an earlier task's id.
   */
  readonly attempt?: number;
  readonly taskId?: string;
  readonly completedAt?: string;
  readonly skippedAt?: string;
  /** When true, `revisePlan` with `preserveFrozen !== false` refuses to drop this step. */
  readonly mandatory?: boolean;
  /** Stamped `true` upon completion; preserved across revisions when `preserveFrozen !== false`. */
  readonly frozen?: boolean;
  /** Optional branch condition evaluated against a completed ancestor's `structuredOutput`. */
  readonly when?: StepCondition;
  /** Optional dynamic fan-out template expanding into up to 32 parallel child shards from an ancestor array field. */
  readonly forEach?: StepForEachSpec;
  /** Template step id when this step was dynamically expanded from a `forEach` step. */
  readonly expandedFromStepId?: string;
  /**
   * For a step expanded from a `forEach`: the element it handles, `procedureInput[itemVar]`. The
   * element comes from an upstream task's output, so its task gets it as an untrusted
   * `plan.step_context` item, never inside its prompt.
   */
  readonly forEachItem?: StepForEachItem;
  /** Action taken when this step fails with no retries remaining (`'pause'` default or `'replan'`). */
  readonly onExhausted?: StepExhaustedAction;
  /** Optional bounded context items projected from completed ancestor steps. */
  readonly contextFromSteps?: readonly StepContextRef[];
  /** Optional blackboard resource scope whose active frozen contracts are injected as `plan.contract` context items. */
  readonly blackboardContractsScope?: string;
  /**
   * Why a `failed` step failed for good: the code `createTask` refused it with (a
   * `TASK_CREATE_REFUSAL_CODES` code such as `WORKER_ROLE_NOT_CREATABLE`; the step has no task), or
   * the planner's `noRetryCodes` code its task failed with (an image missing, say: the step was not
   * retried). Retrying the same step fails the same way; fix the cause or revise it.
   */
  readonly failureCode?: string;
  /** Checks the step's task must pass to complete, besides the goal's (see `TaskAcceptanceCriterion`). */
  readonly acceptanceCriteria?: readonly TaskAcceptanceCriterion[];
  readonly retry?: PlanStepRetry;
  /** The JSON Schema the step's task's structured output must match (see `PlanStepInput.outputSchema`). */
  readonly outputSchema?: JsonSchema;
  /** This step's own task priority (`0..100`), over the plan's. */
  readonly priority?: number;
  /** This step's own task urgency, over the plan's. */
  readonly urgency?: TaskUrgency;
  /** The failure that sent this step back to `pending` (its own, or a later step's that reran it). */
  readonly lastFailure?: PlanStepFailure;
}

export interface PlanStepInput {
  readonly id?: string;
  readonly title: string;
  readonly prompt: string;
  readonly dependsOn?: readonly string[];
  readonly workerRole?: string;
  readonly agentDefId?: string;
  /** The agent the step's tasks ask for by name; a step names its agent by `agentDefId` or by this, not both. */
  readonly agentDefName?: string;
  /** Plain JSON for the step's task; may hold `StepOutputRef` values, resolved when the step starts. */
  readonly procedureInput?: Readonly<Record<string, unknown>>;
  readonly mandatory?: boolean;
  readonly when?: StepCondition;
  readonly forEach?: StepForEachSpec;
  readonly onExhausted?: StepExhaustedAction;
  readonly contextFromSteps?: readonly StepContextRef[];
  readonly blackboardContractsScope?: string;
  readonly acceptanceCriteria?: readonly TaskAcceptanceCriterion[];
  readonly retry?: PlanStepRetry;
  /**
   * The JSON Schema the step's task's structured output must match (`TaskRecord.outputSchema`): its
   * executor asks for it (a CLI agent ends its reply with the JSON value) and the task completes only
   * with a matching value, which a later step reads with `select: "structuredField"`. Checked when the
   * plan is created, as `createTask` checks it.
   */
  readonly outputSchema?: JsonSchema;
  /** Overrides the plan's priority for this step's tasks (`0..100`, higher runs first). */
  readonly priority?: number;
  /** Overrides the plan's urgency for this step's tasks. */
  readonly urgency?: TaskUrgency;
}

export interface PlanRecord {
  /** See `CreatePlanInput.continueOnStepFailure`; kept across revisions. */
  readonly continueOnStepFailure?: boolean;
  /** See `CreatePlanInput.priority`; kept across revisions. */
  readonly priority?: number;
  /** See `CreatePlanInput.urgency`; kept across revisions. */
  readonly urgency?: TaskUrgency;
  readonly id: string;
  readonly tenantId: string;
  readonly goalId: string;
  readonly goalKind: GoalKind;
  readonly goalRevision: number;
  readonly stale: boolean;
  readonly status: PlanStatus;
  readonly steps: readonly PlanStep[];
  readonly checkIntervalMs?: number;
  /** Optional rolling window (ms) over which `maxSubtasksPerGoal` is rate-limited for continuous plans. */
  readonly subtaskWindowMs?: number;
  /** Timestamps (epoch ms) of continuous subtasks started within the active `subtaskWindowMs`. */
  readonly subtaskWindowTimestampsMs?: readonly number[];
  readonly checkPrompt?: string;
  readonly checksCompleted: number;
  readonly subtasksCreated: number;
  /**
   * The plan's place in its event chain (`handles.eventChains`): a finite plan's step and replan tasks
   * are created from one hop below it, so a plan of any length stays within the kernel's event depth
   * limit, and a continuous plan's first check timer is set there. Absent on a plan made before plans
   * kept it, or by a planner without `eventChains`.
   */
  readonly chainAnchorId?: string;
  readonly lastCheckOutcome?: 'action_taken' | 'no_action';
  readonly lastCheckAt?: string;
  readonly activeTaskId?: string;
  /** Tasks running now. `activeTaskId` stays equal to `activeTaskIds[0]` for existing readers. */
  readonly activeTaskIds?: readonly string[];
  /**
   * The task whose end the plan recorded last. A redelivered end of that task picks up what followed
   * it (the next step's task, the next check's timer) if that had not happened yet.
   */
  readonly lastTaskId?: string;
  /**
   * The highest attempt number used for each step id over every revision of the plan. A step that a
   * revision removes and a later one brings back still starts after it, so no task id is reused.
   */
  readonly stepAttempts?: Readonly<Record<string, number>>;
  /** Number of live replanning tasks spawned so far for this plan. */
  readonly replanCount?: number;
  /** Maximum live replans allowed (`0..2`, default `2`). */
  readonly maxReplans?: number;
  readonly replanAgentDefId?: string;
  /** The agent replan tasks ask for by name, instead of `replanAgentDefId`. */
  readonly replanAgentDefName?: string;
  readonly replanWorkerRole?: string;
  /** Context every step task of the plan gets first (`CreatePlanInput.contextItems`). */
  readonly contextItems?: readonly ContextItem[];
  /** Currently running replanning task id when `onExhausted: 'replan'` triggered. */
  readonly activeReplanTaskId?: string;
  /** The timer of a continuous plan's next check; absent while a check runs or the plan is stopped. */
  readonly nextTimerId?: string;
  /**
   * The latest check timer a continuous plan set, kept after it fired: the next one follows it
   * (`ScheduleTimerInput.continues`), so the plan's checks stay as deep in its event chain as the first.
   */
  readonly lastTimerId?: string;
  /**
   * Why the plan paused itself (`PLAN_STEP_FAILED`, `PLAN_BUDGET_LIMIT_EXCEEDED`); absent when a
   * person paused it or it is running. Cleared when it resumes.
   */
  readonly haltCode?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CreatePlanInput {
  readonly goalId: string;
  readonly steps?: readonly PlanStepInput[];
  readonly checkIntervalMs?: number;
  /** Optional rolling window (ms, >= 1000) for continuous plans so `maxSubtasksPerGoal` acts as a rolling rate cap instead of a permanent lifetime cap. */
  readonly subtaskWindowMs?: number;
  readonly checkPrompt?: string;
  /** Default true: kicks off ready step(s) (finite) or check 1 (continuous) immediately on active goals. */
  readonly startImmediately?: boolean;
  /**
   * Finite plans, default false: a failed step stops every new dispatch and the plan pauses once
   * nothing runs. When true, a failed step blocks only the steps that depend on it; independent
   * branches keep running, and the plan pauses (`PLAN_STEP_FAILED`) once nothing else can run.
   */
  readonly continueOnStepFailure?: boolean;
  /** Maximum bounded live replans when a step with `onExhausted: 'replan'` exhausts attempts (`0..2`, default `2`). */
  readonly maxReplans?: number;
  readonly replanAgentDefId?: string;
  /** The agent replan tasks ask for by name, instead of `replanAgentDefId`. */
  readonly replanAgentDefName?: string;
  readonly replanWorkerRole?: string;
  /**
   * Context every step task of the plan gets first (each step and fan-out shard), for example the
   * untrusted request the plan was started for. At most `MAX_PLAN_CONTEXT_ITEMS` items and
   * `MAX_PLAN_CONTEXT_BYTES` as JSON. Only a port caller sets it: the planner tools do not take it.
   */
  readonly contextItems?: readonly ContextItem[];
  /**
   * The priority (`0..100`, higher runs first) of every task the planner creates for this plan:
   * its steps, fan-out shards, replan and check tasks; a step's own `priority` overrides it. A
   * worker pool leases by priority, then age, so a more urgent plan's waiting work goes first.
   * Without it planned work keeps first-in, first-out order.
   */
  readonly priority?: number;
  /** The urgency of every task the plan creates (a worker pool maps it to a priority); a step's own overrides it. */
  readonly urgency?: TaskUrgency;
}

/**
 * A revision. `steps` replaces the step list: running step tasks are halted with `PLAN_REVISED`,
 * and on an active plan the new list's ready steps start at once. A step id that was used before
 * continues its attempt numbering. Without `steps`, the revision refreshes a stale plan (and starts
 * its ready steps if it is active).
 */
export interface RevisePlanInput {
  readonly steps?: readonly PlanStepInput[];
  readonly checkIntervalMs?: number;
  readonly checkPrompt?: string;
  /** When true (default), completed frozen steps are preserved intact and mandatory steps cannot be dropped. */
  readonly preserveFrozen?: boolean;
}

export interface PlannerPort {
  /**
   * Creates a plan. Every step is checked with `tasks.checkCreateTask` first, so a step the tasks kit
   * would refuse (a role this workspace may not create, a malformed agent id) refuses the whole plan
   * with that code before anything is written. `revisePlan` checks its new steps the same way.
   */
  createPlan(ctx: RuntimeContext, input: CreatePlanInput): Promise<PlanRecord>;
  getPlan(ctx: RuntimeContext, planId: string): Promise<PlanRecord | undefined>;
  getPlanForGoal(ctx: RuntimeContext, goalId: string): Promise<PlanRecord | undefined>;
  listPlans(ctx: RuntimeContext, filter?: { readonly status?: PlanStatus }): Promise<readonly PlanRecord[]>;
  revisePlan(ctx: RuntimeContext, planId: string, patch: RevisePlanInput): Promise<PlanRecord>;
  /**
   * Moves a plan (contract review #18). `paused`, `cancelled` and `completed` cancel its pending
   * timer. `active` on a paused plan resumes it: a finite plan retries its failed step (or starts
   * its next pending one) now, a continuous one schedules its next check one interval out; a plan
   * whose subtask allowance is spent refuses (`PLAN_BUDGET_LIMIT_EXCEEDED`). A completed or
   * cancelled plan is closed and refuses every move (`PLAN_CLOSED`).
   */
  setPlanStatus(ctx: RuntimeContext, planId: string, status: PlanStatus): Promise<PlanRecord>;
}

export interface PlannerContractFixture {
  planner: PlannerPort;
  goals: GoalsPort;
  tasks: TasksPort;
  ctx: RuntimeContext;
  otherTenantCtx: RuntimeContext;
  advanceMs: (ms: number) => void;
  fireDueTimers: () => Promise<unknown>;
  drainEvents: (tenantId: string) => Promise<unknown>;
  cleanup?: () => Promise<void> | void;
}

export type PlannerContractFixtureBuilder = () =>
  | Promise<PlannerContractFixture>
  | PlannerContractFixture;

export interface PlannerContractCase {
  name: string;
  run(): Promise<void>;
}

export function buildPlannerContractCases(
  createFixture: PlannerContractFixtureBuilder
): readonly PlannerContractCase[] {
  const withFixture = async (body: (f: PlannerContractFixture) => Promise<void>): Promise<void> => {
    const fixture = await createFixture();
    try {
      await body(fixture);
    } finally {
      await fixture.cleanup?.();
    }
  };

  return [
    {
      name: 'advances finite multi-step plans step by step and enforces tenant isolation',
      run: () =>
        withFixture(async ({ planner, goals, tasks, ctx, otherTenantCtx, drainEvents }) => {
          const goal = await goals.createGoal(ctx, {
            title: 'Deliver multi-step report',
            kind: 'finite',
            requireEvidence: false,
          });
          const plan = await planner.createPlan(ctx, {
            goalId: goal.id,
            steps: [
              { id: 'step-1', title: 'Collect baseline', prompt: 'Gather metrics' },
              { id: 'step-2', title: 'Summarize findings', prompt: 'Write summary' },
            ],
          });
          assert.equal(plan.status, 'active');
          assert.equal(plan.goalKind, 'finite');
          assert.equal(plan.goalRevision, 1);
          assert.equal(plan.stale, false);
          assert.equal(plan.steps[0]!.status, 'running');
          assert.equal(plan.steps[1]!.status, 'pending');
          assert.ok(plan.activeTaskId);
          assert.equal(plan.subtasksCreated, 1);

          // Tenant isolation
          assert.equal(await planner.getPlan(otherTenantCtx, plan.id), undefined);
          assert.equal(await planner.getPlanForGoal(otherTenantCtx, goal.id), undefined);
          assert.deepEqual(await planner.listPlans(otherTenantCtx), []);

          tasks.registerExecutor(async (runCtx, task) => {
            const done = await tasks.completeTask(runCtx, task.id, { output: `done:${task.id}` });
            assert.equal(done.completed, true);
            return done.task;
          });

          // Finish step 1 -> step 2 becomes running
          await tasks.runTask(ctx, plan.activeTaskId!);
          await drainEvents(ctx.tenantId);

          const mid = (await planner.getPlan(ctx, plan.id))!;
          assert.equal(mid.status, 'active');
          assert.equal(mid.steps[0]!.status, 'completed');
          assert.equal(mid.steps[1]!.status, 'running');
          assert.ok(mid.activeTaskId);
          assert.notEqual(mid.activeTaskId, plan.activeTaskId);
          assert.equal(mid.subtasksCreated, 2);

          // Finish step 2 -> plan reaches completed
          await tasks.runTask(ctx, mid.activeTaskId!);
          await drainEvents(ctx.tenantId);

          const end = (await planner.getPlan(ctx, plan.id))!;
          assert.equal(end.status, 'completed');
          assert.equal(end.activeTaskId, undefined);
          assert.equal(end.steps[1]!.status, 'completed');
        }),
    },
    {
      name: 'keeps continuous goals active after silent checks and schedules subsequent checks via timer',
      run: () =>
        withFixture(async ({ planner, goals, tasks, ctx, advanceMs, fireDueTimers, drainEvents }) => {
          const goal = await goals.createGoal(ctx, {
            title: 'Monitor service posture',
            kind: 'continuous',
            requireEvidence: false,
          });
          const plan = await planner.createPlan(ctx, {
            goalId: goal.id,
            checkIntervalMs: 30_000,
            checkPrompt: 'Run periodic posture check',
          });
          assert.equal(plan.goalKind, 'continuous');
          assert.equal(plan.status, 'active');
          assert.ok(plan.activeTaskId);

          tasks.registerExecutor(async (runCtx, task) => {
            const done = await tasks.completeTask(runCtx, task.id, {
              output: 'Posture healthy (no action needed)',
              structuredOutput: { noAction: true, status: 'healthy' },
            });
            assert.equal(done.completed, true);
            return done.task;
          });

          const firstTaskId = plan.activeTaskId!;
          await tasks.runTask(ctx, firstTaskId);
          await drainEvents(ctx.tenantId);

          const afterFirst = (await planner.getPlan(ctx, plan.id))!;
          assert.equal(afterFirst.status, 'active');
          assert.equal(afterFirst.checksCompleted, 1);
          assert.equal(afterFirst.lastCheckOutcome, 'no_action');
          assert.equal(afterFirst.activeTaskId, undefined);
          assert.ok(afterFirst.nextTimerId, 'must schedule next continuous monitoring timer');
          assert.equal((await goals.getGoal(ctx, goal.id))?.status, 'active');

          // Advance past interval, fire timer, drain events -> next check task spawned
          advanceMs(30_000);
          await fireDueTimers();
          await drainEvents(ctx.tenantId);

          const afterTimer = (await planner.getPlan(ctx, plan.id))!;
          assert.equal(afterTimer.status, 'active');
          assert.equal(afterTimer.subtasksCreated, 2);
          assert.ok(afterTimer.activeTaskId);
          assert.notEqual(afterTimer.activeTaskId, firstTaskId);
          assert.equal(afterTimer.nextTimerId, undefined);
          // contract review #19: a check a timer started acts for the actor who set the plan up, so
          // revoking that actor's scopes stops their plan's later checks too.
          assert.equal((await tasks.getTask(ctx, afterTimer.activeTaskId!))?.actorId, ctx.actorId);
        }),
    },
    {
      name: 'contract review #18: a paused continuous plan resumes its checks, and a closed plan stays closed',
      run: () =>
        withFixture(async ({ planner, goals, tasks, ctx, advanceMs, fireDueTimers, drainEvents }) => {
          const goal = await goals.createGoal(ctx, { title: 'Watch queue depth', kind: 'continuous', requireEvidence: false });
          const plan = await planner.createPlan(ctx, { goalId: goal.id, checkIntervalMs: 10_000 });
          tasks.registerExecutor(async (runCtx, task) => {
            const done = await tasks.completeTask(runCtx, task.id, { output: 'ok', structuredOutput: { noAction: true } });
            return done.task;
          });
          await tasks.runTask(ctx, plan.activeTaskId!);
          await drainEvents(ctx.tenantId);
          assert.ok((await planner.getPlan(ctx, plan.id))?.nextTimerId);

          const paused = await planner.setPlanStatus(ctx, plan.id, 'paused');
          assert.equal(paused.status, 'paused');
          assert.equal(paused.nextTimerId, undefined);
          advanceMs(10_000);
          await fireDueTimers();
          await drainEvents(ctx.tenantId);
          assert.equal((await planner.getPlan(ctx, plan.id))?.subtasksCreated, 1, 'a paused plan runs no check');

          const resumed = await planner.setPlanStatus(ctx, plan.id, 'active');
          assert.equal(resumed.status, 'active');
          assert.ok(resumed.nextTimerId, 'resuming schedules the next check');
          advanceMs(10_000);
          await fireDueTimers();
          await drainEvents(ctx.tenantId);
          const checking = (await planner.getPlan(ctx, plan.id))!;
          assert.equal(checking.subtasksCreated, 2);
          assert.ok(checking.activeTaskId);

          const cancelled = await planner.setPlanStatus(ctx, plan.id, 'cancelled');
          assert.equal(cancelled.status, 'cancelled');
          await assert.rejects(
            planner.setPlanStatus(ctx, plan.id, 'active'),
            (err: unknown) => (err as { code?: unknown }).code === PLAN_CLOSED
          );
        }),
    },
    {
      name: 'contract review #18: a finite plan pauses on a failed step and retries it when resumed',
      run: () =>
        withFixture(async ({ planner, goals, tasks, ctx, drainEvents }) => {
          const goal = await goals.createGoal(ctx, { title: 'Two-step job', kind: 'finite', requireEvidence: false });
          const plan = await planner.createPlan(ctx, {
            goalId: goal.id,
            steps: [
              { id: 's1', title: 'One', prompt: 'Do one' },
              { id: 's2', title: 'Two', prompt: 'Do two' },
            ],
          });
          let failNext = true;
          tasks.registerExecutor(async (runCtx, task) => {
            if (failNext) {
              failNext = false;
              return tasks.transitionTask(runCtx, task.id, 'failed', { haltReason: 'flaky' });
            }
            return (await tasks.completeTask(runCtx, task.id, { output: 'done' })).task;
          });
          await tasks.runTask(ctx, plan.activeTaskId!).catch(() => undefined);
          await drainEvents(ctx.tenantId);
          const halted = (await planner.getPlan(ctx, plan.id))!;
          assert.equal(halted.status, 'paused');
          assert.equal(halted.haltCode, PLAN_STEP_FAILED);
          assert.equal(halted.steps[0]!.status, 'failed');

          const resumed = await planner.setPlanStatus(ctx, plan.id, 'active');
          assert.equal(resumed.status, 'active');
          assert.equal(resumed.haltCode, undefined);
          assert.equal(resumed.steps[0]!.status, 'running', 'the failed step is tried again');
          assert.ok(resumed.activeTaskId);
          assert.notEqual(resumed.activeTaskId, plan.activeTaskId);
        }),
    },
    {
      name: 'marks plans stale and cancels pending timer on goal.revised until revisePlan refreshes them',
      run: () =>
        withFixture(async ({ planner, goals, tasks, ctx, advanceMs, fireDueTimers, drainEvents }) => {
          const goal = await goals.createGoal(ctx, {
            title: 'Continuous watcher',
            kind: 'continuous',
            requireEvidence: false,
          });
          const plan = await planner.createPlan(ctx, {
            goalId: goal.id,
            checkIntervalMs: 10_000,
          });
          tasks.registerExecutor(async (runCtx, task) => {
            const done = await tasks.completeTask(runCtx, task.id, {
              output: 'Silent check ok',
              structuredOutput: { silent: true },
            });
            return done.task;
          });
          await tasks.runTask(ctx, plan.activeTaskId!);
          await drainEvents(ctx.tenantId);

          const scheduled = (await planner.getPlan(ctx, plan.id))!;
          assert.ok(scheduled.nextTimerId);

          await goals.reviseGoal(ctx, goal.id, { title: 'Updated watcher threshold' });
          await drainEvents(ctx.tenantId);

          const stalePlan = (await planner.getPlan(ctx, plan.id))!;
          assert.equal(stalePlan.stale, true);
          assert.equal(stalePlan.nextTimerId, undefined);

          // Timer was cancelled, so advancing & firing spawns no new check
          advanceMs(10_000);
          await fireDueTimers();
          await drainEvents(ctx.tenantId);
          assert.equal((await planner.getPlan(ctx, plan.id))?.subtasksCreated, 1);

          const refreshed = await planner.revisePlan(ctx, plan.id, { checkIntervalMs: 15_000 });
          assert.equal(refreshed.stale, false);
          assert.equal(refreshed.goalRevision, 2);
          assert.equal(refreshed.checkIntervalMs, 15_000);
        }),
    },
    {
      name: 'forwards step procedureInput across multi-step DAGs and rejects invalid or oversized procedureInput atomically',
      run: () =>
        withFixture(async ({ planner, goals, tasks, ctx, drainEvents }) => {
          const goal = await goals.createGoal(ctx, {
            title: 'Two-stage pipeline',
            kind: 'finite',
            requireEvidence: false,
          });
          tasks.registerExecutor(async (runCtx, task) => {
            return (await tasks.completeTask(runCtx, task.id, { output: `ok:${task.id}` })).task;
          });

          // Oversized (> 64 KiB) procedureInput is rejected before writing any plan.
          await assert.rejects(
            () =>
              planner.createPlan(ctx, {
                goalId: goal.id,
                steps: [
                  {
                    id: 'big',
                    title: 'Oversized step',
                    prompt: 'Run big',
                    procedureInput: { blob: 'x'.repeat(70_000) },
                  },
                ],
              }),
            (err: unknown) => (err as { code?: unknown })?.code === 'INVALID_PROCEDURE_INPUT'
          );
          assert.equal(await planner.getPlanForGoal(ctx, goal.id), undefined);

          const plan = await planner.createPlan(ctx, {
            goalId: goal.id,
            steps: [
              {
                id: 'build',
                title: 'Build delta',
                prompt: 'Create delta',
                procedureInput: { session: { workspace: 'main' } },
              },
              {
                id: 'ship',
                title: 'Ship release',
                prompt: 'Apply release',
                dependsOn: ['build'],
                procedureInput: { releaseTag: 'v1' },
              },
            ],
          });
          const firstTask = (await tasks.getTask(ctx, plan.activeTaskId!))!;
          assert.deepEqual(firstTask.procedureInput, { session: { workspace: 'main' } });

          await tasks.runTask(ctx, firstTask.id);
          await drainEvents(ctx.tenantId);

          const mid = (await planner.getPlan(ctx, plan.id))!;
          const secondTask = (await tasks.getTask(ctx, mid.activeTaskId!))!;
          assert.deepEqual(secondTask.procedureInput, { releaseTag: 'v1' });
        }),
    },
  ];
}
