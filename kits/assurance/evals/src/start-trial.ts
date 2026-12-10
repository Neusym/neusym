import { ARTIFACTS_PORT, type ArtifactsPort } from '@neusym/contract-artifacts';
import { BUDGET_PORT, type BudgetPort } from '@neusym/contract-budget';
import { CONSTRAINTS_PORT, type ConstraintsPort } from '@neusym/contract-constraints';
import {
  CODE_EVAL_SUITE_NOT_TRIAL,
  CODE_EVAL_TRIAL_BUDGET_REQUIRED,
  CODE_EVAL_TRIAL_EVIDENCE_UNAVAILABLE,
  type EvalRunReport,
  type EvalTargetRef,
  type StartTrialRunOptions,
} from '@neusym/contract-evals';
import { MODEL_ROUTER_PORT, type ModelRouterPort } from '@neusym/contract-model-router';
import { RULES_PORT, type RulesPort } from '@neusym/contract-rules';
import { SCHEDULER_PORT, type SchedulerPort } from '@neusym/contract-scheduler';
import { SKILLS_PORT, type SkillsPort } from '@neusym/contract-skills';
import { CODE_TRIAL_TARGET_NOT_FOUND, TASKS_PORT, type TasksPort } from '@neusym/contract-tasks';
import { captureAllows, captureOf, stableHash, type RuntimeContext } from '@neusym/sdk';
import { EVAL_TRIAL_LIVE_ONLY, RUNS, SUITES } from './constants.js';
import { codedError, isCasConflict, resolvedSuiteKind } from './helpers.js';
import { listTrialCases } from './trial-lifecycle.js';
import {
  placeholderTrialVerifyInput,
  stripTrialInternal,
  trialDeadlineTimerId,
  trialVerifyUsesArtifactRef,
  type StoredTrialRun,
  type TrialSlot,
} from './trials.js';
import type { EvalsRuntime, StoredSuite } from './types.js';

const EVAL_RUN_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

function sameTargetRef(a: EvalTargetRef | undefined, b: EvalTargetRef | undefined): boolean {
  return a?.kind === b?.kind && a?.id === b?.id;
}

function matchesTrialIdentity(
  existing: StoredTrialRun,
  suite: string,
  options: StartTrialRunOptions
): boolean {
  return (
    existing.trial === true &&
    existing.suite === suite &&
    existing.agentDefId === options.agentDefId &&
    sameTargetRef(existing.target, options.target) &&
    existing.baselineAgentDefId === options.pairWith &&
    sameTargetRef(existing.baselineTarget, options.pairWithTarget)
  );
}

/**
 * Starts a live trial run of trial suite `suite`: checks the options and every task it will create,
 * budgets the run's scope, stores the run, schedules its deadline and creates its tasks.
 */
export async function startTrialRun(
  rt: EvalsRuntime,
  ctx: RuntimeContext,
  suite: string,
  options: StartTrialRunOptions
): Promise<EvalRunReport> {
  const { handles, maxRepeats, costRegressionRatio, trialRole, verifyRole, trialDeadlineMs } = rt;
  if ((ctx.mode ?? 'live') !== 'live') {
    throw codedError(
      EVAL_TRIAL_LIVE_ONLY,
      `startTrialRun requires live execution mode, got "${ctx.mode}".`
    );
  }
  if (
    options.evalRunId !== undefined &&
    (typeof options.evalRunId !== 'string' || !EVAL_RUN_ID_RE.test(options.evalRunId))
  ) {
    throw new Error(`startTrialRun evalRunId must match ${EVAL_RUN_ID_RE.source}, got ${JSON.stringify(options.evalRunId)}.`);
  }
  const store = handles.storeFor(ctx);
  const suiteDoc = await store.get<StoredSuite>(SUITES, suite);
  if (!suiteDoc || resolvedSuiteKind(suiteDoc.data) !== 'trial') {
    throw codedError(
      CODE_EVAL_SUITE_NOT_TRIAL,
      `Suite "${suite}" is not a trial suite.`
    );
  }
  const cases = await listTrialCases(rt, ctx, suite);
  if (cases.length === 0) {
    throw new Error(`Trial suite "${suite}" has no cases.`);
  }
  const budget = handles.getPort<BudgetPort>(BUDGET_PORT);
  const maxCostUsd = options.limits?.maxCostUsd;
  if (!budget || typeof maxCostUsd !== 'number' || !Number.isFinite(maxCostUsd) || maxCostUsd <= 0) {
    throw codedError(
      CODE_EVAL_TRIAL_BUDGET_REQUIRED,
      'startTrialRun requires a bound budget provider and a positive finite limits.maxCostUsd.'
    );
  }
  if (
    options.limits.maxTokens !== undefined &&
    (typeof options.limits.maxTokens !== 'number' ||
      !Number.isInteger(options.limits.maxTokens) ||
      options.limits.maxTokens <= 0)
  ) {
    throw new Error(`startTrialRun limits.maxTokens must be a positive integer, got ${options.limits.maxTokens}.`);
  }
  if (
    options.limits.maxSteps !== undefined &&
    (typeof options.limits.maxSteps !== 'number' ||
      !Number.isInteger(options.limits.maxSteps) ||
      options.limits.maxSteps <= 0)
  ) {
    throw new Error(`startTrialRun limits.maxSteps must be a positive integer, got ${options.limits.maxSteps}.`);
  }
  if (
    cases.some((c) => (c.check.evidence?.length ?? 0) > 0 || trialVerifyUsesArtifactRef(c.check.verify)) &&
    !handles.getPort<ArtifactsPort>(ARTIFACTS_PORT)
  ) {
    throw codedError(
      CODE_EVAL_TRIAL_EVIDENCE_UNAVAILABLE,
      `Trial suite "${suite}" contains evidence or verification artifact checks, which require a bound artifacts provider.`
    );
  }
  if (options.pairWith === undefined && options.pairWithTarget === undefined) {
    const ratioCase = cases.find(
      (c) =>
        c.check.expect?.maxCostRatio !== undefined || c.check.expect?.maxTokenRatio !== undefined
    );
    if (ratioCase) {
      throw new Error(
        `Trial case "${ratioCase.id}" specifies maxCostRatio/maxTokenRatio, which requires pairWith or pairWithTarget.`
      );
    }
  }
  /** Validates `ref` and, when its port is bound, that the version exists; returns its logical name. */
  const verifyTargetExists = async (ref: EvalTargetRef, label: string): Promise<string | undefined> => {
    if (
      !ref ||
      typeof ref !== 'object' ||
      (ref.kind !== 'agent_def' &&
        ref.kind !== 'skill' &&
        ref.kind !== 'rule_table' &&
        ref.kind !== 'model_route' &&
        ref.kind !== 'constraint_set') ||
      typeof ref.id !== 'string' ||
      ref.id.trim().length === 0
    ) {
      throw new Error(`startTrialRun ${label} must carry a valid target kind and non-empty id.`);
    }
    const notFound = (): Error =>
      codedError(CODE_TRIAL_TARGET_NOT_FOUND, `Trial ${label} ${ref.kind} "${ref.id}" was not found.`);
    if (ref.kind === 'skill') {
      const skills = handles.getPort<SkillsPort>(SKILLS_PORT);
      if (!skills) return undefined;
      const found = await skills.getSkill(ctx, ref.id);
      if (!found) throw notFound();
      return found.name;
    }
    if (ref.kind === 'rule_table') {
      const rules = handles.getPort<RulesPort>(RULES_PORT);
      if (!rules) return undefined;
      const found = await rules.getRuleTable(ctx, ref.id);
      if (!found) throw notFound();
      return found.name;
    }
    if (ref.kind === 'model_route') {
      const router = handles.getPort<ModelRouterPort>(MODEL_ROUTER_PORT);
      if (!router?.getRouteVersion) return undefined;
      const found = await router.getRouteVersion(ctx, ref.id);
      if (!found) throw notFound();
      return found.name;
    }
    if (ref.kind === 'constraint_set') {
      const constraints = handles.getPort<ConstraintsPort>(CONSTRAINTS_PORT);
      if (!constraints) return undefined;
      const found = await constraints.getConstraintSet(ctx, ref.id);
      if (!found) throw notFound();
      return found.name;
    }
    return undefined;
  };
  const targetName = options.target !== undefined ? await verifyTargetExists(options.target, 'target') : undefined;
  if (options.pairWithTarget !== undefined) {
    // A paired baseline must be another version of the very target under trial; agent definitions
    // pair through `pairWith`, which the agent pin already carries.
    if (options.target === undefined) {
      throw new Error('startTrialRun pairWithTarget requires target.');
    }
    if (options.pairWithTarget.kind === 'agent_def') {
      throw new Error('startTrialRun pairWithTarget cannot be an agent_def; pair agent definitions with pairWith.');
    }
    if (options.pairWithTarget.kind !== options.target.kind) {
      throw new Error(
        `startTrialRun pairWithTarget kind "${options.pairWithTarget.kind}" must match target kind "${options.target.kind}".`
      );
    }
    if (options.pairWithTarget.id === options.target.id) {
      throw new Error('startTrialRun pairWithTarget must name a different version than target.');
    }
    const baselineName = await verifyTargetExists(options.pairWithTarget, 'pairWithTarget');
    if (targetName !== undefined && baselineName !== undefined && targetName !== baselineName) {
      throw new Error(
        `startTrialRun pairWithTarget "${options.pairWithTarget.id}" is a version of "${baselineName}", not of "${targetName}".`
      );
    }
  }
  const rawRepeats = options.repeats ?? 1;
  if (typeof rawRepeats !== 'number' || !Number.isFinite(rawRepeats) || rawRepeats < 1) {
    throw new Error(`startTrialRun repeats must be a positive finite number, got ${rawRepeats}.`);
  }
  const repeats = Math.min(Math.max(1, Math.floor(rawRepeats)), maxRepeats);
  const rawDeadlineMs = options.deadlineMs ?? trialDeadlineMs;
  if (typeof rawDeadlineMs !== 'number' || !Number.isFinite(rawDeadlineMs) || rawDeadlineMs < 1000) {
    throw new Error(`startTrialRun deadlineMs must be >= 1000, got ${rawDeadlineMs}.`);
  }
  const deadlineMs = Math.floor(rawDeadlineMs);
  const ratioThreshold = options.costIncreaseThresholdRatio ?? costRegressionRatio;
  if (typeof ratioThreshold !== 'number' || !Number.isFinite(ratioThreshold) || ratioThreshold < 1) {
    throw new Error(`costIncreaseThresholdRatio must be >= 1, got ${ratioThreshold}.`);
  }

  const evalRunId = options.evalRunId ?? ctx.nextId('evalrun');
  const budgetScopeId = `eval:${evalRunId}`;
  const tasks = handles.requirePort<TasksPort>(TASKS_PORT);

  const ensureScheduledAndTasksCreated = async (activeDoc: StoredTrialRun): Promise<EvalRunReport> => {
    const trialState = activeDoc._trial;
    if (!trialState) return stripTrialInternal(activeDoc);
    const activeCasesById = new Map(trialState.cases.map((c) => [c.id, c]));
    const activeScopeId = activeDoc.budgetScopeId ?? budgetScopeId;
    if (!(await budget.getScopeBudget?.(ctx, activeScopeId))) {
      await budget.setScopeBudget(ctx, activeScopeId, {
        maxCostUsd,
        ...(options.limits.maxTokens !== undefined ? { maxTokens: options.limits.maxTokens } : {}),
        ...(options.limits.maxSteps !== undefined ? { maxSteps: options.limits.maxSteps } : {}),
      });
    }
    const scheduler = handles.getPort<SchedulerPort>(SCHEDULER_PORT);
    if (scheduler) {
      const parsedDue = activeDoc.deadlineAt !== undefined ? Date.parse(activeDoc.deadlineAt) : NaN;
      const dueAtMs = Number.isFinite(parsedDue) ? parsedDue : ctx.nowMs() + deadlineMs;
      await scheduler.scheduleTimer(ctx, {
        id: trialDeadlineTimerId(activeDoc.id),
        dueAtMs,
        purpose: trialDeadlineTimerId(activeDoc.id),
      });
    }
    for (const slot of trialState.slots) {
      const trialCase = activeCasesById.get(slot.caseId);
      if (!trialCase) continue;
      try {
        await tasks.createTask(ctx, {
          id: slot.taskId,
          prompt: trialCase.input.prompt,
          ...(trialCase.input.contextItems !== undefined
            ? { contextItems: trialCase.input.contextItems }
            : {}),
          ...(trialCase.input.procedureInput !== undefined
            ? { procedureInput: trialCase.input.procedureInput }
            : {}),
          ...(trialCase.input.outputSchema !== undefined
            ? { outputSchema: trialCase.input.outputSchema }
            : {}),
          workerRole: trialCase.input.workerRole ?? trialRole,
          scopeId: activeScopeId,
          ...(slot.agentDefId !== undefined ? { agentDefId: slot.agentDefId } : {}),
          evalTrial: {
            evalRunId: activeDoc.id,
            caseId: trialCase.id,
            attempt: slot.attempt,
            ...(trialState.paired ? { arm: slot.arm } : {}),
            ...(slot.target !== undefined ? { target: slot.target } : {}),
          },
        });
      } catch (err) {
        if (!isCasConflict(err)) throw err;
      }
    }
    return stripTrialInternal(activeDoc);
  };

  if (options.evalRunId !== undefined) {
    const existingDoc = await store.get<StoredTrialRun>(RUNS, evalRunId);
    if (existingDoc) {
      if (!matchesTrialIdentity(existingDoc.data, suite, options)) {
        throw codedError(
          'EVAL_RUN_ID_CONFLICT',
          `Deterministic evalRunId "${evalRunId}" already belongs to a different trial run.`
        );
      }
      if (existingDoc.data.state !== 'running') {
        return stripTrialInternal(existingDoc.data);
      }
      // Crash-resume: re-run idempotent timer + slot task creation for any missing tasks.
      return ensureScheduledAndTasksCreated(existingDoc.data);
    }
  }

  const startedMs = ctx.nowMs();
  const startedAt = ctx.nowIso();
  const deadlineAt = new Date(startedMs + deadlineMs).toISOString();
  const paired = options.pairWith !== undefined || options.pairWithTarget !== undefined;
  const slots: TrialSlot[] = [];
  for (const trialCase of cases) {
    for (let attempt = 1; attempt <= repeats; attempt++) {
      const hasVerify = trialCase.check.verify !== undefined;
      slots.push({
        caseId: trialCase.id,
        attempt,
        arm: 'candidate',
        taskId: `trial_${stableHash([evalRunId, trialCase.id, attempt, 'candidate'])}`,
        ...(hasVerify
          ? { verifyTaskId: `trialv_${stableHash([evalRunId, trialCase.id, attempt, 'candidate'])}` }
          : {}),
        ...(options.agentDefId !== undefined ? { agentDefId: options.agentDefId } : {}),
        ...(options.target !== undefined ? { target: options.target } : {}),
      });
      if (paired) {
        slots.push({
          caseId: trialCase.id,
          attempt,
          arm: 'baseline',
          taskId: `trial_${stableHash([evalRunId, trialCase.id, attempt, 'baseline'])}`,
          ...(hasVerify
            ? { verifyTaskId: `trialv_${stableHash([evalRunId, trialCase.id, attempt, 'baseline'])}` }
            : {}),
          ...(options.pairWith !== undefined
            ? { agentDefId: options.pairWith }
            : options.agentDefId !== undefined
              ? { agentDefId: options.agentDefId }
              : {}),
          ...(options.pairWithTarget !== undefined ? { target: options.pairWithTarget } : {}),
        });
      }
    }
  }

  const casesById = new Map(cases.map((c) => [c.id, c]));
  // Validate every primary and verification task input before mutating the budget ledger or run document.
  for (const slot of slots) {
    const trialCase = casesById.get(slot.caseId)!;
    await tasks.checkCreateTask(ctx, {
      id: slot.taskId,
      prompt: trialCase.input.prompt,
      ...(trialCase.input.contextItems !== undefined ? { contextItems: trialCase.input.contextItems } : {}),
      ...(trialCase.input.procedureInput !== undefined
        ? { procedureInput: trialCase.input.procedureInput }
        : {}),
      ...(trialCase.input.outputSchema !== undefined ? { outputSchema: trialCase.input.outputSchema } : {}),
      workerRole: trialCase.input.workerRole ?? trialRole,
      scopeId: budgetScopeId,
      ...(slot.agentDefId !== undefined ? { agentDefId: slot.agentDefId } : {}),
      evalTrial: {
        evalRunId,
        caseId: trialCase.id,
        attempt: slot.attempt,
        ...(paired ? { arm: slot.arm } : {}),
        ...(slot.target !== undefined ? { target: slot.target } : {}),
      },
    });
    if (trialCase.check.verify !== undefined && slot.verifyTaskId !== undefined) {
      await tasks.checkCreateTask(ctx, {
        id: slot.verifyTaskId,
        prompt: trialCase.check.verify.prompt ?? `Verify trial case "${trialCase.name}"`,
        procedureInput: placeholderTrialVerifyInput(trialCase.check.verify.procedureInput),
        workerRole: trialCase.check.verify.workerRole ?? verifyRole,
        scopeId: budgetScopeId,
        evalTrial: {
          evalRunId,
          caseId: trialCase.id,
          attempt: slot.attempt,
          ...(paired ? { arm: slot.arm } : {}),
        },
      });
    }
  }

  await budget.setScopeBudget(ctx, budgetScopeId, {
    maxCostUsd,
    ...(options.limits.maxTokens !== undefined ? { maxTokens: options.limits.maxTokens } : {}),
    ...(options.limits.maxSteps !== undefined ? { maxSteps: options.limits.maxSteps } : {}),
  });

  const initialDoc: StoredTrialRun = {
    id: evalRunId,
    suite,
    state: 'running',
    trial: true,
    repeats,
    startedAt,
    finishedAt: startedAt,
    deadlineAt,
    budgetScopeId,
    budgetBound: false,
    ...(options.pairWith !== undefined ? { baselineAgentDefId: options.pairWith } : {}),
    ...(options.pairWithTarget !== undefined ? { baselineTarget: options.pairWithTarget } : {}),
    cases: [],
    passRate: 0,
    passAllRate: 0,
    fixed: 0,
    regressed: 0,
    ...(suiteDoc.data.heldOut === true ? { heldOut: true } : {}),
    ...(suiteDoc.data.locked === true ? { locked: true } : {}),
    ...(options.agentDefId !== undefined ? { agentDefId: options.agentDefId } : {}),
    ...(options.target !== undefined ? { target: options.target } : {}),
    _trial: {
      cases,
      slots,
      keepContent: captureAllows(captureOf(ctx), 'content'),
      ratioThreshold,
      paired,
      ...(options.maxJudgeCostUsd !== undefined ? { maxJudgeCostUsd: options.maxJudgeCostUsd } : {}),
      judgeCallsUsed: 0,
      judgeCostUsed: 0,
      maxJudgeCallCostSeen: 0,
      judgeSkippedCooldown: 0,
    },
  };

  try {
    await store.commit({
      writes: [
        {
          kind: 'put',
          collection: RUNS,
          id: evalRunId,
          data: initialDoc as unknown as Record<string, unknown>,
          expectedVersion: 0,
        },
      ],
    });
  } catch (err) {
    if (options.evalRunId !== undefined && isCasConflict(err)) {
      const raced = await store.get<StoredTrialRun>(RUNS, evalRunId);
      if (raced && matchesTrialIdentity(raced.data, suite, options)) {
        if (raced.data.state !== 'running') return stripTrialInternal(raced.data);
        return ensureScheduledAndTasksCreated(raced.data);
      }
    }
    throw err;
  }

  return ensureScheduledAndTasksCreated(initialDoc);
}
