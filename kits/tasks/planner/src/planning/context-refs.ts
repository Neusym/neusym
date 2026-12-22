import { ARTIFACTS_PORT, type ArtifactsPort } from '@neusym/contract-artifacts';
import { CONSTRAINTS_PORT, type ConstraintsPort } from '@neusym/contract-constraints';
import { CONTEXT_KIND_INPUT_TAINT } from '@neusym/contract-executor';
import {
  CODE_PLAN_SPLIT_RULE_VIOLATION,
  CODE_STEP_REFERENCE_UNRESOLVED,
  DEFAULT_STEP_CONTEXT_CHARS,
  PLAN_RETRY_CONTEXT_KIND,
  PLAN_STEP_CONTEXT_KIND,
  STEP_OUTPUT_REF_KEY,
  type PlanRecord,
  type PlanStep,
  type PlanStepFailure,
  type StepContextRef,
  type StepForEachItem,
} from '@neusym/contract-planner';
import { REDACTOR_PORT, type RedactorPort } from '@neusym/contract-redactor';
import { captureAllows, compareText, readOwnDottedPath, type ContextItem, type RuntimeContext } from '@neusym/sdk';
import { MAX_RETRY_ARTIFACT_BYTES, MAX_RETRY_DETAIL_CHARS, MAX_RETRY_REASON_CHARS, PLANNER_KIT } from '../constants.js';
import { codedError } from '../helpers.js';
import { mutatePlan } from '../store.js';
import type { PlannerRuntime } from '../types.js';
import { activeIdsOf, effectiveDependencies, isEmptyFanOut } from './dag.js';
import { boundRetryPayload, isReadableTextContentType } from './validation.js';

/**
 * Reads a bounded, redacted excerpt from a failed step's newest textual diagnostic artifact
 * (`data` first, else non-delta `evidence`), strictly when `capture` permits content. Carried
 * only inside a `tainted: true` `plan.retry` context item.
 */
export const loadRetryFailureDetail = async (rt: PlannerRuntime, ctx: RuntimeContext, taskId: string): Promise<string | undefined> => {
  const { handles } = rt;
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
    const secrets = handles.getPort<RedactorPort>(REDACTOR_PORT);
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
export const checkSplitRules = async (rt: PlannerRuntime, ctx: RuntimeContext, steps: readonly PlanStep[]): Promise<void> => {
  const { handles } = rt;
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

export const checkStepsCreatable = async (rt: PlannerRuntime, ctx: RuntimeContext, goalId: string, steps: readonly PlanStep[]): Promise<void> => {
  const { tasks } = rt;
  await checkSplitRules(rt, ctx, steps);
  for (const s of steps) {
    await tasks.checkCreateTask(ctx, {
      prompt: s.prompt,
      goalId,
      ...(s.workerRole !== undefined ? { workerRole: s.workerRole } : {}),
      ...(s.agentDefId !== undefined ? { agentDefId: s.agentDefId } : {}),
      ...(s.agentDefName !== undefined ? { agentDefName: s.agentDefName } : {}),
      ...(s.procedureInput !== undefined ? { procedureInput: s.procedureInput } : {}),
      ...(s.priority !== undefined ? { priority: s.priority } : {}),
      ...(s.urgency !== undefined ? { urgency: s.urgency } : {}),
      ...(s.outputSchema !== undefined ? { outputSchema: s.outputSchema } : {}),
    });
  }
};

/** A step's procedureInput with its references resolved, and where tainted data entered it. */
export interface ResolvedStepInput {
  readonly input: Readonly<Record<string, unknown>>;
  /** Steps a `structuredField` was copied from whose latest run was tainted (or not shown clean). */
  readonly taintedFromSteps: readonly string[];
}

/**
 * The shards a `forEach` step was expanded into, in element order, when `fromId` names such a
 * step (the plan no longer holds it); undefined for any other id. A reference to the template
 * gathers its shards (fan-in): one value per shard, in order.
 */
export const forEachShardsOf = (plan: PlanRecord, fromId: string): readonly PlanStep[] | undefined => {
  if (plan.steps.some((s) => s.id === fromId)) return undefined;
  const shards = plan.steps
    .filter((s) => s.expandedFromStepId === fromId)
    .sort((a, b) => (a.forEachItem?.index ?? 0) - (b.forEachItem?.index ?? 0));
  return shards.length > 0 ? shards : undefined;
};


/**
 * The step's procedureInput with every `StepOutputRef` replaced by the referenced step's output.
 * Refuses (`CODE_STEP_REFERENCE_UNRESOLVED`) when a reference finds nothing.
 *
 * A `structuredField` reference copies a value a run produced into the new task's arguments. When
 * that run was tainted (or its checkpoint cannot show it was clean) the step is listed in
 * `taintedFromSteps`, so the caller can carry the taint onto the new task: otherwise the output of a
 * tainted step would reach a model-free executor's write tool as clean input. `taskId`, `runId` and
 * `artifactId` resolve to platform ids, not produced content: a tool that opens the artifact sees
 * that artifact's own trust flag, and decides how to handle its content (a sandboxed verify runs
 * untrusted archives isolated by design).
 */
export const resolveStepOutputRefs = async (
  rt: PlannerRuntime,
  ctx: RuntimeContext,
  plan: PlanRecord,
  stepId: string,
  input: Readonly<Record<string, unknown>>,
  forEachItem?: StepForEachItem
): Promise<ResolvedStepInput> => {
  const { handles, tasks } = rt;
  const taintedFrom = new Set<string>();
  const unresolved = (detail: string): never => {
    throw codedError(CODE_STEP_REFERENCE_UNRESOLVED, `Plan step "${stepId}": ${detail}`);
  };
  const noteTaint = async (fromId: string, taskId: string): Promise<void> => {
    if (taintedFrom.has(fromId)) return;
    const run = await tasks.getLatestRunForTask(ctx, taskId);
    if (run?.checkpoint.tainted !== false) taintedFrom.add(fromId);
  };
  const resolveOne = async (ref: Record<string, unknown>): Promise<unknown> => {
    if (ref.attempt === 'previous') return resolvePrevious(ref);
    const fromId = ref[STEP_OUTPUT_REF_KEY] as string;
    // Fan-in: a reference to an expanded forEach step gathers one value per shard, in order.
    const shards = forEachShardsOf(plan, fromId);
    if (shards !== undefined) {
      const values: unknown[] = [];
      for (const shard of shards) values.push(await resolveFrom(shard.id, shard, ref));
      return values;
    }
    const from = plan.steps.find((s) => s.id === fromId);
    if (from !== undefined && isEmptyFanOut(from)) return [];
    return resolveFrom(fromId, from, ref);
  };
  const resolveFrom = async (fromId: string, from: PlanStep | undefined, ref: Record<string, unknown>): Promise<unknown> => {
    if (!from || from.status !== 'completed' || from.taskId === undefined) {
      return unresolved(`step "${fromId}" has no completed task to take output from.`);
    }
    if (ref.select === 'taskId') return from.taskId;
    if (ref.select === 'runId') {
      const run = await tasks.getLatestRunForTask(ctx, from.taskId);
      return run?.id ?? unresolved(`step "${fromId}" task "${from.taskId}" has no run.`);
    }
    if (ref.select === 'structuredField') {
      await noteTaint(fromId, from.taskId);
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
  /**
   * The step's own previous attempt (for a fan-out shard, the same shard): its task is the one
   * numbered one below the attempt being started. The first attempt, or a previous task that left
   * nothing matching, resolves to `orElse` (a plain value, or a reference to a dependency).
   */
  const resolvePrevious = async (ref: Record<string, unknown>): Promise<unknown> => {
    const fallback = (): Promise<unknown> => {
      const orElse = ref.orElse;
      if (orElse !== null && typeof orElse === 'object' && !Array.isArray(orElse) && Object.prototype.hasOwnProperty.call(orElse, STEP_OUTPUT_REF_KEY)) {
        return resolveOne(orElse as Record<string, unknown>);
      }
      return Promise.resolve(structuredClone(orElse));
    };
    const current = plan.steps.find((s) => s.id === stepId);
    const previousAttempt = (current?.attempt ?? 1) - 1;
    if (previousAttempt < 1) return fallback();
    const previousTaskId = `${plan.id}-s-${stepId}-a${previousAttempt}`;
    if ((await tasks.getTask(ctx, previousTaskId)) === undefined) return fallback();
    try {
      return await resolveFrom(stepId, { ...current!, status: 'completed', taskId: previousTaskId }, ref);
    } catch (err) {
      if ((err as { code?: unknown }).code === CODE_STEP_REFERENCE_UNRESOLVED) return fallback();
      throw err;
    }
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
  // A fan-out shard's element (and its index) is an upstream task's output, copied in whole: it is
  // never read for references (a `$fromStep` inside it is data), and it carries its source's taint.
  const opaque = forEachItem !== undefined && forEachItem.value === undefined
    ? new Set([forEachItem.itemVar, `${forEachItem.itemVar}Index`])
    : new Set<string>();
  const resolved: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) resolved[k] = opaque.has(k) ? v : await walk(v);
  if (opaque.size > 0) {
    const source = plan.steps.find((s) => s.id === forEachItem!.fromStep);
    if (source?.taskId !== undefined) await noteTaint(source.id, source.taskId);
    else taintedFrom.add(forEachItem!.fromStep);
  }
  return { input: resolved, taintedFromSteps: [...taintedFrom].sort(compareText) };
};

/**
 * The input-taint marker of a task whose procedureInput carries output of tainted steps. The
 * executor that runs the task reads it, so the task's tool calls are tainted from their first step.
 */
export const stepInputTaintItem = (
  ctx: RuntimeContext,
  stepId: string,
  taintedFromSteps: readonly string[]
): ContextItem => ({
  id: `plan-input-taint:${stepId}`,
  source: PLANNER_KIT.id,
  tenantId: ctx.tenantId,
  kind: CONTEXT_KIND_INPUT_TAINT,
  tainted: true,
  content: { fromSteps: [...taintedFromSteps] },
});

export const resolveStepContextItems = async (
  rt: PlannerRuntime,
  ctx: RuntimeContext,
  plan: PlanRecord,
  stepId: string,
  refs: readonly StepContextRef[]
): Promise<ContextItem[]> => {
  const { handles, tasks } = rt;
  const secrets = handles.getPort<RedactorPort>(REDACTOR_PORT);
  const redact = (text: string): string => (secrets ? secrets.redactText(ctx, text) : text);
  const items: ContextItem[] = [];
  const contextItemFrom = async (from: PlanStep | undefined, ref: StepContextRef, idx: number): Promise<ContextItem> => {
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
      // `artifactContent` reads only text a context item can hold: a text or JSON artifact, never a
      // binary one or an archive, of a size the planner reads for retry detail too.
      const wantsText = ref.select === 'artifactContent';
      const matches = (await artifacts.listArtifacts(ctx, { taskId: from.taskId }))
        .filter(
          (a) =>
            (ref.contentType === undefined || a.contentType === ref.contentType) &&
            (ref.kind === undefined || a.kind === ref.kind) &&
            (ref.key === undefined || a.key === ref.key) &&
            (!wantsText || (isReadableTextContentType(a.contentType) && a.sizeBytes <= MAX_RETRY_ARTIFACT_BYTES))
        )
        .sort((a, b) => compareText(b.createdAt, a.createdAt) || b.version - a.version || compareText(b.id, a.id));
      if (!matches[0]) {
        throw codedError(
          CODE_STEP_REFERENCE_UNRESOLVED,
          `Plan step "${stepId}" contextFromSteps[${idx}]: step "${ref.$fromStep}" has no matching ${wantsText ? 'text ' : ''}artifact.`
        );
      }
      if (wantsText) {
        const loaded = await artifacts.getArtifactContent(ctx, matches[0].id);
        rawText = loaded?.text ?? (loaded ? new TextDecoder('utf-8', { fatal: false }).decode(loaded.content) : '');
        contentType = matches[0].contentType.split(';', 1)[0]!.trim().toLowerCase() === 'application/json' ? 'application/json' : 'text/plain';
      } else {
        rawText = matches[0].id;
      }
    }
    const bounded = boundRetryPayload(redact(rawText), contentType, ref.maxChars ?? DEFAULT_STEP_CONTEXT_CHARS);
    const fromStep = from.id;
    return {
      id: `plan-ctx:${stepId}:${fromStep}:${idx}`,
      source: PLANNER_KIT.id,
      tenantId: ctx.tenantId,
      kind: PLAN_STEP_CONTEXT_KIND,
      tainted: true,
      content: {
        fromStep,
        select: ref.select,
        ...(ref.label !== undefined ? { label: ref.label } : {}),
        ...(ref.path !== undefined ? { path: ref.path } : {}),
        value: bounded,
      },
    };
  };
  for (let idx = 0; idx < refs.length; idx++) {
    const ref = refs[idx]!;
    const template = plan.steps.find((s) => s.id === ref.$fromStep);
    if (template !== undefined && isEmptyFanOut(template)) continue;
    // Fan-in: a reference to an expanded forEach step brings one item per shard.
    for (const from of forEachShardsOf(plan, ref.$fromStep) ?? [template]) {
      items.push(await contextItemFrom(from, ref, idx));
    }
  }
  return items;
};

export const evaluateConditionalSkips = async (rt: PlannerRuntime, ctx: RuntimeContext, plan: PlanRecord): Promise<PlanRecord> => {
  const { tasks } = rt;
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
    const updated = await mutatePlan(rt, ctx, current.id, (curr) => {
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

/** The untrusted context item a `forEach` shard's task gets: the upstream element it handles. */
export const forEachItemContextItem = (
  rt: PlannerRuntime,
  ctx: RuntimeContext,
  stepId: string,
  item: StepForEachItem,
  inputValue: unknown
): ContextItem => {
  const value = item.value !== undefined ? item.value : inputValue;
  const secrets = rt.handles.getPort<RedactorPort>(REDACTOR_PORT);
  const raw = typeof value === 'string' ? value : JSON.stringify(value ?? null);
  const contentType = typeof value === 'string' ? 'text/plain' : 'application/json';
  return {
    id: `plan-item:${stepId}`,
    source: PLANNER_KIT.id,
    tenantId: ctx.tenantId,
    kind: PLAN_STEP_CONTEXT_KIND,
    tainted: true,
    content: {
      fromStep: item.fromStep,
      select: 'structuredField',
      label: `${item.itemVar} #${item.index}`,
      path: `${item.path}[${item.index}]`,
      value: boundRetryPayload(secrets ? secrets.redactText(ctx, raw) : raw, contentType, MAX_RETRY_DETAIL_CHARS),
    },
  };
};

/** The untrusted context item a retried step's next task gets: what failed, and why. */
export const retryContextItem = (ctx: RuntimeContext, stepId: string, failure: PlanStepFailure): ContextItem => ({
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
