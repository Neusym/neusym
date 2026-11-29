import { CONSTRAINTS_PORT, type ConstraintsPort } from '@nsym/contract-constraints';
import {
  CODE_EVAL_SUITE_LOCKED,
  type EvalSuiteSummary,
  type EvalTargetRef,
  type PruneRecordingsOptions,
  type PruneRecordingsResult,
  type RotateHeldOutSuiteInput,
  type RotateHeldOutSuiteResult,
} from '@nsym/contract-evals';
import { MODEL_ROUTER_PORT, type ModelRouterPort } from '@nsym/contract-model-router';
import { RULES_PORT, type RulesPort } from '@nsym/contract-rules';
import { SKILLS_PORT, type SkillsPort } from '@nsym/contract-skills';
import type { RuntimeContext } from '@nsym/sdk';
import { DAY_MS, MAX_CAS_ATTEMPTS, RECORDING_KIND, RECORDINGS, SUITE_KIND, SUITE_NAME, SUITES } from './constants.js';
import { codedError, isCasConflict, toSuiteSummary } from './helpers.js';
import { redactValue } from './recording.js';
import type { EvalsRuntime, StoredRecording, StoredSuite } from './types.js';

export async function applyShadowTargets(
  rt: EvalsRuntime,
  shadowCtx: RuntimeContext,
  targets: readonly EvalTargetRef[],
  clear = false
): Promise<void> {
  const { handles } = rt;
  for (const t of targets) {
    if (t.kind === 'agent_def') continue;
    const id = clear ? undefined : t.id;
    if (t.kind === 'skill') {
      await handles.getPort<SkillsPort>(SKILLS_PORT)?.setShadowSkillOverride?.(shadowCtx, id);
    } else if (t.kind === 'rule_table') {
      await handles.getPort<RulesPort>(RULES_PORT)?.setShadowRuleTableOverride?.(shadowCtx, id);
    } else if (t.kind === 'model_route') {
      await handles.getPort<ModelRouterPort>(MODEL_ROUTER_PORT)?.setShadowRouteOverride?.(shadowCtx, id);
    } else if (t.kind === 'constraint_set') {
      await handles.getPort<ConstraintsPort>(CONSTRAINTS_PORT)?.setShadowConstraintSetOverride?.(shadowCtx, id);
    }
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
