import { BUDGET_CONTRACT, BUDGET_PORT, budgetScopeFor, type BudgetPort } from '@nsym/contract-budget';
import {
  EXECUTOR_POINTS,
  type ContextBuildInput,
  type HarnessStepInput,
} from '@nsym/contract-executor';
import {
  EVENT_GOAL_REVISED,
  GOALS_CONTRACT,
  GOALS_EVENTS,
  GOALS_PORT,
  type GoalRecord,
  type GoalRevisedPayload,
  type GoalsPort,
} from '@nsym/contract-goals';
import { ARTIFACTS_CONTRACT, ARTIFACTS_PORT, type ArtifactsPort } from '@nsym/contract-artifacts';
import { BLACKBOARD_CONTRACT, BLACKBOARD_PORT, type BlackboardPort } from '@nsym/contract-blackboard';
import { CONSTRAINTS_CONTRACT, CONSTRAINTS_PORT, type ConstraintsPort } from '@nsym/contract-constraints';
import { CONVERGENCE_CONTRACT, CONVERGENCE_PORT, type ConvergencePort } from '@nsym/contract-convergence';
import {
  CODE_INVALID_PLAN_CYCLE,
  CODE_INVALID_PLAN_DEPENDENCY,
  CODE_INVALID_STEP_CONDITION,
  CODE_INVALID_STEP_REFERENCE,
  CODE_INVALID_STEP_RETRY,
  CODE_PLAN_MANDATORY_STEP_DROPPED,
  CODE_PLAN_PROCEDURE_INPUT_FORBIDDEN,
  CODE_PLAN_SPLIT_RULE_VIOLATION,
  CODE_PLAN_TRIAL_DENIED,
  CODE_STEP_REFERENCE_UNRESOLVED,
  EVENT_PLAN_BUDGET_EXHAUSTED,
  EVENT_PLAN_COMPLETED,
  EVENT_PLAN_STEP_FAILED,
  HALT_PLAN_CANCELLED,
  HALT_PLAN_REVISED,
  PLAN_CONTRACT_CONTEXT_KIND,
  PLAN_RETRY_CONTEXT_KIND,
  PLAN_STEP_CONTEXT_KIND,
  PLAN_BUDGET_LIMIT_EXCEEDED,
  PLAN_CLOSED,
  PLAN_INACTIVE,
  PLAN_STALE_GOAL_REVISION,
  PLAN_STEP_FAILED,
  PLAN_STEP_STALLED,
  PLANNER_CONTRACT,
  PLANNER_CREATE_PLAN_TOOL,
  PLANNER_EVENTS,
  PLANNER_PORT,
  PLANNER_REVISE_PLAN_TOOL,
  STEP_OUTPUT_REF_KEY,
  type CreatePlanInput,
  type PlanBudgetExhaustedPayload,
  type PlanCompletedPayload,
  type PlanStepFailedPayload,
  type PlannerPort,
  type PlanRecord,
  type PlanStatus,
  type PlanStep,
  type PlanStepFailure,
  type PlanStepInput,
  type PlanStepRetry,
  type RevisePlanInput,
  type StepCondition,
  type StepContextRef,
} from '@nsym/contract-planner';
import { SCHEDULER_CONTRACT, SCHEDULER_PORT, TIMER_SIGNAL_KIND, type SchedulerPort } from '@nsym/contract-scheduler';
import { SECRETS_CONTRACT, SECRETS_PORT, type SecretsPort } from '@nsym/contract-secrets';
import {
  CODE_INVALID_PROCEDURE_INPUT,
  EVENT_SIGNAL_RESOLVED,
  EVENT_TASK_CHANGED,
  TASKS_CONTRACT,
  TASKS_EVENTS,
  TASKS_PORT,
  describeInvalidTaskCriteria,
  isTaskCreateRefusal,
  isTerminalTaskStatus,
  type SignalResolvedPayload,
  type TaskChangedPayload,
  type TasksPort,
} from '@nsym/contract-tasks';
import { TOOLS_CONTRACT, TOOLS_PORT, type ToolsPort } from '@nsym/contract-tools';
import {
  captureAllows,
  compareText,
  EVIDENCE_FIELD_PATH_RE,
  readOwnDottedPath,
  sha256Hex,
  StoreError,
  type ContextItem,
  type KitDefinition,
  type KitManifest,
  type RuntimeContext,
} from '@nsym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const PLANNER_KIT: KitManifest = kitJson as KitManifest;

const PLANS_COLLECTION = 'plans' as const;
const MAX_CAS_RETRIES = 6;
/** The most attempts a step's `retry` may allow. */
const MAX_STEP_ATTEMPTS = 10;
/** Longest halt reason carried into a retried step's context. */
const MAX_RETRY_REASON_CHARS = 2_000;
/** Longest diagnostic artifact excerpt carried into a retried step's tainted context. */
const MAX_RETRY_DETAIL_CHARS = 4_000;
/** Largest diagnostic artifact read when building retry context. */
const MAX_RETRY_ARTIFACT_BYTES = 262_144;
const TREE_DELTA_CONTENT_TYPE = 'application/vnd.nsym.tree-delta+json';

function isReadableTextContentType(contentType: string): boolean {
  const mime = contentType.split(';', 1)[0]!.trim().toLowerCase();
  if (mime === TREE_DELTA_CONTENT_TYPE) return false;
  return mime.startsWith('text/') || mime === 'application/json' || mime.endsWith('+json');
}

function boundRetryDetail(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  const marker = '\n... [truncated] ...\n';
  if (maxChars <= marker.length + 16) return trimmed.slice(trimmed.length - maxChars);
  const keep = maxChars - marker.length;
  const head = Math.floor(keep * 0.25);
  const tail = keep - head;
  return `${trimmed.slice(0, head)}${marker}${trimmed.slice(trimmed.length - tail)}`;
}

function boundRetryPayload(text: string, contentType: string, maxChars: number): string {
  const mime = contentType.split(';', 1)[0]!.trim().toLowerCase();
  const isJson = mime === 'application/json' || mime.endsWith('+json');
  const trimmed = text.trim();
  if (!isJson) return boundRetryDetail(trimmed, maxChars);
  try {
    const parsed: unknown = JSON.parse(trimmed);
    const compact = JSON.stringify(parsed);
    if (compact.length <= maxChars) return compact;
    const wrapperBudget = Math.max(64, maxChars - 96);
    return JSON.stringify({
      _truncated: true,
      originalChars: compact.length,
      preview: boundRetryDetail(compact, wrapperBudget),
    });
  } catch {
    return boundRetryDetail(trimmed, maxChars);
  }
}
const VALID_PLAN_STATUSES: readonly PlanStatus[] = ['active', 'completed', 'paused', 'cancelled'];
const POLICY_SOURCE = 'policy' as const;
const PLAN_CONTEXT_KIND = 'plan' as const;

function codedError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

function isCasConflict(err: unknown): boolean {
  if (err instanceof StoreError && err.code === 'CAS_CONFLICT') return true;
  return (err as { code?: unknown } | null)?.code === 'CAS_CONFLICT';
}

function activeIdsOf(plan: Pick<PlanRecord, 'activeTaskId' | 'activeTaskIds'>): readonly string[] {
  if (plan.activeTaskIds !== undefined) return plan.activeTaskIds;
  return plan.activeTaskId !== undefined ? [plan.activeTaskId] : [];
}

function withActiveIds(plan: PlanRecord, ids: readonly string[]): PlanRecord {
  const { activeTaskId: _oldOne, activeTaskIds: _oldMany, ...rest } = plan;
  if (ids.length === 0) return rest;
  return {
    ...rest,
    activeTaskId: ids[0],
    activeTaskIds: [...ids],
  };
}

function resetStepToPending(step: PlanStep, decrementAttempt = false): PlanStep {
  const { taskId: _t, completedAt: _c, skippedAt: _sk, frozen: _fr, failureCode: _f, attempt, ...rest } = step;
  const nextAttempt =
    decrementAttempt && attempt !== undefined ? (attempt > 1 ? attempt - 1 : undefined) : attempt;
  return {
    ...rest,
    ...(nextAttempt !== undefined ? { attempt: nextAttempt } : {}),
    status: 'pending',
  };
}

function causalRerunSet(
  steps: readonly PlanStep[],
  failedStepId: string,
  explicitRerun: readonly string[]
): Set<string> {
  const result = new Set<string>([failedStepId]);
  if (explicitRerun.length === 0) return result;
  const ancestors = ancestorIds(steps);
  const failedAncestors = ancestors.get(failedStepId) ?? new Set<string>();
  for (const rootId of explicitRerun) {
    result.add(rootId);
    // Every intermediate step B on any directed path rootId -> ... -> B -> ... -> failedStepId
    for (const candidateId of failedAncestors) {
      if (ancestors.get(candidateId)?.has(rootId)) {
        result.add(candidateId);
      }
    }
  }
  return result;
}

/** The highest attempt number used per step id, over the current steps and every earlier revision. */
function usedStepAttempts(plan: Pick<PlanRecord, 'steps' | 'stepAttempts'>): Record<string, number> {
  const used: Record<string, number> = { ...(plan.stepAttempts ?? {}) };
  for (const s of plan.steps) {
    if (s.attempt !== undefined && s.attempt > (used[s.id] ?? 0)) used[s.id] = s.attempt;
  }
  return used;
}

function normalizeSteps(rawSteps: readonly PlanStepInput[] | undefined): PlanStep[] {
  if (!rawSteps) return [];
  const seen = new Set<string>();
  const steps: PlanStep[] = rawSteps.map((s, idx) => {
    if (s === null || typeof s !== 'object' || Array.isArray(s)) {
      throw codedError('INVALID_PLAN', `Plan step at index ${idx} must be an object.`);
    }
    const id = typeof s.id === 'string' && s.id.trim().length > 0 ? s.id.trim() : `step-${idx + 1}`;
    const title = typeof s.title === 'string' ? s.title.trim() : '';
    const prompt = typeof s.prompt === 'string' ? s.prompt.trim() : '';
    if (title.length === 0 || prompt.length === 0) {
      throw codedError('INVALID_PLAN', `Plan step "${id}" must have non-empty title and prompt.`);
    }
    if (seen.has(id)) {
      throw codedError('INVALID_PLAN', `Duplicate plan step id "${id}".`);
    }
    seen.add(id);

    let dependsOn: string[] | undefined;
    if (s.dependsOn !== undefined) {
      if (!Array.isArray(s.dependsOn)) {
        throw codedError(CODE_INVALID_PLAN_DEPENDENCY, `Plan step "${id}" dependsOn must be an array of step ids.`);
      }
      const cleanedDeps: string[] = [];
      for (const dep of s.dependsOn) {
        if (typeof dep !== 'string' || dep.trim().length === 0) {
          throw codedError(CODE_INVALID_PLAN_DEPENDENCY, `Plan step "${id}" contains an empty dependency id.`);
        }
        const d = dep.trim();
        if (!cleanedDeps.includes(d)) cleanedDeps.push(d);
      }
      dependsOn = cleanedDeps;
    }

    let workerRole: string | undefined;
    if (s.workerRole !== undefined) {
      if (typeof s.workerRole !== 'string' || s.workerRole.trim().length === 0) {
        throw codedError('INVALID_PLAN', `Plan step "${id}" workerRole must be a non-empty string.`);
      }
      workerRole = s.workerRole.trim();
    }

    let agentDefId: string | undefined;
    if (s.agentDefId !== undefined) {
      if (typeof s.agentDefId !== 'string' || s.agentDefId.trim().length === 0) {
        throw codedError('INVALID_PLAN', `Plan step "${id}" agentDefId must be a non-empty string.`);
      }
      agentDefId = s.agentDefId.trim();
    }

    let procedureInput: Readonly<Record<string, unknown>> | undefined;
    if (s.procedureInput !== undefined) {
      if (s.procedureInput === null || typeof s.procedureInput !== 'object' || Array.isArray(s.procedureInput)) {
        throw codedError(
          CODE_INVALID_PROCEDURE_INPUT,
          `Plan step "${id}" procedureInput must be a plain JSON object.`
        );
      }
      // A plain-JSON copy, as the tasks kit stores it: what the plan records is what its tasks get.
      try {
        procedureInput = JSON.parse(JSON.stringify(s.procedureInput)) as Readonly<Record<string, unknown>>;
      } catch {
        throw codedError(CODE_INVALID_PROCEDURE_INPUT, `Plan step "${id}" procedureInput must be plain JSON.`);
      }
    }

    let acceptanceCriteria: PlanStep['acceptanceCriteria'];
    if (s.acceptanceCriteria !== undefined) {
      const invalid = describeInvalidTaskCriteria(s.acceptanceCriteria);
      if (invalid !== undefined) throw codedError('INVALID_PLAN', `Plan step "${id}" ${invalid}`);
      acceptanceCriteria = structuredClone(s.acceptanceCriteria);
    }

    let retry: PlanStepRetry | undefined;
    if (s.retry !== undefined) {
      const r = s.retry as unknown as Record<string, unknown> | null;
      if (r === null || typeof r !== 'object' || Array.isArray(r)) {
        throw codedError(CODE_INVALID_STEP_RETRY, `Plan step "${id}" retry must be an object.`);
      }
      const max = r.maxAttempts;
      if (!Number.isInteger(max) || (max as number) < 2 || (max as number) > MAX_STEP_ATTEMPTS) {
        throw codedError(CODE_INVALID_STEP_RETRY, `Plan step "${id}" retry.maxAttempts must be an integer from 2 to ${MAX_STEP_ATTEMPTS}.`);
      }
      let rerun: string[] | undefined;
      if (r.rerun !== undefined) {
        if (!Array.isArray(r.rerun) || r.rerun.some((x) => typeof x !== 'string' || x.trim().length === 0)) {
          throw codedError(CODE_INVALID_STEP_RETRY, `Plan step "${id}" retry.rerun must be an array of step ids.`);
        }
        rerun = [...new Set((r.rerun as string[]).map((x) => x.trim()))];
      }
      retry = { maxAttempts: max as number, ...(rerun !== undefined ? { rerun } : {}) };
    }

    if (s.mandatory !== undefined && typeof s.mandatory !== 'boolean') {
      throw codedError('INVALID_PLAN', `Plan step "${id}" mandatory must be a boolean.`);
    }

    let when: StepCondition | undefined;
    if (s.when !== undefined) {
      const w = s.when as unknown as Record<string, unknown> | null;
      if (w === null || typeof w !== 'object' || Array.isArray(w)) {
        throw codedError(CODE_INVALID_STEP_CONDITION, `Plan step "${id}" when must be an object.`);
      }
      for (const k of Object.keys(w)) {
        if (!['$fromStep', 'path', 'equals', 'notEquals', 'exists'].includes(k)) {
          throw codedError(CODE_INVALID_STEP_CONDITION, `Plan step "${id}" when has unknown field "${k}".`);
        }
      }
      if (typeof w.$fromStep !== 'string' || w.$fromStep.trim().length === 0) {
        throw codedError(CODE_INVALID_STEP_CONDITION, `Plan step "${id}" when.$fromStep must be a non-empty string.`);
      }
      if (typeof w.path !== 'string' || !EVIDENCE_FIELD_PATH_RE.test(w.path)) {
        throw codedError(
          CODE_INVALID_STEP_CONDITION,
          `Plan step "${id}" when.path "${String(w.path)}" must match ${EVIDENCE_FIELD_PATH_RE}.`
        );
      }
      const isPrimitiveOrNull = (v: unknown): v is string | number | boolean | null =>
        v === null || typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v));
      if (w.equals !== undefined && !isPrimitiveOrNull(w.equals)) {
        throw codedError(CODE_INVALID_STEP_CONDITION, `Plan step "${id}" when.equals must be a primitive or null.`);
      }
      if (w.notEquals !== undefined && !isPrimitiveOrNull(w.notEquals)) {
        throw codedError(CODE_INVALID_STEP_CONDITION, `Plan step "${id}" when.notEquals must be a primitive or null.`);
      }
      if (w.exists !== undefined && typeof w.exists !== 'boolean') {
        throw codedError(CODE_INVALID_STEP_CONDITION, `Plan step "${id}" when.exists must be a boolean.`);
      }
      if (w.equals === undefined && w.notEquals === undefined && w.exists === undefined) {
        throw codedError(
          CODE_INVALID_STEP_CONDITION,
          `Plan step "${id}" when must define at least one of equals, notEquals, or exists.`
        );
      }
      when = {
        $fromStep: w.$fromStep.trim(),
        path: w.path,
        ...(w.equals !== undefined ? { equals: w.equals as string | number | boolean | null } : {}),
        ...(w.notEquals !== undefined ? { notEquals: w.notEquals as string | number | boolean | null } : {}),
        ...(w.exists !== undefined ? { exists: w.exists as boolean } : {}),
      };
    }

    let contextFromSteps: StepContextRef[] | undefined;
    if (s.contextFromSteps !== undefined) {
      if (!Array.isArray(s.contextFromSteps)) {
        throw codedError(CODE_INVALID_STEP_REFERENCE, `Plan step "${id}" contextFromSteps must be an array.`);
      }
      contextFromSteps = s.contextFromSteps.map((raw, cIdx) => {
        const r = raw as unknown as Record<string, unknown> | null;
        if (r === null || typeof r !== 'object' || Array.isArray(r)) {
          throw codedError(
            CODE_INVALID_STEP_REFERENCE,
            `Plan step "${id}" contextFromSteps[${cIdx}] must be an object.`
          );
        }
        for (const k of Object.keys(r)) {
          if (!['$fromStep', 'select', 'path', 'label', 'contentType', 'kind', 'key'].includes(k)) {
            throw codedError(
              CODE_INVALID_STEP_REFERENCE,
              `Plan step "${id}" contextFromSteps[${cIdx}] has unknown field "${k}".`
            );
          }
        }
        if (typeof r.$fromStep !== 'string' || r.$fromStep.trim().length === 0) {
          throw codedError(
            CODE_INVALID_STEP_REFERENCE,
            `Plan step "${id}" contextFromSteps[${cIdx}].$fromStep must be a non-empty string.`
          );
        }
        if (
          r.select !== 'output' &&
          r.select !== 'structuredOutput' &&
          r.select !== 'structuredField' &&
          r.select !== 'artifactId'
        ) {
          throw codedError(
            CODE_INVALID_STEP_REFERENCE,
            `Plan step "${id}" contextFromSteps[${cIdx}].select must be output, structuredOutput, structuredField, or artifactId.`
          );
        }
        if (r.select === 'structuredField') {
          if (typeof r.path !== 'string' || !EVIDENCE_FIELD_PATH_RE.test(r.path)) {
            throw codedError(
              CODE_INVALID_STEP_REFERENCE,
              `Plan step "${id}" contextFromSteps[${cIdx}].path must match ${EVIDENCE_FIELD_PATH_RE}.`
            );
          }
        } else if (r.path !== undefined) {
          throw codedError(
            CODE_INVALID_STEP_REFERENCE,
            `Plan step "${id}" contextFromSteps[${cIdx}].path only applies to select "structuredField".`
          );
        }
        for (const fk of ['contentType', 'kind', 'key'] as const) {
          if (r[fk] !== undefined) {
            if (r.select !== 'artifactId') {
              throw codedError(
                CODE_INVALID_STEP_REFERENCE,
                `Plan step "${id}" contextFromSteps[${cIdx}].${fk} only applies to select "artifactId".`
              );
            }
            if (typeof r[fk] !== 'string' || (r[fk] as string).length === 0) {
              throw codedError(
                CODE_INVALID_STEP_REFERENCE,
                `Plan step "${id}" contextFromSteps[${cIdx}].${fk} must be a non-empty string.`
              );
            }
          }
        }
        if (r.label !== undefined && (typeof r.label !== 'string' || r.label.trim().length === 0)) {
          throw codedError(
            CODE_INVALID_STEP_REFERENCE,
            `Plan step "${id}" contextFromSteps[${cIdx}].label must be a non-empty string.`
          );
        }
        return {
          $fromStep: r.$fromStep.trim(),
          select: r.select,
          ...(typeof r.path === 'string' ? { path: r.path } : {}),
          ...(typeof r.label === 'string' ? { label: r.label.trim() } : {}),
          ...(typeof r.contentType === 'string' ? { contentType: r.contentType } : {}),
          ...(typeof r.kind === 'string' ? { kind: r.kind } : {}),
          ...(typeof r.key === 'string' ? { key: r.key } : {}),
        };
      });
    }

    let blackboardContractsScope: string | undefined;
    if (s.blackboardContractsScope !== undefined) {
      if (typeof s.blackboardContractsScope !== 'string' || s.blackboardContractsScope.trim().length === 0) {
        throw codedError('INVALID_PLAN', `Plan step "${id}" blackboardContractsScope must be a non-empty string.`);
      }
      blackboardContractsScope = s.blackboardContractsScope.trim();
    }

    return {
      id,
      title,
      prompt,
      status: 'pending',
      ...(dependsOn !== undefined ? { dependsOn } : {}),
      ...(workerRole !== undefined ? { workerRole } : {}),
      ...(agentDefId !== undefined ? { agentDefId } : {}),
      ...(procedureInput !== undefined ? { procedureInput } : {}),
      ...(s.mandatory === true ? { mandatory: true } : {}),
      ...(when !== undefined ? { when } : {}),
      ...(contextFromSteps !== undefined ? { contextFromSteps } : {}),
      ...(blackboardContractsScope !== undefined ? { blackboardContractsScope } : {}),
      ...(acceptanceCriteria !== undefined ? { acceptanceCriteria } : {}),
      ...(retry !== undefined ? { retry } : {}),
    };
  });

  // Validate dependency existence, self-cycles, and DAG acyclicity via 3-color DFS.
  const byId = new Map<string, PlanStep>();
  for (const step of steps) byId.set(step.id, step);

  for (const step of steps) {
    for (const dep of step.dependsOn ?? []) {
      if (dep === step.id) {
        throw codedError(CODE_INVALID_PLAN_CYCLE, `Plan step "${step.id}" cannot depend on itself.`);
      }
      if (!byId.has(dep)) {
        throw codedError(
          CODE_INVALID_PLAN_DEPENDENCY,
          `Plan step "${step.id}" depends on unknown step "${dep}".`
        );
      }
    }
  }

  const color = new Map<string, 0 | 1 | 2>();
  const visit = (id: string): void => {
    color.set(id, 1);
    const step = byId.get(id)!;
    for (const dep of step.dependsOn ?? []) {
      const c = color.get(dep) ?? 0;
      if (c === 1) {
        throw codedError(CODE_INVALID_PLAN_CYCLE, `Plan dependency cycle detected involving step "${dep}".`);
      }
      if (c === 0) visit(dep);
    }
    color.set(id, 2);
  };
  for (const step of steps) {
    if ((color.get(step.id) ?? 0) === 0) visit(step.id);
  }

  // Output references and reruns may only name steps this one depends on (directly or through
  // others): those have completed whenever this step starts or fails.
  const ancestors = ancestorIds(steps);
  for (const step of steps) {
    const mine = ancestors.get(step.id)!;
    for (const ref of collectStepOutputRefs(step.procedureInput)) {
      if (typeof ref.value[STEP_OUTPUT_REF_KEY] !== 'string' || !mine.has(ref.value[STEP_OUTPUT_REF_KEY] as string)) {
        throw codedError(
          CODE_INVALID_STEP_REFERENCE,
          `Plan step "${step.id}" refers to step "${String(ref.value[STEP_OUTPUT_REF_KEY])}" at procedureInput.${ref.path}, which it does not depend on.`
        );
      }
      const invalid = describeInvalidStepOutputRef(ref.value);
      if (invalid !== undefined) {
        throw codedError(CODE_INVALID_STEP_REFERENCE, `Plan step "${step.id}" procedureInput.${ref.path}: ${invalid}`);
      }
    }
    for (const rerunId of step.retry?.rerun ?? []) {
      if (!mine.has(rerunId)) {
        throw codedError(CODE_INVALID_STEP_RETRY, `Plan step "${step.id}" retry.rerun names "${rerunId}", which it does not depend on.`);
      }
    }
    if (step.when !== undefined && !mine.has(step.when.$fromStep)) {
      throw codedError(
        CODE_INVALID_STEP_CONDITION,
        `Plan step "${step.id}" when refers to step "${step.when.$fromStep}", which it does not depend on.`
      );
    }
    for (const ctxRef of step.contextFromSteps ?? []) {
      if (!mine.has(ctxRef.$fromStep)) {
        throw codedError(
          CODE_INVALID_STEP_REFERENCE,
          `Plan step "${step.id}" contextFromSteps refers to step "${ctxRef.$fromStep}", which it does not depend on.`
        );
      }
    }
  }

  return steps;
}

/** Every step's dependencies, direct and indirect, under the plan's dependency rule. */
function ancestorIds(steps: readonly PlanStep[]): Map<string, Set<string>> {
  const isGraph = steps.some((s) => s.dependsOn !== undefined);
  const direct = new Map(steps.map((s, i) => [s.id, effectiveDependencies(steps, i, isGraph)]));
  const memo = new Map<string, Set<string>>();
  const visit = (id: string): Set<string> => {
    const known = memo.get(id);
    if (known) return known;
    const out = new Set<string>();
    memo.set(id, out);
    for (const dep of direct.get(id) ?? []) {
      out.add(dep);
      for (const a of visit(dep)) out.add(a);
    }
    return out;
  };
  for (const s of steps) visit(s.id);
  return memo;
}

const STEP_OUTPUT_REF_FIELDS = new Set([STEP_OUTPUT_REF_KEY, 'select', 'contentType', 'kind', 'key', 'path']);

/** Every `StepOutputRef` object inside a procedureInput, with its dotted path. */
function collectStepOutputRefs(
  value: unknown,
  path = ''
): { readonly path: string; readonly value: Record<string, unknown> }[] {
  if (value === null || typeof value !== 'object') return [];
  if (Array.isArray(value)) return value.flatMap((v, i) => collectStepOutputRefs(v, `${path}[${i}]`));
  const obj = value as Record<string, unknown>;
  if (Object.prototype.hasOwnProperty.call(obj, STEP_OUTPUT_REF_KEY)) return [{ path: path || '(root)', value: obj }];
  return Object.entries(obj).flatMap(([k, v]) => collectStepOutputRefs(v, path ? `${path}.${k}` : k));
}

function describeInvalidStepOutputRef(ref: Record<string, unknown>): string | undefined {
  for (const key of Object.keys(ref)) {
    if (!STEP_OUTPUT_REF_FIELDS.has(key)) return `unknown reference field "${key}".`;
  }
  if (
    ref.select !== 'taskId' &&
    ref.select !== 'runId' &&
    ref.select !== 'artifactId' &&
    ref.select !== 'structuredField'
  ) {
    return 'select must be "taskId", "runId", "artifactId" or "structuredField".';
  }
  for (const key of ['contentType', 'kind', 'key'] as const) {
    if (ref[key] !== undefined && (typeof ref[key] !== 'string' || (ref[key] as string).length === 0)) {
      return `${key} must be a non-empty string.`;
    }
  }
  if (ref.select !== 'artifactId' && (ref.contentType !== undefined || ref.kind !== undefined || ref.key !== undefined)) {
    return 'contentType, kind and key only apply to select "artifactId".';
  }
  if (ref.select === 'structuredField') {
    if (typeof ref.path !== 'string' || !EVIDENCE_FIELD_PATH_RE.test(ref.path)) {
      return `select "structuredField" requires a valid dotted path matching ${EVIDENCE_FIELD_PATH_RE}.`;
    }
  } else if (ref.path !== undefined) {
    return 'path only applies to select "structuredField".';
  }
  return undefined;
}

/**
 * Dependency rule: if NO step of a plan declares `dependsOn`, the plan is a sequential chain
 * (each step depends on the previous step). If ANY step declares `dependsOn`, the plan is a DAG
 * and steps without `dependsOn` (or with `[]`) are roots.
 */
function effectiveDependencies(steps: readonly PlanStep[], index: number, isGraph: boolean): readonly string[] {
  if (!isGraph) {
    return index === 0 ? [] : [steps[index - 1]!.id];
  }
  return steps[index]!.dependsOn ?? [];
}

function readyStepIndices(steps: readonly PlanStep[]): number[] {
  const isGraph = steps.some((s) => s.dependsOn !== undefined);
  const completedIds = new Set(steps.filter((s) => s.status === 'completed').map((s) => s.id));
  const ready: number[] = [];
  for (let i = 0; i < steps.length; i++) {
    if (steps[i]!.status !== 'pending') continue;
    const deps = effectiveDependencies(steps, i, isGraph);
    if (deps.every((d) => completedIds.has(d))) {
      ready.push(i);
    }
  }
  return ready;
}

function isNoActionOutput(structured: unknown): boolean {
  if (!structured || typeof structured !== 'object') return false;
  const obj = structured as Record<string, unknown>;
  return obj.noAction === true || obj.silent === true;
}

function parseStepsFromToolArg(raw: unknown, allowModelProcedureInput: boolean): PlanStepInput[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    throw codedError('INVALID_PLAN', 'steps must be an array.');
  }
  if (!allowModelProcedureInput) {
    for (const item of raw) {
      if (
        item !== null &&
        typeof item === 'object' &&
        !Array.isArray(item) &&
        (item as Record<string, unknown>).procedureInput !== undefined
      ) {
        throw codedError(
          CODE_PLAN_PROCEDURE_INPUT_FORBIDDEN,
          'Model tool calls cannot supply step procedureInput unless allowModelProcedureInput is enabled.'
        );
      }
    }
  }
  return raw as PlanStepInput[];
}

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

    const hasBudgetCapacity = async (ctx: RuntimeContext, goalId: string): Promise<boolean> => {
      if (await budget.isKillSwitchEnabled(ctx)) return false;
      const scopeId = budgetScopeFor({ goalId });
      if (!scopeId) return true;
      const ledger = await budget.getScopeBudget(ctx, scopeId);
      if (!ledger) return true;
      const l = ledger.limits;
      if (l.maxSteps !== undefined && ledger.usedSteps >= l.maxSteps) return false;
      if (l.maxActions !== undefined && ledger.usedActions >= l.maxActions) return false;
      if (l.maxTokens !== undefined && ledger.usedTokens >= l.maxTokens) return false;
      if (l.maxCostUsd !== undefined && ledger.usedCostUsd >= l.maxCostUsd) return false;
      if (
        l.maxDurationMs !== undefined &&
        ledger.firstActivityAtMs !== undefined &&
        ctx.nowMs() - ledger.firstActivityAtMs >= l.maxDurationMs
      ) {
        return false;
      }
      return true;
    };

    const planTransitionEvents = (
      ctx: RuntimeContext,
      prev: PlanRecord,
      next: PlanRecord
    ): Array<{ type: string; source: string; traceId: string; payload: unknown }> => {
      const events: Array<{ type: string; source: string; traceId: string; payload: unknown }> = [];
      const prevStepStatus = new Map(prev.steps.map((s) => [s.id, s.status]));
      for (const step of next.steps) {
        if (step.status === 'failed' && prevStepStatus.get(step.id) !== 'failed') {
          const payload: PlanStepFailedPayload = {
            planId: next.id,
            goalId: next.goalId,
            stepId: step.id,
            ...(step.taskId !== undefined ? { taskId: step.taskId } : {}),
            ...(step.failureCode !== undefined ? { failureCode: step.failureCode } : {}),
          };
          events.push({ type: EVENT_PLAN_STEP_FAILED, source: PLANNER_KIT.id, traceId: ctx.traceId, payload });
        }
      }
      if (prev.status !== 'completed' && next.status === 'completed') {
        const payload: PlanCompletedPayload = {
          planId: next.id,
          goalId: next.goalId,
          stepsCount: next.steps.length,
        };
        events.push({ type: EVENT_PLAN_COMPLETED, source: PLANNER_KIT.id, traceId: ctx.traceId, payload });
      }
      if (
        prev.haltCode !== PLAN_BUDGET_LIMIT_EXCEEDED &&
        next.haltCode === PLAN_BUDGET_LIMIT_EXCEEDED
      ) {
        const payload: PlanBudgetExhaustedPayload = {
          planId: next.id,
          goalId: next.goalId,
          goalKind: next.goalKind,
          subtasksCreated: next.subtasksCreated,
          maxSubtasksPerGoal,
        };
        events.push({ type: EVENT_PLAN_BUDGET_EXHAUSTED, source: PLANNER_KIT.id, traceId: ctx.traceId, payload });
      }
      return events;
    };

    const mutatePlan = async (
      ctx: RuntimeContext,
      planId: string,
      transform: (current: PlanRecord) => PlanRecord | undefined
    ): Promise<PlanRecord | undefined> => {
      const store = handles.storeFor(ctx);
      for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt++) {
        const doc = await store.get<PlanRecord>(PLANS_COLLECTION, planId);
        if (!doc) return undefined;
        const next = transform(doc.data);
        if (!next) return doc.data;
        const transitionEvents = planTransitionEvents(ctx, doc.data, next);
        try {
          await store.commit({
            writes: [
              {
                kind: 'put',
                collection: PLANS_COLLECTION,
                id: planId,
                data: next as unknown as Record<string, unknown>,
                expectedVersion: doc.version,
              },
            ],
            ...(transitionEvents.length > 0 ? { events: transitionEvents } : {}),
          });
          return next;
        } catch (err) {
          if (!isCasConflict(err) || attempt + 1 >= MAX_CAS_RETRIES) throw err;
        }
      }
      throw codedError('CAS_CONFLICT', `Could not update plan "${planId}" after concurrent modifications.`);
    };

    const pickActiveOrLatestPlanForGoal = (plans: readonly PlanRecord[]): PlanRecord | undefined => {
      const open = plans.find((p) => p.status === 'active' || p.status === 'paused');
      if (open) return open;
      return plans[plans.length - 1];
    };

    const haltTaskBestEffort = async (
      ctx: RuntimeContext,
      taskId: string,
      reason: string,
      haltCode: string = HALT_PLAN_REVISED
    ): Promise<void> => {
      try {
        const current = await tasks.getTask(ctx, taskId);
        if (!current || isTerminalTaskStatus(current.status)) return;
        await tasks.transitionTask(ctx, taskId, 'halted', {
          haltCode,
          haltReason: reason,
        });
      } catch {
        // Tolerate concurrent task transitions.
      }
    };

    /**
     * Reads a bounded, redacted excerpt from a failed step's newest textual diagnostic artifact
     * (`data` first, else non-delta `evidence`), strictly when `capture` permits content. Carried
     * only inside a `tainted: true` `plan.retry` context item.
     */
    const loadRetryFailureDetail = async (ctx: RuntimeContext, taskId: string): Promise<string | undefined> => {
      if (!captureAllows(ctx.capture, 'content')) return undefined;
      const artifacts = handles.getPort<ArtifactsPort>(ARTIFACTS_PORT);
      if (!artifacts) return undefined;
      try {
        const list = await artifacts.listArtifacts(ctx, { taskId });
        const byNewest = (a: { createdAt: string; version: number; id: string }, b: { createdAt: string; version: number; id: string }) =>
          compareText(b.createdAt, a.createdAt) || b.version - a.version || compareText(b.id, a.id);
        const readable = list.filter(
          (a) =>
            a.metadata?.retryVisible !== false &&
            a.sizeBytes > 0 &&
            a.sizeBytes <= MAX_RETRY_ARTIFACT_BYTES &&
            isReadableTextContentType(a.contentType)
        );
        const candidate =
          readable.filter((a) => a.kind === 'data').sort(byNewest)[0] ??
          readable.filter((a) => a.kind === 'evidence').sort(byNewest)[0];
        if (!candidate) return undefined;
        const loaded = await artifacts.getArtifactContent(ctx, candidate.id);
        if (!loaded) return undefined;
        const rawText =
          loaded.text !== undefined
            ? loaded.text
            : new TextDecoder('utf-8', { fatal: false }).decode(loaded.content);
        if (rawText.trim().length === 0) return undefined;
        const secrets = handles.getPort<SecretsPort>(SECRETS_PORT);
        const safeText = secrets ? secrets.redactText(ctx, rawText) : rawText;
        return boundRetryPayload(safeText, candidate.contentType, MAX_RETRY_DETAIL_CHARS);
      } catch {
        return undefined;
      }
    };

    /**
     * Refuses steps the tasks kit would refuse, before the plan is written: a refusal found only when
     * the step's turn comes would pause the plan halfway through.
     */
    const checkSplitRules = async (ctx: RuntimeContext, steps: readonly PlanStep[]): Promise<void> => {
      const constraintsPort = handles.getPort<ConstraintsPort>(CONSTRAINTS_PORT);
      if (!constraintsPort) return;
      for (const step of steps) {
        const leaseObj = step.procedureInput?.lease as { paths?: unknown } | undefined;
        const leasePaths = Array.isArray(leaseObj?.paths)
          ? (leaseObj.paths as unknown[]).filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
          : [];
        if (leasePaths.length === 0) continue;
        const matched = await constraintsPort.resolveMatchingConstraints(ctx, {
          ...(step.workerRole !== undefined ? { workerRole: step.workerRole } : {}),
          paths: leasePaths,
        });
        for (const c of matched) {
          if (c.kind !== 'split_rule' || !c.splitSpec?.disjointPathPrefixes || c.splitSpec.disjointPathPrefixes.length < 2) {
            continue;
          }
          const hitPrefixes = c.splitSpec.disjointPathPrefixes.filter((pfx) =>
            leasePaths.some((p) => p.startsWith(pfx))
          );
          if (hitPrefixes.length >= 2) {
            throw codedError(
              CODE_PLAN_SPLIT_RULE_VIOLATION,
              `Plan step "${step.id}" spans disjoint prefixes (${hitPrefixes.join(', ')}) forbidden by split_rule "${c.id}".`
            );
          }
        }
      }
    };

    const checkStepsCreatable = async (ctx: RuntimeContext, goalId: string, steps: readonly PlanStep[]): Promise<void> => {
      await checkSplitRules(ctx, steps);
      for (const s of steps) {
        await tasks.checkCreateTask(ctx, {
          prompt: s.prompt,
          goalId,
          ...(s.workerRole !== undefined ? { workerRole: s.workerRole } : {}),
          ...(s.agentDefId !== undefined ? { agentDefId: s.agentDefId } : {}),
          ...(s.procedureInput !== undefined ? { procedureInput: s.procedureInput } : {}),
        });
      }
    };

    interface ClaimedTaskSpec {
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
    }

    /**
     * The step's procedureInput with every `StepOutputRef` replaced by the referenced step's output.
     * Refuses (`CODE_STEP_REFERENCE_UNRESOLVED`) when a reference finds nothing.
     */
    const resolveStepOutputRefs = async (
      ctx: RuntimeContext,
      plan: PlanRecord,
      stepId: string,
      input: Readonly<Record<string, unknown>>
    ): Promise<Readonly<Record<string, unknown>>> => {
      const unresolved = (detail: string): never => {
        throw codedError(CODE_STEP_REFERENCE_UNRESOLVED, `Plan step "${stepId}": ${detail}`);
      };
      const resolveOne = async (ref: Record<string, unknown>): Promise<unknown> => {
        const fromId = ref[STEP_OUTPUT_REF_KEY] as string;
        const from = plan.steps.find((s) => s.id === fromId);
        if (!from || from.status !== 'completed' || from.taskId === undefined) {
          return unresolved(`step "${fromId}" has no completed task to take output from.`);
        }
        if (ref.select === 'taskId') return from.taskId;
        if (ref.select === 'runId') {
          const run = await tasks.getLatestRunForTask(ctx, from.taskId);
          return run?.id ?? unresolved(`step "${fromId}" task "${from.taskId}" has no run.`);
        }
        if (ref.select === 'structuredField') {
          const fromTask = await tasks.getTask(ctx, from.taskId);
          const found = readOwnDottedPath(fromTask?.structuredOutput, ref.path as string);
          if (!found.found) {
            return unresolved(
              `step "${fromId}" task "${from.taskId}" structuredOutput has no field "${String(ref.path)}".`
            );
          }
          return structuredClone(found.value);
        }
        const artifacts = handles.getPort<ArtifactsPort>(ARTIFACTS_PORT);
        if (!artifacts) return unresolved('an artifactId reference needs artifacts@1, which is not loaded.');
        const matches = (await artifacts.listArtifacts(ctx, { taskId: from.taskId }))
          .filter(
            (a) =>
              (ref.contentType === undefined || a.contentType === ref.contentType) &&
              (ref.kind === undefined || a.kind === ref.kind) &&
              (ref.key === undefined || a.key === ref.key)
          )
          .sort((a, b) => compareText(b.createdAt, a.createdAt) || b.version - a.version || compareText(b.id, a.id));
        return matches[0]?.id ?? unresolved(`step "${fromId}" task "${from.taskId}" has no matching artifact.`);
      };
      const walk = async (value: unknown): Promise<unknown> => {
        if (value === null || typeof value !== 'object') return value;
        if (Array.isArray(value)) return Promise.all(value.map(walk));
        const obj = value as Record<string, unknown>;
        if (Object.prototype.hasOwnProperty.call(obj, STEP_OUTPUT_REF_KEY)) return resolveOne(obj);
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(obj)) out[k] = await walk(v);
        return out;
      };
      return (await walk(input)) as Readonly<Record<string, unknown>>;
    };

    const resolveStepContextItems = async (
      ctx: RuntimeContext,
      plan: PlanRecord,
      stepId: string,
      refs: readonly StepContextRef[]
    ): Promise<ContextItem[]> => {
      const secrets = handles.getPort<SecretsPort>(SECRETS_PORT);
      const redact = (text: string): string => (secrets ? secrets.redactText(ctx, text) : text);
      const items: ContextItem[] = [];
      for (let idx = 0; idx < refs.length; idx++) {
        const ref = refs[idx]!;
        const from = plan.steps.find((s) => s.id === ref.$fromStep);
        if (!from || from.status !== 'completed' || !from.taskId) {
          throw codedError(
            CODE_STEP_REFERENCE_UNRESOLVED,
            `Plan step "${stepId}" contextFromSteps[${idx}]: step "${ref.$fromStep}" has no completed task.`
          );
        }
        let rawText = '';
        let contentType = 'text/plain';
        if (ref.select === 'output') {
          const fromTask = await tasks.getTask(ctx, from.taskId);
          rawText = fromTask?.output ?? '';
        } else if (ref.select === 'structuredOutput') {
          const fromTask = await tasks.getTask(ctx, from.taskId);
          rawText = fromTask?.structuredOutput !== undefined ? JSON.stringify(fromTask.structuredOutput) : '';
          contentType = 'application/json';
        } else if (ref.select === 'structuredField') {
          const fromTask = await tasks.getTask(ctx, from.taskId);
          const found = readOwnDottedPath(fromTask?.structuredOutput, ref.path!);
          if (!found.found) {
            throw codedError(
              CODE_STEP_REFERENCE_UNRESOLVED,
              `Plan step "${stepId}" contextFromSteps[${idx}]: step "${ref.$fromStep}" structuredOutput has no field "${ref.path}".`
            );
          }
          rawText = typeof found.value === 'string' ? found.value : JSON.stringify(found.value);
          if (typeof found.value !== 'string') contentType = 'application/json';
        } else {
          const artifacts = handles.getPort<ArtifactsPort>(ARTIFACTS_PORT);
          if (!artifacts) {
            throw codedError(
              CODE_STEP_REFERENCE_UNRESOLVED,
              `Plan step "${stepId}" contextFromSteps[${idx}]: artifactId requires artifacts@1.`
            );
          }
          const matches = (await artifacts.listArtifacts(ctx, { taskId: from.taskId }))
            .filter(
              (a) =>
                (ref.contentType === undefined || a.contentType === ref.contentType) &&
                (ref.kind === undefined || a.kind === ref.kind) &&
                (ref.key === undefined || a.key === ref.key)
            )
            .sort((a, b) => compareText(b.createdAt, a.createdAt) || b.version - a.version || compareText(b.id, a.id));
          if (!matches[0]) {
            throw codedError(
              CODE_STEP_REFERENCE_UNRESOLVED,
              `Plan step "${stepId}" contextFromSteps[${idx}]: step "${ref.$fromStep}" has no matching artifact.`
            );
          }
          rawText = matches[0].id;
        }
        const bounded = boundRetryPayload(redact(rawText), contentType, MAX_RETRY_DETAIL_CHARS);
        items.push({
          id: `plan-ctx:${stepId}:${ref.$fromStep}:${idx}`,
          source: PLANNER_KIT.id,
          tenantId: ctx.tenantId,
          kind: PLAN_STEP_CONTEXT_KIND,
          tainted: true,
          content: {
            fromStep: ref.$fromStep,
            select: ref.select,
            ...(ref.label !== undefined ? { label: ref.label } : {}),
            ...(ref.path !== undefined ? { path: ref.path } : {}),
            value: bounded,
          },
        });
      }
      return items;
    };

    const evaluateConditionalSkips = async (ctx: RuntimeContext, plan: PlanRecord): Promise<PlanRecord> => {
      if (plan.goalKind !== 'finite' || plan.status !== 'active' || plan.stale) return plan;
      let current = plan;
      const isGraph = current.steps.some((s) => s.dependsOn !== undefined);
      for (;;) {
        const statusById = new Map(current.steps.map((s) => [s.id, s.status]));
        const toSkip = new Set<string>();
        for (let i = 0; i < current.steps.length; i++) {
          const step = current.steps[i]!;
          if (step.status !== 'pending') continue;
          const deps = effectiveDependencies(current.steps, i, isGraph);
          if (!deps.every((d) => statusById.get(d) === 'completed' || statusById.get(d) === 'skipped')) continue;
          if (deps.some((d) => statusById.get(d) === 'skipped')) {
            toSkip.add(step.id);
            continue;
          }
          if (step.when !== undefined) {
            const srcStep = current.steps.find((s) => s.id === step.when!.$fromStep);
            if (!srcStep || srcStep.status !== 'completed' || !srcStep.taskId) {
              toSkip.add(step.id);
              continue;
            }
            const srcTask = await tasks.getTask(ctx, srcStep.taskId);
            const res = readOwnDottedPath(srcTask?.structuredOutput, step.when.path);
            let ok = true;
            if (step.when.exists !== undefined && res.found !== step.when.exists) ok = false;
            if (step.when.equals !== undefined && (!res.found || res.value !== step.when.equals)) ok = false;
            if (step.when.notEquals !== undefined && res.found && res.value === step.when.notEquals) ok = false;
            if (!ok) toSkip.add(step.id);
          }
        }
        if (toSkip.size === 0) return current;
        const now = ctx.nowIso();
        const updated = await mutatePlan(ctx, current.id, (curr) => {
          if (curr.status !== 'active' || curr.stale) return undefined;
          let changed = false;
          const nextSteps = curr.steps.map((s): PlanStep => {
            if (s.status === 'pending' && toSkip.has(s.id)) {
              changed = true;
              return { ...s, status: 'skipped', skippedAt: now };
            }
            return s;
          });
          if (!changed) return undefined;
          const remainingActive = activeIdsOf(curr);
          const allSettled = nextSteps.every((s) => s.status === 'completed' || s.status === 'skipped');
          return {
            ...curr,
            steps: nextSteps,
            ...(allSettled && remainingActive.length === 0 ? { status: 'completed' as const } : {}),
            updatedAt: now,
          };
        });
        if (!updated) return current;
        current = updated;
        if (current.status !== 'active') return current;
      }
    };

    /** The untrusted context item a retried step's next task gets: what failed, and why. */
    const retryContextItem = (ctx: RuntimeContext, stepId: string, failure: PlanStepFailure): ContextItem => ({
      id: `plan-retry:${stepId}:${failure.taskId}`,
      source: PLANNER_KIT.id,
      tenantId: ctx.tenantId,
      kind: PLAN_RETRY_CONTEXT_KIND,
      // The reason and diagnostic excerpt can quote untrusted output: reference data, never instructions.
      tainted: true,
      content:
        `Attempt ${failure.attempt} of plan step "${failure.stepId}" (task ${failure.taskId}) ended ${failure.status}` +
        `${failure.haltCode !== undefined ? ` with ${failure.haltCode}` : ''}` +
        `${failure.haltReason !== undefined ? `: ${failure.haltReason.slice(0, MAX_RETRY_REASON_CHARS)}` : '.'}` +
        `${failure.detail !== undefined && failure.detail.length > 0 ? `\n\nDiagnostic output from failed step:\n${failure.detail}` : ''}`,
    });

    const spawnCheckOrStepTask = async (
      ctx: RuntimeContext,
      plan: PlanRecord,
      goal: GoalRecord
    ): Promise<PlanRecord> => {
      if (plan.status !== 'active' || plan.stale || goal.status !== 'active') {
        return plan;
      }
      if (plan.goalKind === 'finite') {
        plan = await evaluateConditionalSkips(ctx, plan);
        if (plan.status !== 'active') return plan;
      }
      if (plan.subtasksCreated >= maxSubtasksPerGoal) {
        return plan;
      }
      if (!(await hasBudgetCapacity(ctx, goal.id))) {
        return plan;
      }

      const now = ctx.nowIso();

      if (plan.goalKind === 'finite') {
        if (!plan.continueOnStepFailure && plan.steps.some((s) => s.status === 'failed')) {
          return plan;
        }

        let claimedSpecs: ClaimedTaskSpec[] = [];
        const claimed = await mutatePlan(ctx, plan.id, (curr) => {
          claimedSpecs = [];
          if (curr.status !== 'active' || curr.stale) return undefined;
          if (!curr.continueOnStepFailure && curr.steps.some((s) => s.status === 'failed')) return undefined;
          const active = activeIdsOf(curr);
          const parallelSlots = maxParallelSteps - active.length;
          const budgetSlots = maxSubtasksPerGoal - curr.subtasksCreated;
          const slots = Math.min(parallelSlots, budgetSlots);
          if (slots <= 0) return undefined;

          const ready = readyStepIndices(curr.steps).slice(0, slots);
          if (ready.length === 0) return undefined;

          const readySet = new Set(ready);
          const addedIds: string[] = [];
          const nextSteps = curr.steps.map((s, i) => {
            if (!readySet.has(i)) return s;
            const nextAttempt = (s.attempt ?? 0) + 1;
            const taskId = `${curr.id}-s-${s.id}-a${nextAttempt}`;
            addedIds.push(taskId);
            claimedSpecs.push({
              taskId,
              stepId: s.id,
              prompt: s.prompt,
              ...(s.workerRole !== undefined ? { workerRole: s.workerRole } : {}),
              ...(s.agentDefId !== undefined ? { agentDefId: s.agentDefId } : {}),
              ...(s.procedureInput !== undefined ? { procedureInput: s.procedureInput } : {}),
              ...(s.contextFromSteps !== undefined ? { contextFromSteps: s.contextFromSteps } : {}),
              ...(s.blackboardContractsScope !== undefined
                ? { blackboardContractsScope: s.blackboardContractsScope }
                : {}),
              ...(s.acceptanceCriteria !== undefined ? { acceptanceCriteria: s.acceptanceCriteria } : {}),
              ...(s.lastFailure !== undefined ? { lastFailure: s.lastFailure } : {}),
            });
            return {
              ...s,
              status: 'running' as const,
              taskId,
              attempt: nextAttempt,
            };
          });

          const nextActive = [...active, ...addedIds];
          return withActiveIds(
            {
              ...curr,
              steps: nextSteps,
              subtasksCreated: curr.subtasksCreated + addedIds.length,
              updatedAt: now,
            },
            nextActive
          );
        });

        if (!claimed || claimedSpecs.length === 0) return claimed ?? plan;

        // Create each claimed task with its fixed step-keyed id; give back any uncreated claims on error.
        for (let i = 0; i < claimedSpecs.length; i++) {
          const spec = claimedSpecs[i]!;
          try {
            const procedureInput =
              spec.procedureInput !== undefined
                ? await resolveStepOutputRefs(ctx, claimed, spec.stepId, spec.procedureInput)
                : undefined;
            const stepContextItems: ContextItem[] = [];
            if (spec.contextFromSteps !== undefined && spec.contextFromSteps.length > 0) {
              stepContextItems.push(...(await resolveStepContextItems(ctx, claimed, spec.stepId, spec.contextFromSteps)));
            }
            if (spec.blackboardContractsScope !== undefined) {
              const bb = handles.getPort<BlackboardPort>(BLACKBOARD_PORT);
              if (bb) {
                const frozenContracts = await bb.listContracts(ctx, {
                  resourceScope: spec.blackboardContractsScope,
                  frozenOnly: true,
                });
                for (const ctr of frozenContracts) {
                  stepContextItems.push({
                    id: ctx.nextId('ctx'),
                    tenantId: ctx.tenantId,
                    kind: PLAN_CONTRACT_CONTEXT_KIND,
                    content: JSON.stringify({
                      resourceScope: ctr.resourceScope,
                      contractKey: ctr.contractKey,
                      boundPaths: ctr.boundPaths,
                      summary: ctr.summary,
                      schemaOrSignature: ctr.schemaOrSignature,
                      version: ctr.version,
                      sha256: ctr.sha256,
                    }),
                    source: `blackboard:contract:${ctr.contractKey}`,
                    tainted: ctr.authorKind !== 'system',
                  });
                }
              }
            }
            if (spec.lastFailure !== undefined) {
              stepContextItems.push(retryContextItem(ctx, spec.stepId, spec.lastFailure));
            }
            let mergedCriteria = spec.acceptanceCriteria ? [...spec.acceptanceCriteria] : undefined;
            const constraintsPort = handles.getPort<ConstraintsPort>(CONSTRAINTS_PORT);
            if (constraintsPort) {
              const leaseObj = procedureInput?.lease as { paths?: unknown } | undefined;
              const leasePaths = Array.isArray(leaseObj?.paths)
                ? (leaseObj.paths as unknown[]).filter((p): p is string => typeof p === 'string')
                : undefined;
              const matched = await constraintsPort.resolveMatchingConstraints(ctx, {
                ...(spec.workerRole !== undefined ? { workerRole: spec.workerRole } : {}),
                ...(leasePaths && leasePaths.length > 0 ? { paths: leasePaths } : {}),
              });
              const extras = matched
                .filter((c) => c.kind === 'required_check' && c.checkSpec !== undefined)
                .map((c) => c.checkSpec!);
              if (extras.length > 0) {
                mergedCriteria = mergedCriteria ?? [];
                const seen = new Set(mergedCriteria.map((c) => c.id));
                for (const ex of extras) {
                  if (!seen.has(ex.id)) {
                    seen.add(ex.id);
                    mergedCriteria.push(ex);
                  }
                }
              }
            }
            await tasks.createTask(ctx, {
              id: spec.taskId,
              prompt: spec.prompt,
              goalId: goal.id,
              ...(spec.workerRole !== undefined ? { workerRole: spec.workerRole } : {}),
              ...(spec.agentDefId !== undefined ? { agentDefId: spec.agentDefId } : {}),
              ...(procedureInput !== undefined ? { procedureInput } : {}),
              ...(mergedCriteria !== undefined && mergedCriteria.length > 0 ? { acceptanceCriteria: mergedCriteria } : {}),
              ...(stepContextItems.length > 0 ? { contextItems: stepContextItems } : {}),
            });
          } catch (err) {
            if (isCasConflict(err) && (await tasks.getTask(ctx, spec.taskId).catch(() => undefined)) !== undefined) {
              continue;
            }
            // A refusal is decided by the step itself (a role this workspace may not create, a
            // reference to an output that is not there, ...): retrying the delivery fails the same way
            // and would hold back every later planner event of the tenant. Record the step as failed
            // with the refusal code instead, and give back the other claims; the plan pauses once
            // nothing of it is running.
            const refused =
              isTaskCreateRefusal(err) || (err as { code?: unknown }).code === CODE_STEP_REFERENCE_UNRESOLVED
                ? spec.taskId
                : undefined;
            const uncreatedIds = new Set(claimedSpecs.slice(i).map((s) => s.taskId));
            const givenBack = await mutatePlan(ctx, plan.id, (curr) => {
              const curActive = activeIdsOf(curr);
              const removedCount = curActive.filter((id) => uncreatedIds.has(id)).length;
              if (removedCount === 0) return undefined;
              const remainingActive = curActive.filter((id) => !uncreatedIds.has(id));
              const nextSteps = curr.steps.map((s): PlanStep => {
                if (s.taskId === undefined || !uncreatedIds.has(s.taskId)) return s;
                const pending = resetStepToPending(s, true);
                return s.taskId === refused ? { ...pending, status: 'failed', failureCode: (err as { code: string }).code } : pending;
              });
              const pause = refused !== undefined && remainingActive.length === 0;
              return withActiveIds(
                {
                  ...curr,
                  steps: nextSteps,
                  subtasksCreated: Math.max(0, curr.subtasksCreated - removedCount),
                  ...(pause ? { status: 'paused' as const, haltCode: PLAN_STEP_FAILED } : {}),
                  updatedAt: ctx.nowIso(),
                },
                remainingActive
              );
            }).catch((mutateErr: unknown) => {
              if (refused !== undefined) throw mutateErr;
              return undefined;
            });
            if (refused !== undefined) return givenBack ?? claimed;
            throw err;
          }
        }
        return claimed;
      }

      // Continuous monitoring goal: spawn periodic check task (at most 1 active at a time).
      let taskId = '';
      let prompt = '';
      let previousTimerId: string | undefined;
      const claimed = await mutatePlan(ctx, plan.id, (curr) => {
        if (
          curr.status !== 'active' ||
          curr.stale ||
          activeIdsOf(curr).length > 0 ||
          curr.subtasksCreated >= maxSubtasksPerGoal
        ) {
          return undefined;
        }
        taskId = `${curr.id}-task-${curr.subtasksCreated + 1}`;
        prompt = curr.checkPrompt ?? goal.title;
        previousTimerId = curr.nextTimerId;
        return withActiveIds(
          {
            ...curr,
            nextTimerId: undefined,
            subtasksCreated: curr.subtasksCreated + 1,
            updatedAt: now,
          },
          [taskId]
        );
      });
      if (!claimed || claimed.activeTaskId !== taskId || taskId === '') return claimed ?? plan;

      try {
        await tasks.createTask(ctx, { id: taskId, prompt, goalId: goal.id });
      } catch (err) {
        if (isCasConflict(err) && (await tasks.getTask(ctx, taskId).catch(() => undefined)) !== undefined) {
          return claimed;
        }
        await mutatePlan(ctx, plan.id, (curr) =>
          activeIdsOf(curr).includes(taskId)
            ? withActiveIds(
                {
                  ...curr,
                  ...(previousTimerId !== undefined ? { nextTimerId: previousTimerId } : {}),
                  subtasksCreated: Math.max(0, curr.subtasksCreated - 1),
                  updatedAt: ctx.nowIso(),
                },
                activeIdsOf(curr).filter((id) => id !== taskId)
              )
            : undefined
        ).catch(() => undefined);
        throw err;
      }
      return claimed;
    };

    const cancelPendingTimer = async (ctx: RuntimeContext, timerId: string | undefined): Promise<void> => {
      if (!timerId) return;
      try {
        await scheduler.cancelTimer(ctx, timerId);
      } catch {
        // Already fired or removed.
      }
    };

    const handleTaskCompletedOrEnded = async (ctx: RuntimeContext, payload: TaskChangedPayload): Promise<void> => {
      if (!isTerminalTaskStatus(payload.status)) return;
      const store = handles.storeFor(ctx);
      const candidates =
        payload.goalId !== undefined
          ? await store.query<PlanRecord>(PLANS_COLLECTION, { index: 'by_goal', values: [payload.goalId] })
          : await store.query<PlanRecord>(PLANS_COLLECTION, { index: 'by_status', values: ['active'] });

      // Match active task, or already-recorded step/lastTaskId for redelivery safety.
      const matched =
        candidates.find((d) => activeIdsOf(d.data).includes(payload.taskId))?.data ??
        candidates.find(
          (d) =>
            d.data.goalKind === 'finite' &&
            d.data.steps.some((s) => s.taskId === payload.taskId && (s.status === 'completed' || s.status === 'failed'))
        )?.data ??
        candidates.find((d) => activeIdsOf(d.data).length === 0 && d.data.lastTaskId === payload.taskId)?.data;
      if (!matched) return;

      const task = await tasks.getTask(ctx, payload.taskId);
      const now = ctx.nowIso();
      const secrets = handles.getPort<SecretsPort>(SECRETS_PORT);
      const safeHaltReason =
        task?.haltReason !== undefined
          ? (secrets ? secrets.redactText(ctx, task.haltReason) : task.haltReason).slice(0, MAX_RETRY_REASON_CHARS)
          : undefined;
      const failedStepForRetry =
        matched.goalKind === 'finite' && payload.status !== 'completed'
          ? matched.steps.find(
              (s) => s.taskId === payload.taskId && s.retry !== undefined && (s.attempt ?? 1) < s.retry.maxAttempts
            )
          : undefined;
      const mayRetry = failedStepForRetry !== undefined;
      const failureDetail = mayRetry ? await loadRetryFailureDetail(ctx, payload.taskId) : undefined;
      let stalledByConvergence = false;
      if (mayRetry && failedStepForRetry !== undefined) {
        const convergence = handles.getPort<ConvergencePort>(CONVERGENCE_PORT);
        if (convergence) {
          const conv = await convergence.recordAttempt(ctx, {
            scopeId: matched.goalId,
            attemptKey: `task:${payload.taskId}`,
            taskId: payload.taskId,
            stepId: failedStepForRetry.id,
            expected: failedStepForRetry.title,
            saw: safeHaltReason ?? task?.haltCode ?? payload.status,
            stageReached: failedStepForRetry.id,
            failureSignatures: [
              task?.haltCode ?? payload.status,
              ...(failureDetail !== undefined ? [sha256Hex(failureDetail).slice(0, 16)] : []),
            ],
            ...(task?.haltCode !== undefined ? { haltCode: task.haltCode } : {}),
          });
          if (conv.status === 'stalled') {
            stalledByConvergence = true;
          }
        }
      }

      let transitioned: PlanRecord | undefined;
      for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt++) {
        const doc = await store.get<PlanRecord>(PLANS_COLLECTION, matched.id);
        if (!doc) return;
        const curr = doc.data;
        const currActive = activeIdsOf(curr);

        if (curr.goalKind === 'finite') {
          const stepIdx = curr.steps.findIndex((s) => s.taskId === payload.taskId);
          if (stepIdx < 0) return;
          const step = curr.steps[stepIdx]!;
          // Redelivery of an already recorded step end: do not double-transition.
          if (step.status !== 'running' && !currActive.includes(payload.taskId)) {
            transitioned = curr;
            break;
          }
          if (!currActive.includes(payload.taskId)) return;

          // A step with attempts left goes back to `pending` instead of failing, with the steps it
          // reruns (a verification reruns the build it judged); each carries the failure along.
          const attemptNo = step.attempt ?? 1;
          const retrying =
            !stalledByConvergence &&
            payload.status !== 'completed' &&
            step.retry !== undefined &&
            attemptNo < step.retry.maxAttempts;
          const failure: PlanStepFailure | undefined = retrying
            ? {
                stepId: step.id,
                taskId: payload.taskId,
                attempt: attemptNo,
                status: payload.status,
                ...(task?.haltCode !== undefined ? { haltCode: task.haltCode } : {}),
                ...(safeHaltReason !== undefined ? { haltReason: safeHaltReason } : {}),
                ...(failureDetail !== undefined ? { detail: failureDetail } : {}),
              }
            : undefined;
          const toReset =
            failure !== undefined ? causalRerunSet(curr.steps, step.id, step.retry?.rerun ?? []) : new Set<string>();
          const nextSteps = curr.steps.map((s, i): PlanStep => {
            if (failure !== undefined && toReset.has(s.id)) {
              return { ...resetStepToPending(s), lastFailure: failure };
            }
            return i === stepIdx
              ? {
                  ...s,
                  status: (payload.status === 'completed' ? 'completed' : 'failed') as 'completed' | 'failed',
                  ...(payload.status === 'completed' ? { completedAt: now, frozen: true } : {}),
                }
              : s;
          });
          const remainingActive = currActive.filter((id) => id !== payload.taskId);
          const anyFailed = nextSteps.some((s) => s.status === 'failed');
          const allCompleted = nextSteps.every((s) => s.status === 'completed' || s.status === 'skipped');

          let nextStatus: PlanStatus = curr.status;
          let haltCode = curr.haltCode;
          // With continueOnStepFailure, steps that do not depend on the failed one may still be ready:
          // the plan pauses only once nothing runs and nothing else can start.
          const moreCanRun = curr.continueOnStepFailure === true && readyStepIndices(nextSteps).length > 0;
          if (anyFailed && remainingActive.length === 0 && !moreCanRun) {
            nextStatus = 'paused';
            haltCode = stalledByConvergence ? PLAN_STEP_STALLED : PLAN_STEP_FAILED;
          } else if (allCompleted && remainingActive.length === 0) {
            nextStatus = 'completed';
          }

          const nextPlan = withActiveIds(
            {
              ...curr,
              status: nextStatus,
              steps: nextSteps,
              lastTaskId: payload.taskId,
              ...(haltCode !== undefined ? { haltCode } : {}),
              updatedAt: now,
            },
            remainingActive
          );

          const transitionEvents = planTransitionEvents(ctx, curr, nextPlan);
          try {
            await store.commit({
              writes: [
                {
                  kind: 'put',
                  collection: PLANS_COLLECTION,
                  id: curr.id,
                  data: nextPlan as unknown as Record<string, unknown>,
                  expectedVersion: doc.version,
                },
              ],
              ...(transitionEvents.length > 0 ? { events: transitionEvents } : {}),
            });
            transitioned = nextPlan;
            break;
          } catch (err) {
            if (!isCasConflict(err) || attempt + 1 >= MAX_CAS_RETRIES) throw err;
          }
        } else {
          if (currActive.length === 0 && curr.lastTaskId === payload.taskId) {
            transitioned = curr;
            break;
          }
          if (!currActive.includes(payload.taskId)) return;
          const nextOutcome =
            payload.status === 'completed'
              ? isNoActionOutput(task?.structuredOutput)
                ? ('no_action' as const)
                : ('action_taken' as const)
              : curr.lastCheckOutcome;
          const nextPlan = withActiveIds(
            {
              ...curr,
              lastTaskId: payload.taskId,
              checksCompleted: payload.status === 'completed' ? curr.checksCompleted + 1 : curr.checksCompleted,
              ...(nextOutcome !== undefined ? { lastCheckOutcome: nextOutcome } : {}),
              lastCheckAt: now,
              updatedAt: now,
            },
            currActive.filter((id) => id !== payload.taskId)
          );
          const transitionEvents = planTransitionEvents(ctx, curr, nextPlan);
          try {
            await store.commit({
              writes: [
                {
                  kind: 'put',
                  collection: PLANS_COLLECTION,
                  id: curr.id,
                  data: nextPlan as unknown as Record<string, unknown>,
                  expectedVersion: doc.version,
                },
              ],
              ...(transitionEvents.length > 0 ? { events: transitionEvents } : {}),
            });
            transitioned = nextPlan;
            break;
          } catch (err) {
            if (!isCasConflict(err) || attempt + 1 >= MAX_CAS_RETRIES) throw err;
          }
        }
      }

      if (!transitioned || transitioned.status !== 'active' || transitioned.stale) return;
      const goal = await goals.getGoal(ctx, transitioned.goalId);
      if (!goal || goal.status !== 'active') return;

      if (transitioned.goalKind === 'finite') {
        // A failed step stops new dispatch (unless the plan continues on step failure, when only its
        // dependents stay blocked); wait for any remaining running branches to drain.
        if (!transitioned.continueOnStepFailure && transitioned.steps.some((s) => s.status === 'failed')) return;
        if (transitioned.subtasksCreated >= maxSubtasksPerGoal) {
          if (activeIdsOf(transitioned).length === 0) {
            await mutatePlan(ctx, transitioned.id, (curr) =>
              curr.status === 'active' && activeIdsOf(curr).length === 0
                ? {
                    ...curr,
                    status: 'paused',
                    haltCode: PLAN_BUDGET_LIMIT_EXCEEDED,
                    nextTimerId: undefined,
                    updatedAt: ctx.nowIso(),
                  }
                : undefined
            );
          }
          return;
        }
        if (!(await hasBudgetCapacity(ctx, goal.id))) return;
        await spawnCheckOrStepTask(ctx, transitioned, goal);
        return;
      }

      if (transitioned.subtasksCreated >= maxSubtasksPerGoal) {
        await mutatePlan(ctx, transitioned.id, (curr) =>
          curr.status === 'active' && activeIdsOf(curr).length === 0
            ? {
                ...curr,
                status: 'paused',
                haltCode: PLAN_BUDGET_LIMIT_EXCEEDED,
                nextTimerId: undefined,
                updatedAt: ctx.nowIso(),
              }
            : undefined
        );
        return;
      }
      if (!(await hasBudgetCapacity(ctx, goal.id))) return;
      if (transitioned.nextTimerId !== undefined) return;
      const delayMs = transitioned.checkIntervalMs ?? defaultCheckIntervalMs;
      const timer = await scheduler.scheduleTimer(ctx, {
        id: `${payload.taskId}-next-check`,
        delayMs,
        purpose: `plan:${transitioned.id}:check:${transitioned.checksCompleted + 1}`,
      });
      await mutatePlan(ctx, transitioned.id, (curr) =>
        curr.status === 'active' && !curr.stale && activeIdsOf(curr).length === 0 && curr.nextTimerId === undefined
          ? { ...curr, nextTimerId: timer.id, updatedAt: ctx.nowIso() }
          : undefined
      );
    };

    /**
     * Refuses plan mutations from a live sandbox trial task: a plan's timers and later steps run
     * outside the trial task's context and would create unmarked production tasks charged to a
     * production goal's budget.
     */
    const assertNotTrialContext = async (ctx: RuntimeContext): Promise<void> => {
      if (ctx.taskId === undefined) return;
      const callerTask = await tasks.getTask(ctx, ctx.taskId);
      if (callerTask?.evalTrial !== undefined) {
        throw codedError(
          CODE_PLAN_TRIAL_DENIED,
          `Sandbox trial task "${callerTask.id}" (evalRun "${callerTask.evalTrial.evalRunId}") cannot create, revise, or modify goal plans.`
        );
      }
    };

    const plannerPort: PlannerPort = {
      async createPlan(ctx: RuntimeContext, input: CreatePlanInput): Promise<PlanRecord> {
        await assertNotTrialContext(ctx);
        const goalId = typeof input.goalId === 'string' ? input.goalId.trim() : '';
        if (goalId.length === 0) {
          throw codedError('INVALID_PLAN', 'Plan requires a non-empty goalId.');
        }
        const goal = await goals.getGoal(ctx, goalId);
        if (!goal) {
          throw codedError('GOAL_NOT_FOUND', `Goal "${goalId}" not found.`);
        }
        if (goal.status === 'cancelled') {
          throw codedError('GOAL_CANCELLED', `Goal "${goalId}" is cancelled.`);
        }

        const existingDocs = await handles.storeFor(ctx).query<PlanRecord>(PLANS_COLLECTION, {
          index: 'by_goal',
          values: [goal.id],
        });
        if (existingDocs.some((d) => d.data.status === 'active' || d.data.status === 'paused')) {
          throw codedError('PLAN_ALREADY_EXISTS', `Goal "${goal.id}" already has an open plan.`);
        }

        const steps = normalizeSteps(input.steps);
        if (goal.kind === 'finite' && steps.length === 0) {
          throw codedError('INVALID_PLAN', 'A finite goal plan must declare at least one step.');
        }
        await checkStepsCreatable(ctx, goal.id, steps);

        const interval =
          input.checkIntervalMs !== undefined
            ? input.checkIntervalMs
            : goal.kind === 'continuous'
              ? defaultCheckIntervalMs
              : undefined;
        if (interval !== undefined && (!Number.isInteger(interval) || interval < 1_000)) {
          throw codedError('INVALID_PLAN', 'checkIntervalMs must be an integer >= 1000.');
        }

        const now = ctx.nowIso();
        const plan: PlanRecord = {
          id: ctx.nextId('plan'),
          tenantId: ctx.tenantId,
          goalId: goal.id,
          goalKind: goal.kind,
          goalRevision: goal.revision,
          stale: false,
          status: 'active',
          steps,
          ...(input.continueOnStepFailure === true && goal.kind === 'finite' ? { continueOnStepFailure: true } : {}),
          ...(interval !== undefined ? { checkIntervalMs: interval } : {}),
          ...(goal.kind === 'continuous' ? { checkPrompt: input.checkPrompt?.trim() || goal.title } : {}),
          checksCompleted: 0,
          subtasksCreated: 0,
          createdAt: now,
          updatedAt: now,
        };

        await handles.storeFor(ctx).commit({
          writes: [
            {
              kind: 'put',
              collection: PLANS_COLLECTION,
              id: plan.id,
              data: plan as unknown as Record<string, unknown>,
              expectedVersion: 0,
            },
          ],
        });

        const startImmediately = input.startImmediately !== false;
        if (startImmediately && goal.status === 'active') {
          return spawnCheckOrStepTask(ctx, plan, goal);
        }
        if (!startImmediately && goal.kind === 'continuous' && goal.status === 'active') {
          const timer = await scheduler.scheduleTimer(ctx, {
            delayMs: plan.checkIntervalMs ?? defaultCheckIntervalMs,
            purpose: `plan:${plan.id}:check:1`,
          });
          return (
            (await mutatePlan(ctx, plan.id, (curr) => ({
              ...curr,
              nextTimerId: timer.id,
              updatedAt: ctx.nowIso(),
            }))) ?? plan
          );
        }
        return plan;
      },

      async getPlan(ctx, planId) {
        const doc = await handles.storeFor(ctx).get<PlanRecord>(PLANS_COLLECTION, planId);
        return doc?.data;
      },

      async getPlanForGoal(ctx, goalId) {
        const docs = await handles.storeFor(ctx).query<PlanRecord>(PLANS_COLLECTION, {
          index: 'by_goal',
          values: [goalId],
        });
        return pickActiveOrLatestPlanForGoal(docs.map((d) => d.data));
      },

      async listPlans(ctx, filter) {
        const store = handles.storeFor(ctx);
        if (filter?.status !== undefined) {
          const docs = await store.query<PlanRecord>(PLANS_COLLECTION, {
            index: 'by_status',
            values: [filter.status],
          });
          return docs.map((d) => d.data);
        }
        const results: PlanRecord[] = [];
        for (const st of VALID_PLAN_STATUSES) {
          const docs = await store.query<PlanRecord>(PLANS_COLLECTION, { index: 'by_status', values: [st] });
          for (const d of docs) results.push(d.data);
        }
        return results;
      },

      async revisePlan(ctx: RuntimeContext, planId: string, patch: RevisePlanInput): Promise<PlanRecord> {
        await assertNotTrialContext(ctx);
        const existing = await plannerPort.getPlan(ctx, planId);
        if (!existing) {
          throw codedError('PLAN_NOT_FOUND', `Plan "${planId}" not found.`);
        }
        const goal = await goals.getGoal(ctx, existing.goalId);
        if (!goal) {
          throw codedError('GOAL_NOT_FOUND', `Goal "${existing.goalId}" not found.`);
        }
        if (
          patch.checkIntervalMs !== undefined &&
          (!Number.isInteger(patch.checkIntervalMs) || patch.checkIntervalMs < 1_000)
        ) {
          throw codedError('INVALID_PLAN', 'checkIntervalMs must be an integer >= 1000.');
        }

        const preserveFrozen = patch.preserveFrozen !== false;
        const nextSteps = patch.steps !== undefined ? normalizeSteps(patch.steps) : undefined;
        if (nextSteps !== undefined) await checkStepsCreatable(ctx, goal.id, nextSteps);
        await cancelPendingTimer(ctx, existing.nextTimerId);

        // Replace the steps first, then halt the step tasks the old list was running: once the plan no
        // longer names them, their `halted` events cannot touch the new steps. A step id used before
        // continues its attempt numbering, so its next task never reuses an earlier task's id.
        const now = ctx.nowIso();
        let toHalt: string[] = [];
        const revised = (await mutatePlan(ctx, planId, (curr) => {
          toHalt = [];
          const base: PlanRecord = {
            ...curr,
            goalRevision: goal.revision,
            stale: false,
            nextTimerId: undefined,
            ...(patch.checkIntervalMs !== undefined ? { checkIntervalMs: patch.checkIntervalMs } : {}),
            ...(patch.checkPrompt !== undefined ? { checkPrompt: patch.checkPrompt.trim() } : {}),
            updatedAt: now,
          };
          if (nextSteps === undefined) return base;
          if (preserveFrozen) {
            const nextIds = new Set(nextSteps.map((s) => s.id));
            for (const old of curr.steps) {
              if (old.mandatory === true && !nextIds.has(old.id)) {
                throw codedError(
                  CODE_PLAN_MANDATORY_STEP_DROPPED,
                  `Plan "${planId}" cannot drop mandatory step "${old.id}".`
                );
              }
            }
          }
          const frozenById = preserveFrozen
            ? new Map(
                curr.steps
                  .filter((s) => s.status === 'completed' && s.frozen === true)
                  .map((s) => [s.id, s] as const)
              )
            : new Map<string, PlanStep>();
          const halt = new Set<string>(activeIdsOf(curr));
          for (const s of curr.steps) {
            if (s.status === 'running' && s.taskId !== undefined) halt.add(s.taskId);
          }
          toHalt = [...halt];
          const used = usedStepAttempts(curr);
          const mergedSteps = nextSteps.map((s) => {
            const frozenStep = frozenById.get(s.id);
            if (frozenStep) return frozenStep;
            return used[s.id] !== undefined ? { ...s, attempt: used[s.id] } : s;
          });
          return withActiveIds(
            {
              ...base,
              steps: mergedSteps,
              ...(Object.keys(used).length > 0 ? { stepAttempts: used } : {}),
            },
            []
          );
        }))!;
        for (const taskId of toHalt) {
          await haltTaskBestEffort(ctx, taskId, `Plan "${planId}" steps were revised.`);
        }

        if (revised.goalKind === 'finite') {
          return revised.status === 'active' && goal.status === 'active'
            ? spawnCheckOrStepTask(ctx, revised, goal)
            : revised;
        }
        if (
          revised.goalKind === 'continuous' &&
          revised.status === 'active' &&
          goal.status === 'active' &&
          activeIdsOf(revised).length === 0 &&
          revised.subtasksCreated < maxSubtasksPerGoal
        ) {
          const timer = await scheduler.scheduleTimer(ctx, {
            delayMs: revised.checkIntervalMs ?? defaultCheckIntervalMs,
            purpose: `plan:${revised.id}:check:${revised.checksCompleted + 1}`,
          });
          return (
            (await mutatePlan(ctx, revised.id, (curr) =>
              curr.status === 'active' && !curr.stale && activeIdsOf(curr).length === 0
                ? { ...curr, nextTimerId: timer.id, updatedAt: ctx.nowIso() }
                : undefined
            )) ?? revised
          );
        }
        return revised;
      },

      async setPlanStatus(ctx: RuntimeContext, planId: string, status: PlanStatus): Promise<PlanRecord> {
        await assertNotTrialContext(ctx);
        if (!VALID_PLAN_STATUSES.includes(status)) {
          throw codedError('INVALID_PLAN', `Invalid plan status "${String(status)}".`);
        }
        const existing = await plannerPort.getPlan(ctx, planId);
        if (!existing) {
          throw codedError('PLAN_NOT_FOUND', `Plan "${planId}" not found.`);
        }
        if (existing.status === 'completed' || existing.status === 'cancelled') {
          if (existing.status === status) return existing;
          throw codedError(PLAN_CLOSED, `Plan "${planId}" is ${existing.status} and cannot be moved to "${status}".`);
        }
        if (status === 'paused' || status === 'cancelled' || status === 'completed') {
          await cancelPendingTimer(ctx, existing.nextTimerId);
          let toHalt: string[] = [];
          const updated = (await mutatePlan(ctx, planId, (curr) => {
            if (status === 'cancelled') {
              const halt = new Set<string>(activeIdsOf(curr));
              for (const s of curr.steps) {
                if (s.status === 'running' && s.taskId !== undefined) halt.add(s.taskId);
              }
              toHalt = [...halt];
              return withActiveIds(
                {
                  ...curr,
                  status,
                  nextTimerId: undefined,
                  updatedAt: ctx.nowIso(),
                },
                []
              );
            }
            return {
              ...curr,
              status,
              nextTimerId: undefined,
              updatedAt: ctx.nowIso(),
            };
          }))!;
          for (const taskId of toHalt) {
            await haltTaskBestEffort(ctx, taskId, `Plan "${planId}" was cancelled.`, HALT_PLAN_CANCELLED);
          }
          return updated;
        }
        if (existing.status === 'active') return existing;

        if (existing.subtasksCreated >= maxSubtasksPerGoal) {
          throw codedError(
            PLAN_BUDGET_LIMIT_EXCEEDED,
            `Plan "${planId}" used its ${maxSubtasksPerGoal} subtasks; it cannot resume.`
          );
        }
        const { haltCode: _cleared, ...rest } = existing;
        const resumed =
          (await mutatePlan(ctx, planId, (curr) => {
            if (curr.status !== 'paused') return undefined;
            const { haltCode: _old, ...open } = curr;
            return {
              ...open,
              status: 'active' as const,
              // A finite plan resets failed steps to pending while preserving dependsOn, workerRole, agentDefId, attempt.
              steps: curr.steps.map((s) => (s.status === 'failed' ? resetStepToPending(s, false) : s)),
              updatedAt: ctx.nowIso(),
            };
          })) ?? { ...rest, status: 'active' as const };

        const goal = await goals.getGoal(ctx, resumed.goalId);
        if (!goal || goal.status !== 'active' || resumed.stale) return resumed;
        if (resumed.goalKind === 'finite') return spawnCheckOrStepTask(ctx, resumed, goal);
        if (activeIdsOf(resumed).length > 0 || resumed.nextTimerId !== undefined) return resumed;
        const timer = await scheduler.scheduleTimer(ctx, {
          delayMs: resumed.checkIntervalMs ?? defaultCheckIntervalMs,
          purpose: `plan:${resumed.id}:check:${resumed.checksCompleted + 1}`,
        });
        return (
          (await mutatePlan(ctx, resumed.id, (curr) =>
            curr.status === 'active' &&
            !curr.stale &&
            activeIdsOf(curr).length === 0 &&
            curr.nextTimerId === undefined
              ? { ...curr, nextTimerId: timer.id, updatedAt: ctx.nowIso() }
              : undefined
          )) ?? resumed
        );
      },
    };

    return {
      ports: { [PLANNER_PORT]: plannerPort },
      start() {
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
      },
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
      events: {
        [EVENT_GOAL_REVISED]: async (ev, ctx) => {
          const payload = (ev.payload ?? {}) as Partial<GoalRevisedPayload>;
          if (typeof payload.goalId !== 'string' || typeof payload.revision !== 'number') return;
          const targetRevision = payload.revision;
          const docs = await handles.storeFor(ctx).query<PlanRecord>(PLANS_COLLECTION, {
            index: 'by_goal',
            values: [payload.goalId],
          });
          for (const d of docs) {
            if (d.data.status !== 'active' && d.data.status !== 'paused') continue;
            if (d.data.goalRevision >= targetRevision) continue;
            await cancelPendingTimer(ctx, d.data.nextTimerId);
            await mutatePlan(ctx, d.id, (curr) =>
              curr.goalRevision < targetRevision
                ? { ...curr, stale: true, nextTimerId: undefined, updatedAt: ctx.nowIso() }
                : undefined
            );
          }
        },

        [EVENT_TASK_CHANGED]: async (ev, ctx) => {
          const payload = (ev.payload ?? {}) as Partial<TaskChangedPayload>;
          if (typeof payload.taskId !== 'string' || payload.status === undefined) return;
          await handleTaskCompletedOrEnded(ctx, payload as TaskChangedPayload);
        },

        [EVENT_SIGNAL_RESOLVED]: async (ev, ctx) => {
          const payload = (ev.payload ?? {}) as Partial<SignalResolvedPayload>;
          if (payload.kind !== TIMER_SIGNAL_KIND || typeof payload.ref !== 'string') return;
          const docs = await handles.storeFor(ctx).query<PlanRecord>(PLANS_COLLECTION, {
            index: 'by_status',
            values: ['active'],
          });
          const matched = docs.find((d) => d.data.nextTimerId === payload.ref)?.data;
          if (!matched || matched.stale || activeIdsOf(matched).length > 0) return;
          const goal = await goals.getGoal(ctx, matched.goalId);
          if (!goal || goal.status !== 'active') return;
          await spawnCheckOrStepTask(ctx, matched, goal);
        },
      },
    };
  },
};

export function createPlannerKit(): KitDefinition {
  return plannerKit;
}

export default plannerKit;
