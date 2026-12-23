import {
  CODE_INVALID_PLAN_CYCLE,
  CODE_INVALID_PLAN_DEPENDENCY,
  CODE_INVALID_STEP_CONDITION,
  CODE_INVALID_STEP_FOREACH,
  CODE_INVALID_STEP_REFERENCE,
  CODE_INVALID_STEP_RETRY,
  CODE_PLAN_PRIORITY_FORBIDDEN,
  CODE_PLAN_PROCEDURE_INPUT_FORBIDDEN,
  MAX_FOREACH_ITEMS,
  MAX_STEP_CONTEXT_CHARS,
  MIN_STEP_CONTEXT_CHARS,
  STEP_OUTPUT_REF_KEY,
  type PlanStep,
  type PlanStepInput,
  type PlanStepRetry,
  type StepCondition,
  type StepContextRef,
  type StepExhaustedAction,
  type StepForEachSpec,
} from '@neusym/contract-planner';
import { AGENT_DEF_NAME_RE, CODE_INVALID_PROCEDURE_INPUT, describeInvalidTaskCriteria, TASK_URGENCIES, type TaskUrgency } from '@neusym/contract-tasks';
import { toolRefusal } from '@neusym/contract-tools';
import { EVIDENCE_FIELD_PATH_RE, findUnsupportedJsonSchema, type JsonSchema } from '@neusym/sdk';
import { MAX_STEP_ATTEMPTS, STEP_OUTPUT_REF_FIELDS, TREE_DELTA_CONTENT_TYPE } from '../constants.js';
import { ancestorIds, causalRerunSet } from './dag.js';

export function isReadableTextContentType(contentType: string): boolean {
  const mime = contentType.split(';', 1)[0]!.trim().toLowerCase();
  if (mime === TREE_DELTA_CONTENT_TYPE) return false;
  return mime.startsWith('text/') || mime === 'application/json' || mime.endsWith('+json');
}

export function boundRetryDetail(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  const marker = '\n... [truncated] ...\n';
  if (maxChars <= marker.length + 16) return trimmed.slice(trimmed.length - maxChars);
  const keep = maxChars - marker.length;
  const head = Math.floor(keep * 0.25);
  const tail = keep - head;
  return `${trimmed.slice(0, head)}${marker}${trimmed.slice(trimmed.length - tail)}`;
}

export function boundRetryPayload(text: string, contentType: string, maxChars: number): string {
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

/**
 * A plan's or a step's priority and urgency, checked (`INVALID_PLAN`): a priority is an integer
 * `0..100`, an urgency one of the task urgencies. `what` names the owner in the message.
 */
export function validatePriority(
  what: string,
  input: { readonly priority?: unknown; readonly urgency?: unknown }
): { readonly priority?: number; readonly urgency?: TaskUrgency } {
  const { priority, urgency } = input;
  if (priority !== undefined && (typeof priority !== 'number' || !Number.isInteger(priority) || priority < 0 || priority > 100)) {
    throw toolRefusal('INVALID_PLAN', `${what} priority must be an integer from 0 to 100.`);
  }
  if (urgency !== undefined && !TASK_URGENCIES.includes(urgency as TaskUrgency)) {
    throw toolRefusal('INVALID_PLAN', `${what} urgency must be one of ${TASK_URGENCIES.join(', ')}.`);
  }
  return {
    ...(priority !== undefined ? { priority: priority as number } : {}),
    ...(urgency !== undefined ? { urgency: urgency as TaskUrgency } : {}),
  };
}

/**
 * A step's `outputSchema`: a JSON Schema object the tasks kit can enforce on a completion, checked as
 * `createTask` checks it, so a plan with one it cannot enforce is refused whole when it is created.
 */
function validateOutputSchema(stepId: string, schema: unknown): JsonSchema {
  if (schema === null || typeof schema !== 'object' || Array.isArray(schema)) {
    throw toolRefusal('INVALID_PLAN', `Plan step "${stepId}" outputSchema must be a JSON Schema object.`);
  }
  const issues = findUnsupportedJsonSchema(schema);
  if (issues.length > 0) {
    throw toolRefusal('INVALID_PLAN', `Plan step "${stepId}" outputSchema cannot be enforced: ${issues.join(' ')}`);
  }
  return structuredClone(schema) as JsonSchema;
}

export function normalizeSteps(rawSteps: readonly PlanStepInput[] | undefined): PlanStep[] {
  if (!rawSteps) return [];
  const seen = new Set<string>();
  const steps: PlanStep[] = rawSteps.map((s, idx) => {
    if (s === null || typeof s !== 'object' || Array.isArray(s)) {
      throw toolRefusal('INVALID_PLAN', `Plan step at index ${idx} must be an object.`);
    }
    const id = typeof s.id === 'string' && s.id.trim().length > 0 ? s.id.trim() : `step-${idx + 1}`;
    const title = typeof s.title === 'string' ? s.title.trim() : '';
    const prompt = typeof s.prompt === 'string' ? s.prompt.trim() : '';
    if (title.length === 0 || prompt.length === 0) {
      throw toolRefusal('INVALID_PLAN', `Plan step "${id}" must have non-empty title and prompt.`);
    }
    if (seen.has(id)) {
      throw toolRefusal('INVALID_PLAN', `Duplicate plan step id "${id}".`);
    }
    seen.add(id);

    let dependsOn: string[] | undefined;
    if (s.dependsOn !== undefined) {
      if (!Array.isArray(s.dependsOn)) {
        throw toolRefusal(CODE_INVALID_PLAN_DEPENDENCY, `Plan step "${id}" dependsOn must be an array of step ids.`);
      }
      const cleanedDeps: string[] = [];
      for (const dep of s.dependsOn) {
        if (typeof dep !== 'string' || dep.trim().length === 0) {
          throw toolRefusal(CODE_INVALID_PLAN_DEPENDENCY, `Plan step "${id}" contains an empty dependency id.`);
        }
        const d = dep.trim();
        if (!cleanedDeps.includes(d)) cleanedDeps.push(d);
      }
      dependsOn = cleanedDeps;
    }

    let workerRole: string | undefined;
    if (s.workerRole !== undefined) {
      if (typeof s.workerRole !== 'string' || s.workerRole.trim().length === 0) {
        throw toolRefusal('INVALID_PLAN', `Plan step "${id}" workerRole must be a non-empty string.`);
      }
      workerRole = s.workerRole.trim();
    }

    let agentDefId: string | undefined;
    if (s.agentDefId !== undefined) {
      if (typeof s.agentDefId !== 'string' || s.agentDefId.trim().length === 0) {
        throw toolRefusal('INVALID_PLAN', `Plan step "${id}" agentDefId must be a non-empty string.`);
      }
      agentDefId = s.agentDefId.trim();
    }
    let agentDefName: string | undefined;
    if (s.agentDefName !== undefined) {
      if (typeof s.agentDefName !== 'string' || !AGENT_DEF_NAME_RE.test(s.agentDefName.trim())) {
        throw toolRefusal('INVALID_PLAN', `Plan step "${id}" agentDefName must be an agent definition's name matching ${AGENT_DEF_NAME_RE.source}.`);
      }
      if (agentDefId !== undefined) {
        throw toolRefusal('INVALID_PLAN', `Plan step "${id}" names its agent by agentDefId or by agentDefName, not both.`);
      }
      agentDefName = s.agentDefName.trim();
    }

    let procedureInput: Readonly<Record<string, unknown>> | undefined;
    if (s.procedureInput !== undefined) {
      if (s.procedureInput === null || typeof s.procedureInput !== 'object' || Array.isArray(s.procedureInput)) {
        throw toolRefusal(
          CODE_INVALID_PROCEDURE_INPUT,
          `Plan step "${id}" procedureInput must be a plain JSON object.`
        );
      }
      // A plain-JSON copy, as the tasks kit stores it: what the plan records is what its tasks get.
      try {
        procedureInput = JSON.parse(JSON.stringify(s.procedureInput)) as Readonly<Record<string, unknown>>;
      } catch {
        throw toolRefusal(CODE_INVALID_PROCEDURE_INPUT, `Plan step "${id}" procedureInput must be plain JSON.`);
      }
    }

    let acceptanceCriteria: PlanStep['acceptanceCriteria'];
    if (s.acceptanceCriteria !== undefined) {
      const invalid = describeInvalidTaskCriteria(s.acceptanceCriteria);
      if (invalid !== undefined) throw toolRefusal('INVALID_PLAN', `Plan step "${id}" ${invalid}`);
      acceptanceCriteria = structuredClone(s.acceptanceCriteria);
    }

    let retry: PlanStepRetry | undefined;
    if (s.retry !== undefined) {
      const r = s.retry as unknown as Record<string, unknown> | null;
      if (r === null || typeof r !== 'object' || Array.isArray(r)) {
        throw toolRefusal(CODE_INVALID_STEP_RETRY, `Plan step "${id}" retry must be an object.`);
      }
      const max = r.maxAttempts;
      if (!Number.isInteger(max) || (max as number) < 2 || (max as number) > MAX_STEP_ATTEMPTS) {
        throw toolRefusal(CODE_INVALID_STEP_RETRY, `Plan step "${id}" retry.maxAttempts must be an integer from 2 to ${MAX_STEP_ATTEMPTS}.`);
      }
      let rerun: string[] | undefined;
      if (r.rerun !== undefined) {
        if (!Array.isArray(r.rerun) || r.rerun.some((x) => typeof x !== 'string' || x.trim().length === 0)) {
          throw toolRefusal(CODE_INVALID_STEP_RETRY, `Plan step "${id}" retry.rerun must be an array of step ids.`);
        }
        rerun = [...new Set((r.rerun as string[]).map((x) => x.trim()))];
      }
      if (r.onExhausted !== undefined && r.onExhausted !== 'pause' && r.onExhausted !== 'replan') {
        throw toolRefusal(CODE_INVALID_STEP_RETRY, `Plan step "${id}" retry.onExhausted must be "pause" or "replan".`);
      }
      retry = {
        maxAttempts: max as number,
        ...(rerun !== undefined ? { rerun } : {}),
        ...(r.onExhausted !== undefined ? { onExhausted: r.onExhausted as StepExhaustedAction } : {}),
      };
    }

    let onExhausted: StepExhaustedAction | undefined;
    if (s.onExhausted !== undefined) {
      if (s.onExhausted !== 'pause' && s.onExhausted !== 'replan') {
        throw toolRefusal(CODE_INVALID_STEP_RETRY, `Plan step "${id}" onExhausted must be "pause" or "replan".`);
      }
      onExhausted = s.onExhausted;
    }

    let forEach: StepForEachSpec | undefined;
    if (s.forEach !== undefined) {
      const fe = s.forEach as unknown as Record<string, unknown> | null;
      if (fe === null || typeof fe !== 'object' || Array.isArray(fe)) {
        throw toolRefusal(CODE_INVALID_STEP_FOREACH, `Plan step "${id}" forEach must be an object.`);
      }
      for (const k of Object.keys(fe)) {
        if (!['$fromStep', 'path', 'maxItems', 'itemVar', 'contextOnly'].includes(k)) {
          throw toolRefusal(CODE_INVALID_STEP_FOREACH, `Plan step "${id}" forEach has unknown field "${k}".`);
        }
      }
      if (typeof fe.$fromStep !== 'string' || fe.$fromStep.trim().length === 0) {
        throw toolRefusal(CODE_INVALID_STEP_FOREACH, `Plan step "${id}" forEach.$fromStep must be a non-empty string.`);
      }
      if (typeof fe.path !== 'string' || !EVIDENCE_FIELD_PATH_RE.test(fe.path)) {
        throw toolRefusal(
          CODE_INVALID_STEP_FOREACH,
          `Plan step "${id}" forEach.path "${String(fe.path)}" must match ${EVIDENCE_FIELD_PATH_RE}.`
        );
      }
      let maxItems: number | undefined;
      if (fe.maxItems !== undefined) {
        if (!Number.isInteger(fe.maxItems) || (fe.maxItems as number) < 1 || (fe.maxItems as number) > MAX_FOREACH_ITEMS) {
          throw toolRefusal(
            CODE_INVALID_STEP_FOREACH,
            `Plan step "${id}" forEach.maxItems must be an integer from 1 to ${MAX_FOREACH_ITEMS}.`
          );
        }
        maxItems = fe.maxItems as number;
      }
      let itemVar: string | undefined;
      if (fe.itemVar !== undefined) {
        if (typeof fe.itemVar !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(fe.itemVar)) {
          throw toolRefusal(
            CODE_INVALID_STEP_FOREACH,
            `Plan step "${id}" forEach.itemVar must be a valid identifier.`
          );
        }
        itemVar = fe.itemVar;
      }
      if (fe.contextOnly !== undefined && typeof fe.contextOnly !== 'boolean') {
        throw toolRefusal(CODE_INVALID_STEP_FOREACH, `Plan step "${id}" forEach.contextOnly must be a boolean.`);
      }
      forEach = {
        $fromStep: fe.$fromStep.trim(),
        path: fe.path,
        ...(maxItems !== undefined ? { maxItems } : {}),
        ...(itemVar !== undefined ? { itemVar } : {}),
        ...(fe.contextOnly === true ? { contextOnly: true } : {}),
      };
    }

    if (s.mandatory !== undefined && typeof s.mandatory !== 'boolean') {
      throw toolRefusal('INVALID_PLAN', `Plan step "${id}" mandatory must be a boolean.`);
    }

    let when: StepCondition | undefined;
    if (s.when !== undefined) {
      const w = s.when as unknown as Record<string, unknown> | null;
      if (w === null || typeof w !== 'object' || Array.isArray(w)) {
        throw toolRefusal(CODE_INVALID_STEP_CONDITION, `Plan step "${id}" when must be an object.`);
      }
      for (const k of Object.keys(w)) {
        if (!['$fromStep', 'path', 'equals', 'notEquals', 'exists'].includes(k)) {
          throw toolRefusal(CODE_INVALID_STEP_CONDITION, `Plan step "${id}" when has unknown field "${k}".`);
        }
      }
      if (typeof w.$fromStep !== 'string' || w.$fromStep.trim().length === 0) {
        throw toolRefusal(CODE_INVALID_STEP_CONDITION, `Plan step "${id}" when.$fromStep must be a non-empty string.`);
      }
      if (typeof w.path !== 'string' || !EVIDENCE_FIELD_PATH_RE.test(w.path)) {
        throw toolRefusal(
          CODE_INVALID_STEP_CONDITION,
          `Plan step "${id}" when.path "${String(w.path)}" must match ${EVIDENCE_FIELD_PATH_RE}.`
        );
      }
      const isPrimitiveOrNull = (v: unknown): v is string | number | boolean | null =>
        v === null || typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v));
      if (w.equals !== undefined && !isPrimitiveOrNull(w.equals)) {
        throw toolRefusal(CODE_INVALID_STEP_CONDITION, `Plan step "${id}" when.equals must be a primitive or null.`);
      }
      if (w.notEquals !== undefined && !isPrimitiveOrNull(w.notEquals)) {
        throw toolRefusal(CODE_INVALID_STEP_CONDITION, `Plan step "${id}" when.notEquals must be a primitive or null.`);
      }
      if (w.exists !== undefined && typeof w.exists !== 'boolean') {
        throw toolRefusal(CODE_INVALID_STEP_CONDITION, `Plan step "${id}" when.exists must be a boolean.`);
      }
      if (w.equals === undefined && w.notEquals === undefined && w.exists === undefined) {
        throw toolRefusal(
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
        throw toolRefusal(CODE_INVALID_STEP_REFERENCE, `Plan step "${id}" contextFromSteps must be an array.`);
      }
      contextFromSteps = s.contextFromSteps.map((raw, cIdx) => {
        const r = raw as unknown as Record<string, unknown> | null;
        if (r === null || typeof r !== 'object' || Array.isArray(r)) {
          throw toolRefusal(
            CODE_INVALID_STEP_REFERENCE,
            `Plan step "${id}" contextFromSteps[${cIdx}] must be an object.`
          );
        }
        for (const k of Object.keys(r)) {
          if (!['$fromStep', 'select', 'path', 'label', 'contentType', 'kind', 'key', 'maxChars'].includes(k)) {
            throw toolRefusal(
              CODE_INVALID_STEP_REFERENCE,
              `Plan step "${id}" contextFromSteps[${cIdx}] has unknown field "${k}".`
            );
          }
        }
        if (typeof r.$fromStep !== 'string' || r.$fromStep.trim().length === 0) {
          throw toolRefusal(
            CODE_INVALID_STEP_REFERENCE,
            `Plan step "${id}" contextFromSteps[${cIdx}].$fromStep must be a non-empty string.`
          );
        }
        if (
          r.select !== 'output' &&
          r.select !== 'structuredOutput' &&
          r.select !== 'structuredField' &&
          r.select !== 'artifactId' &&
          r.select !== 'artifactContent'
        ) {
          throw toolRefusal(
            CODE_INVALID_STEP_REFERENCE,
            `Plan step "${id}" contextFromSteps[${cIdx}].select must be output, structuredOutput, structuredField, artifactId, or artifactContent.`
          );
        }
        if (r.select === 'structuredField') {
          if (typeof r.path !== 'string' || !EVIDENCE_FIELD_PATH_RE.test(r.path)) {
            throw toolRefusal(
              CODE_INVALID_STEP_REFERENCE,
              `Plan step "${id}" contextFromSteps[${cIdx}].path must match ${EVIDENCE_FIELD_PATH_RE}.`
            );
          }
        } else if (r.path !== undefined) {
          throw toolRefusal(
            CODE_INVALID_STEP_REFERENCE,
            `Plan step "${id}" contextFromSteps[${cIdx}].path only applies to select "structuredField".`
          );
        }
        for (const fk of ['contentType', 'kind', 'key'] as const) {
          if (r[fk] !== undefined) {
            if (r.select !== 'artifactId' && r.select !== 'artifactContent') {
              throw toolRefusal(
                CODE_INVALID_STEP_REFERENCE,
                `Plan step "${id}" contextFromSteps[${cIdx}].${fk} only applies to select "artifactId" or "artifactContent".`
              );
            }
            if (typeof r[fk] !== 'string' || (r[fk] as string).length === 0) {
              throw toolRefusal(
                CODE_INVALID_STEP_REFERENCE,
                `Plan step "${id}" contextFromSteps[${cIdx}].${fk} must be a non-empty string.`
              );
            }
          }
        }
        if (r.label !== undefined && (typeof r.label !== 'string' || r.label.trim().length === 0)) {
          throw toolRefusal(
            CODE_INVALID_STEP_REFERENCE,
            `Plan step "${id}" contextFromSteps[${cIdx}].label must be a non-empty string.`
          );
        }
        if (
          r.maxChars !== undefined &&
          (typeof r.maxChars !== 'number' ||
            !Number.isInteger(r.maxChars) ||
            r.maxChars < MIN_STEP_CONTEXT_CHARS ||
            r.maxChars > MAX_STEP_CONTEXT_CHARS)
        ) {
          throw toolRefusal(
            CODE_INVALID_STEP_REFERENCE,
            `Plan step "${id}" contextFromSteps[${cIdx}].maxChars must be an integer from ${MIN_STEP_CONTEXT_CHARS} to ${MAX_STEP_CONTEXT_CHARS}.`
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
          ...(typeof r.maxChars === 'number' ? { maxChars: r.maxChars } : {}),
        };
      });
    }

    let blackboardContractsScope: string | undefined;
    if (s.blackboardContractsScope !== undefined) {
      if (typeof s.blackboardContractsScope !== 'string' || s.blackboardContractsScope.trim().length === 0) {
        throw toolRefusal('INVALID_PLAN', `Plan step "${id}" blackboardContractsScope must be a non-empty string.`);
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
      ...(agentDefName !== undefined ? { agentDefName } : {}),
      ...(procedureInput !== undefined ? { procedureInput } : {}),
      ...(s.mandatory === true ? { mandatory: true } : {}),
      ...(when !== undefined ? { when } : {}),
      ...(forEach !== undefined ? { forEach } : {}),
      ...(onExhausted !== undefined ? { onExhausted } : {}),
      ...(contextFromSteps !== undefined ? { contextFromSteps } : {}),
      ...(blackboardContractsScope !== undefined ? { blackboardContractsScope } : {}),
      ...(acceptanceCriteria !== undefined ? { acceptanceCriteria } : {}),
      ...(retry !== undefined ? { retry } : {}),
      ...validatePriority(`Plan step "${id}"`, s),
      ...(s.outputSchema !== undefined ? { outputSchema: validateOutputSchema(id, s.outputSchema) } : {}),
    };
  });

  // Validate dependency existence, self-cycles, and DAG acyclicity via 3-color DFS.
  const byId = new Map<string, PlanStep>();
  for (const step of steps) byId.set(step.id, step);

  for (const step of steps) {
    for (const dep of step.dependsOn ?? []) {
      if (dep === step.id) {
        throw toolRefusal(CODE_INVALID_PLAN_CYCLE, `Plan step "${step.id}" cannot depend on itself.`);
      }
      if (!byId.has(dep)) {
        throw toolRefusal(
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
        throw toolRefusal(CODE_INVALID_PLAN_CYCLE, `Plan dependency cycle detected involving step "${dep}".`);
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
      // The one reference to a step that is not a dependency: a step's own previous attempt, with a
      // fallback (`orElse`), itself a plain value or a reference to a dependency.
      const own = ref.value.attempt !== undefined;
      const named = ref.value[STEP_OUTPUT_REF_KEY];
      if (typeof named !== 'string' || (own ? named !== step.id : !mine.has(named))) {
        throw toolRefusal(
          CODE_INVALID_STEP_REFERENCE,
          own
            ? `Plan step "${step.id}" procedureInput.${ref.path}: attempt "previous" names the step itself, not "${String(named)}".`
            : `Plan step "${step.id}" refers to step "${String(named)}" at procedureInput.${ref.path}, which it does not depend on.`
        );
      }
      const invalid = describeInvalidStepOutputRef(ref.value);
      if (invalid !== undefined) {
        throw toolRefusal(CODE_INVALID_STEP_REFERENCE, `Plan step "${step.id}" procedureInput.${ref.path}: ${invalid}`);
      }
      if (own) {
        for (const fallback of collectStepOutputRefs(ref.value.orElse, `${ref.path}.orElse`)) {
          const fallbackNamed = fallback.value[STEP_OUTPUT_REF_KEY];
          const fallbackInvalid =
            fallback.value.attempt !== undefined
              ? 'orElse cannot itself read a previous attempt.'
              : typeof fallbackNamed !== 'string' || !mine.has(fallbackNamed)
                ? `orElse refers to step "${String(fallbackNamed)}", which this step does not depend on.`
                : describeInvalidStepOutputRef(fallback.value);
          if (fallbackInvalid !== undefined) {
            throw toolRefusal(CODE_INVALID_STEP_REFERENCE, `Plan step "${step.id}" procedureInput.${fallback.path}: ${fallbackInvalid}`);
          }
        }
      }
    }
    for (const rerunId of step.retry?.rerun ?? []) {
      if (!mine.has(rerunId)) {
        throw toolRefusal(CODE_INVALID_STEP_RETRY, `Plan step "${step.id}" retry.rerun names "${rerunId}", which it does not depend on.`);
      }
    }
    // A retry may not rerun a forEach step together with the step it reads its list from: the
    // rerun source could return another list, and the shards already made would run stale elements.
    if ((step.retry?.rerun ?? []).length > 0) {
      const rerunSet = causalRerunSet(steps, step.id, step.retry!.rerun!);
      for (const id of rerunSet) {
        const fanOut = byId.get(id)?.forEach;
        if (fanOut !== undefined && rerunSet.has(fanOut.$fromStep)) {
          throw toolRefusal(
            CODE_INVALID_STEP_RETRY,
            `Plan step "${step.id}" retry would rerun forEach step "${id}" together with "${fanOut.$fromStep}", the step it reads its list from; rerun the forEach step only.`
          );
        }
      }
    }
    if (step.when !== undefined && !mine.has(step.when.$fromStep)) {
      throw toolRefusal(
        CODE_INVALID_STEP_CONDITION,
        `Plan step "${step.id}" when refers to step "${step.when.$fromStep}", which it does not depend on.`
      );
    }
    if (step.forEach !== undefined && !mine.has(step.forEach.$fromStep)) {
      throw toolRefusal(
        CODE_INVALID_STEP_FOREACH,
        `Plan step "${step.id}" forEach refers to step "${step.forEach.$fromStep}", which it does not depend on.`
      );
    }
    for (const ctxRef of step.contextFromSteps ?? []) {
      if (!mine.has(ctxRef.$fromStep)) {
        throw toolRefusal(
          CODE_INVALID_STEP_REFERENCE,
          `Plan step "${step.id}" contextFromSteps refers to step "${ctxRef.$fromStep}", which it does not depend on.`
        );
      }
    }
  }

  return steps;
}

/** Every `StepOutputRef` object inside a procedureInput, with its dotted path. */
export function collectStepOutputRefs(
  value: unknown,
  path = ''
): { readonly path: string; readonly value: Record<string, unknown> }[] {
  if (value === null || typeof value !== 'object') return [];
  if (Array.isArray(value)) return value.flatMap((v, i) => collectStepOutputRefs(v, `${path}[${i}]`));
  const obj = value as Record<string, unknown>;
  if (Object.prototype.hasOwnProperty.call(obj, STEP_OUTPUT_REF_KEY)) return [{ path: path || '(root)', value: obj }];
  return Object.entries(obj).flatMap(([k, v]) => collectStepOutputRefs(v, path ? `${path}.${k}` : k));
}

export function describeInvalidStepOutputRef(ref: Record<string, unknown>): string | undefined {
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
  if (ref.attempt !== undefined && ref.attempt !== 'previous') {
    return 'attempt must be "previous".';
  }
  if (ref.attempt === 'previous' && !Object.prototype.hasOwnProperty.call(ref, 'orElse')) {
    return 'attempt "previous" requires orElse: what the first attempt gets.';
  }
  if (ref.attempt === undefined && Object.prototype.hasOwnProperty.call(ref, 'orElse')) {
    return 'orElse only applies with attempt "previous".';
  }
  return undefined;
}

export function isNoActionOutput(structured: unknown): boolean {
  if (!structured || typeof structured !== 'object') return false;
  const obj = structured as Record<string, unknown>;
  return obj.noAction === true || obj.silent === true;
}

export function parseStepsFromToolArg(
  raw: unknown,
  allowModelProcedureInput: boolean,
  allowPriority: boolean
): PlanStepInput[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    throw toolRefusal('INVALID_PLAN', 'steps must be an array.');
  }
  // Which work runs first is the operator's call: a model's plan cannot move its steps ahead.
  if (!allowPriority) {
    for (const item of raw) {
      if (item !== null && typeof item === 'object' && !Array.isArray(item)) {
        const rec = item as Record<string, unknown>;
        if (rec.priority !== undefined || rec.urgency !== undefined) {
          throw toolRefusal(
            CODE_PLAN_PRIORITY_FORBIDDEN,
            'A planner tool call a model may have chosen cannot set a step priority or urgency unless allowModelPriority is enabled.'
          );
        }
      }
    }
  }
  if (!allowModelProcedureInput) {
    for (const item of raw) {
      if (
        item !== null &&
        typeof item === 'object' &&
        !Array.isArray(item) &&
        (item as Record<string, unknown>).procedureInput !== undefined
      ) {
        throw toolRefusal(
          CODE_PLAN_PROCEDURE_INPUT_FORBIDDEN,
          'Model tool calls cannot supply step procedureInput unless allowModelProcedureInput is enabled.'
        );
      }
    }
    // A fan-out puts each element into the shard's procedureInput: a model could set executor
    // inputs that way. Its elements go to the shards as context only.
    return raw.map((item) => {
      if (item === null || typeof item !== 'object' || Array.isArray(item)) return item;
      const fe = (item as Record<string, unknown>).forEach;
      if (fe === null || typeof fe !== 'object' || Array.isArray(fe)) return item;
      return { ...(item as Record<string, unknown>), forEach: { ...(fe as Record<string, unknown>), contextOnly: true } };
    }) as PlanStepInput[];
  }
  return raw as PlanStepInput[];
}
