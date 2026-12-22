import {
  AGENT_DEF_NAME_RE,
  CODE_INVALID_TASK_INPUT,
  CODE_INVALID_WORKER_ROLE,
  CODE_WORKER_ROLE_NOT_CREATABLE,
  describeInvalidTaskCriteria,
  MAX_AGENT_DEF_ID_LENGTH,
  TASK_PROMPT_CONTEXT_KIND,
  TASK_PROMPT_ITEM_ID_PREFIX,
  TASK_URGENCIES,
  WORKER_ROLE_RE,
  type CreateTaskInput,
  type EvalTrialRef,
  type TaskUrgency,
} from '@neusym/contract-tasks';
import { findUnsupportedJsonSchema } from '@neusym/sdk';
import { validateProcedureInput } from './helpers.js';
import type { TasksRuntime } from './types.js';

/**
 * Every input check `createTask` runs before writing (shared with `checkCreateTask`). Each refusal
 * carries a code from `TASK_CREATE_REFUSAL_CODES`.
 */
export const checkedCreateInput = (
  runtime: TasksRuntime,
  input: CreateTaskInput
): {
  readonly workerRole?: string;
  readonly priority?: number;
  readonly urgency?: TaskUrgency;
  readonly procedureInput?: Readonly<Record<string, unknown>>;
  readonly evalTrial?: EvalTrialRef;
} => {
  const { allowedCreateRoles } = runtime;
  if (input.priority !== undefined) {
    if (typeof input.priority !== 'number' || !Number.isInteger(input.priority) || input.priority < 0 || input.priority > 100) {
      throw Object.assign(
        new Error(`Task priority must be an integer in [0, 100], got ${JSON.stringify(input.priority)}.`),
        { code: CODE_INVALID_TASK_INPUT }
      );
    }
  }
  if (input.urgency !== undefined) {
    if (typeof input.urgency !== 'string' || !(TASK_URGENCIES as readonly string[]).includes(input.urgency)) {
      throw Object.assign(
        new Error(`Task urgency must be one of ${TASK_URGENCIES.join(', ')}, got ${JSON.stringify(input.urgency)}.`),
        { code: CODE_INVALID_TASK_INPUT }
      );
    }
  }
  if (input.outputSchema !== undefined) {
    const issues = findUnsupportedJsonSchema(input.outputSchema);
    if (issues.length > 0) {
      throw Object.assign(new Error(`Task outputSchema cannot be enforced: ${issues.join(' ')}`), {
        code: CODE_INVALID_TASK_INPUT,
      });
    }
  }
  if (input.acceptanceCriteria !== undefined) {
    const invalid = describeInvalidTaskCriteria(input.acceptanceCriteria);
    if (invalid !== undefined) {
      throw Object.assign(new Error(`Task ${invalid}`), { code: CODE_INVALID_TASK_INPUT });
    }
  }
  // The prompt reaches the executor as a context item of its own: no context item may pose as it.
  const posing = (input.contextItems ?? []).filter(
    (item) =>
      item?.kind === TASK_PROMPT_CONTEXT_KIND ||
      (typeof item?.id === 'string' && item.id.startsWith(TASK_PROMPT_ITEM_ID_PREFIX))
  );
  if (posing.length > 0) {
    throw Object.assign(
      new Error(
        `Task context items cannot use the kind "${TASK_PROMPT_CONTEXT_KIND}" or an id starting "${TASK_PROMPT_ITEM_ID_PREFIX}" (reserved for the task prompt): ${posing.map((item) => `"${item.id}"`).join(', ')}.`
      ),
      { code: CODE_INVALID_TASK_INPUT }
    );
  }
  if (input.agentDefId !== undefined) {
    if (
      typeof input.agentDefId !== 'string' ||
      input.agentDefId.trim().length === 0 ||
      input.agentDefId.length > MAX_AGENT_DEF_ID_LENGTH
    ) {
      throw Object.assign(
        new Error(
          `Task agentDefId must be a non-empty string up to ${MAX_AGENT_DEF_ID_LENGTH} characters, got ${JSON.stringify(input.agentDefId)}.`
        ),
        { code: CODE_INVALID_TASK_INPUT }
      );
    }
  }
  if (input.agentDefName !== undefined) {
    if (typeof input.agentDefName !== 'string' || !AGENT_DEF_NAME_RE.test(input.agentDefName.trim())) {
      throw Object.assign(
        new Error(`Task agentDefName must be an agent definition's name matching ${AGENT_DEF_NAME_RE.source}, got ${JSON.stringify(input.agentDefName)}.`),
        { code: CODE_INVALID_TASK_INPUT }
      );
    }
    // One way to name the agent: an exact version, or a name resolved when each run starts.
    if (input.agentDefId !== undefined) {
      throw Object.assign(new Error('A task names its agent by agentDefId or by agentDefName, not both.'), {
        code: CODE_INVALID_TASK_INPUT,
      });
    }
    // An evaluation trial judges one exact version, so it never resolves a name.
    if (input.evalTrial !== undefined) {
      throw Object.assign(new Error('An evaluation trial task pins an exact agentDefId, never an agentDefName.'), {
        code: CODE_INVALID_TASK_INPUT,
      });
    }
  }
  let workerRole: string | undefined;
  if (input.workerRole !== undefined) {
    if (typeof input.workerRole !== 'string' || !WORKER_ROLE_RE.test(input.workerRole)) {
      throw Object.assign(
        new Error(`Invalid task workerRole ${JSON.stringify(input.workerRole)}: must match ${WORKER_ROLE_RE.source}.`),
        { code: CODE_INVALID_WORKER_ROLE }
      );
    }
    if (!allowedCreateRoles.has('*') && !allowedCreateRoles.has(input.workerRole)) {
      throw Object.assign(
        new Error(`This workspace is not allowed to create tasks for workerRole "${input.workerRole}".`),
        { code: CODE_WORKER_ROLE_NOT_CREATABLE }
      );
    }
    workerRole = input.workerRole;
  }
  const procedureInput =
    input.procedureInput !== undefined ? validateProcedureInput(input.procedureInput) : undefined;
  let evalTrial: EvalTrialRef | undefined;
  if (input.evalTrial !== undefined) {
    const raw = input.evalTrial;
    if (
      raw === null ||
      typeof raw !== 'object' ||
      Array.isArray(raw) ||
      typeof raw.evalRunId !== 'string' ||
      raw.evalRunId.trim().length === 0 ||
      typeof raw.caseId !== 'string' ||
      raw.caseId.trim().length === 0 ||
      typeof raw.attempt !== 'number' ||
      !Number.isInteger(raw.attempt) ||
      raw.attempt < 1 ||
      (raw.arm !== undefined && raw.arm !== 'candidate' && raw.arm !== 'baseline')
    ) {
      throw Object.assign(
        new Error('Task evalTrial must carry non-empty evalRunId, caseId, positive integer attempt, and optional arm ("candidate" | "baseline").'),
        { code: CODE_INVALID_TASK_INPUT }
      );
    }
    let target: EvalTrialRef['target'] | undefined;
    if (raw.target !== undefined) {
      const rt = raw.target;
      if (
        rt === null ||
        typeof rt !== 'object' ||
        Array.isArray(rt) ||
        (rt.kind !== 'agent_def' &&
          rt.kind !== 'skill' &&
          rt.kind !== 'rule_table' &&
          rt.kind !== 'model_route' &&
          rt.kind !== 'constraint_set') ||
        typeof rt.id !== 'string' ||
        rt.id.trim().length === 0 ||
        rt.id.length > MAX_AGENT_DEF_ID_LENGTH
      ) {
        throw Object.assign(
          new Error(
            `Task evalTrial.target must carry a valid kind ("agent_def" | "skill" | "rule_table" | "model_route" | "constraint_set") and non-empty id up to ${MAX_AGENT_DEF_ID_LENGTH} characters.`
          ),
          { code: CODE_INVALID_TASK_INPUT }
        );
      }
      target = { kind: rt.kind, id: rt.id.trim() };
    }
    evalTrial = {
      evalRunId: raw.evalRunId.trim(),
      caseId: raw.caseId.trim(),
      attempt: raw.attempt,
      ...(raw.arm !== undefined ? { arm: raw.arm } : {}),
      ...(target !== undefined ? { target } : {}),
    };
  }
  return {
    ...(workerRole !== undefined ? { workerRole } : {}),
    ...(input.priority !== undefined ? { priority: input.priority } : {}),
    ...(input.urgency !== undefined ? { urgency: input.urgency } : {}),
    ...(procedureInput !== undefined ? { procedureInput } : {}),
    ...(evalTrial !== undefined ? { evalTrial } : {}),
  };
};
