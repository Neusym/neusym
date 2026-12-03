import { CONSTRAINTS_PORT, type ConstraintsPort } from '@neusym/contract-constraints';
import {
  CODE_EVAL_SUITE_LOCKED,
  CODE_EVAL_TARGET_UNSUPPORTED,
  type EvalSuiteSummary,
  type EvalTargetRef,
  type PruneRecordingsOptions,
  type PruneRecordingsResult,
  type RotateHeldOutSuiteInput,
  type RotateHeldOutSuiteResult,
} from '@neusym/contract-evals';
import { MODEL_ROUTER_PORT, type ModelRouterPort } from '@neusym/contract-model-router';
import { RULES_PORT, type RulesPort } from '@neusym/contract-rules';
import { SKILLS_PORT, type SkillsPort } from '@neusym/contract-skills';
import type { RuntimeContext } from '@neusym/sdk';
import { DAY_MS, MAX_CAS_ATTEMPTS, RECORDING_KIND, RECORDINGS, SUITE_KIND, SUITE_NAME, SUITES } from './constants.js';
import { codedError, isCasConflict, toSuiteSummary } from './helpers.js';
import { redactValue } from './recording.js';
import type { EvalsRuntime, StoredRecording, StoredSuite } from './types.js';

type ShadowOverride = (ctx: RuntimeContext, id: string | undefined) => Promise<void>;

/** The bound provider's per-trace shadow override for a target kind, or undefined when there is none. */
function shadowOverrideFor(rt: EvalsRuntime, kind: EvalTargetRef['kind']): ShadowOverride | undefined {
  const { handles } = rt;
  if (kind === 'skill') {
    const skills = handles.getPort<SkillsPort>(SKILLS_PORT);
    return skills?.setShadowSkillOverride?.bind(skills);
  }
  if (kind === 'rule_table') {
    const rules = handles.getPort<RulesPort>(RULES_PORT);
    return rules?.setShadowRuleTableOverride?.bind(rules);
  }
  if (kind === 'model_route') {
    const router = handles.getPort<ModelRouterPort>(MODEL_ROUTER_PORT);
    return router?.setShadowRouteOverride?.bind(router);
  }
  if (kind === 'constraint_set') {
    const constraints = handles.getPort<ConstraintsPort>(CONSTRAINTS_PORT);
    return constraints?.setShadowConstraintSetOverride?.bind(constraints);
  }
  return undefined;
}

/**
 * Refuses (`EVAL_TARGET_UNSUPPORTED`) any non-agent target no bound provider can apply to a shadow
 * replay. Checked before anything runs: a suite replayed without the candidate would report the
 * baseline under the candidate's name, and a release gate would take it as the candidate's evidence.
 */
export function assertShadowTargetsSupported(rt: EvalsRuntime, targets: readonly EvalTargetRef[]): void {
  for (const t of targets) {
    if (t.kind === 'agent_def' || shadowOverrideFor(rt, t.kind) !== undefined) continue;
    throw codedError(
      CODE_EVAL_TARGET_UNSUPPORTED,
      `No bound provider can apply ${t.kind} "${t.id}" to a shadow replay (its port is not bound or has no shadow override), so the suite is not run.`
    );
  }
}

/**
 * Binds every non-agent target for the shadow trace, each beside the others (a provider keeps one
 * candidate per name, so two targets of one kind both apply), or clears them (`clear`). Clearing
 * ends every binding of the trace for a kind, so it runs once per kind; every kind is cleared even
 * when one fails, and the first failure is thrown after.
 */
export async function applyShadowTargets(
  rt: EvalsRuntime,
  shadowCtx: RuntimeContext,
  targets: readonly EvalTargetRef[],
  clear = false
): Promise<void> {
  if (clear) {
    let failed = false;
    let firstError: unknown;
    for (const kind of new Set(targets.map((t) => t.kind))) {
      const override = kind === 'agent_def' ? undefined : shadowOverrideFor(rt, kind);
      if (!override) continue;
      try {
        await override(shadowCtx, undefined);
      } catch (err) {
        if (!failed) firstError = err;
        failed = true;
      }
    }
    if (failed) throw firstError;
    return;
  }
  for (const t of targets) {
    if (t.kind === 'agent_def') continue;
    const override = shadowOverrideFor(rt, t.kind);
    if (!override) assertShadowTargetsSupported(rt, [t]);
    await override!(shadowCtx, t.id);
  }
}

export async function rotateHeldOutSuite(
  rt: EvalsRuntime,
  ctx: RuntimeContext,
  input: RotateHeldOutSuiteInput
): Promise<RotateHeldOutSuiteResult> {
  const prevName = input?.previousSuite;
  const nextName = input?.newSuite;
  if (typeof prevName !== 'string' || !SUITE_NAME.test(prevName)) {
    throw new Error(`previousSuite "${String(prevName)}" must match ${SUITE_NAME}.`);
  }
  if (typeof nextName !== 'string' || !SUITE_NAME.test(nextName)) {
    throw new Error(`newSuite "${String(nextName)}" must match ${SUITE_NAME}.`);
  }
  if (prevName === nextName) {
    throw new Error('rotateHeldOutSuite requires distinct previousSuite and newSuite names.');
  }
  const lockPrevious = input.lock !== false;
  const store = rt.handles.storeFor(ctx);

  for (let attempt = 1; ; attempt++) {
    const [prevDoc, nextDoc] = await Promise.all([
      store.get<StoredSuite>(SUITES, prevName),
      store.get<StoredSuite>(SUITES, nextName),
    ]);
    if (!prevDoc || prevDoc.data.heldOut !== true) {
      throw codedError(
        'EVAL_SUITE_NOT_HELD_OUT',
        `Suite "${prevName}" must exist and be marked heldOut before rotation.`
      );
    }
    if (nextDoc && nextDoc.data.heldOut !== true && nextDoc.data.cases > 0) {
      throw codedError(
        'SUITE_NOT_EMPTY',
        `Suite "${nextName}" already has ${nextDoc.data.cases} non-held-out case(s) and cannot become held-out.`
      );
    }
    if (nextDoc?.data.locked === true && input.description !== undefined && input.description !== nextDoc.data.description) {
      throw codedError(CODE_EVAL_SUITE_LOCKED, `Suite "${nextName}" is already locked and cannot be modified.`);
    }

    const updatedPrev: StoredSuite = {
      ...prevDoc.data,
      heldOut: true,
      ...(lockPrevious || prevDoc.data.locked === true ? { locked: true } : {}),
    };

    const currentNext: StoredSuite = nextDoc?.data ?? {
      kind: SUITE_KIND,
      ...(prevDoc.data.suiteKind !== undefined ? { suiteKind: prevDoc.data.suiteKind } : {}),
      suite: nextName,
      cases: 0,
      baselinePassed: 0,
      createdAt: ctx.nowIso(),
    };
    const updatedNext: StoredSuite = {
      ...currentNext,
      heldOut: true,
      ...((input.lock === true && currentNext.cases > 0) || currentNext.locked === true ? { locked: true } : {}),
      ...(input.description !== undefined && currentNext.locked !== true
        ? { description: redactValue(rt, ctx, input.description) }
        : {}),
    };

    try {
      await store.commit({
        writes: [
          {
            kind: 'put',
            collection: SUITES,
            id: prevName,
            data: updatedPrev as unknown as Record<string, unknown>,
            expectedVersion: prevDoc.version,
          },
          {
            kind: 'put',
            collection: SUITES,
            id: nextName,
            data: updatedNext as unknown as Record<string, unknown>,
            expectedVersion: nextDoc?.version ?? 0,
          },
        ],
      });
      return {
        previous: toSuiteSummary(updatedPrev),
        active: toSuiteSummary(updatedNext),
      };
    } catch (err) {
      if (!isCasConflict(err) || attempt >= MAX_CAS_ATTEMPTS) throw err;
    }
  }
}

export async function pruneRecordings(
  rt: EvalsRuntime,
  ctx: RuntimeContext,
  options: PruneRecordingsOptions = {}
): Promise<PruneRecordingsResult> {
  if (options.beforeIso !== undefined && options.olderThanDays !== undefined) {
    throw new Error('pruneRecordings accepts either olderThanDays or beforeIso, not both.');
  }
  let before: string;
  if (options.beforeIso !== undefined) {
    const parsed = Date.parse(options.beforeIso);
    if (!Number.isFinite(parsed)) throw new Error(`Invalid beforeIso timestamp: "${options.beforeIso}".`);
    before = new Date(parsed).toISOString();
  } else {
    const days = options.olderThanDays ?? rt.recordingRetentionDays;
    if (!Number.isFinite(days) || days < 0) throw new Error(`olderThanDays must be a non-negative number, got ${days}.`);
    before = new Date(ctx.nowMs() - days * DAY_MS).toISOString();
  }
  const store = rt.handles.storeFor(ctx);
  const docs = await store.query<StoredRecording>(RECORDINGS, { index: 'by_kind', values: [RECORDING_KIND] });
  let removed = 0;
  for (const doc of docs) {
    if ((doc.data.updatedAt ?? '') >= before) continue;
    try {
      await store.commit({ writes: [{ kind: 'delete', collection: RECORDINGS, id: doc.id, expectedVersion: doc.version }] });
      removed++;
    } catch (err) {
      if (!isCasConflict(err)) throw err;
    }
  }
  return { removed, kept: docs.length - removed, before };
}
