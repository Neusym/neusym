import { ARTIFACTS_PORT, type ArtifactsPort } from '@neusym/contract-artifacts';
import {
  CODE_EVAL_SUITE_HELD_OUT_IMMUTABLE,
  CODE_EVAL_SUITE_IS_TRIAL,
  CODE_EVAL_SUITE_LOCKED,
  CODE_EVAL_SUITE_NOT_TRIAL,
  CODE_EVAL_TRIAL_EVIDENCE_UNAVAILABLE,
  EVAL_CAPTURE_NOT_ALLOWED,
  type ConfigureSuiteInput,
  type CreateTrialCaseInput,
  type EvalSuiteSummary,
  type TrialCase,
} from '@neusym/contract-evals';
import { REDACTOR_PORT, type RedactorPort } from '@neusym/contract-redactor';
import { WORKER_ROLE_RE } from '@neusym/contract-tasks';
import { captureAllows, captureOf, type RuntimeContext } from '@neusym/sdk';
import { MAX_CAS_ATTEMPTS, SUITE_KIND, SUITE_NAME, SUITES, TRIAL_CASES } from './constants.js';
import { codedError, isCasConflict, resolvedSuiteKind, toSuiteSummary } from './helpers.js';
import { redactValue } from './recording.js';
import { trialVerifyUsesArtifactRef, validateEvidenceFieldChecks, validateTrialVerifySpec } from './trials.js';
import type { EvalsRuntime, StoredSuite } from './types.js';

/** Checks, redacts and stores a new case of trial suite `suite`, creating the suite if needed. */
export async function createTrialCase(
  rt: EvalsRuntime,
  ctx: RuntimeContext,
  suite: string,
  input: CreateTrialCaseInput
): Promise<TrialCase> {
  const { handles } = rt;
  if (!SUITE_NAME.test(suite)) {
    throw new Error(`Suite name "${suite}" must be 1-64 letters, digits, ".", "_" or "-".`);
  }
  if (!captureAllows(captureOf(ctx), 'content')) {
    throw codedError(
      EVAL_CAPTURE_NOT_ALLOWED,
      `Trial case in suite "${suite}" may not be created: capture is "${captureOf(ctx)}", and cases keep prompts and expectations (content).`
    );
  }
  if (typeof input.name !== 'string' || input.name.trim().length === 0 || input.name.length > 200) {
    throw new Error('Trial case name must be a non-empty string up to 200 characters.');
  }
  if (!input.input || typeof input.input.prompt !== 'string' || input.input.prompt.trim().length === 0) {
    throw new Error('Trial case input.prompt must be a non-empty string.');
  }
  if (
    input.input.workerRole !== undefined &&
    (typeof input.input.workerRole !== 'string' || !WORKER_ROLE_RE.test(input.input.workerRole))
  ) {
    throw new Error(`Trial case input.workerRole must match ${WORKER_ROLE_RE.source}.`);
  }
  if (
    !input.check ||
    (input.check.expect === undefined &&
      (!input.check.evidence || input.check.evidence.length === 0) &&
      input.check.verify === undefined)
  ) {
    throw new Error('Trial case check must include at least one of expect, evidence, or verify.');
  }
  const validatedVerify =
    input.check.verify !== undefined ? validateTrialVerifySpec(input.check.verify) : undefined;
  if (input.check.evidence !== undefined && input.check.evidence.length > 0) {
    validateEvidenceFieldChecks(input.check.evidence);
    if (!handles.getPort<ArtifactsPort>(ARTIFACTS_PORT)) {
      throw codedError(
        CODE_EVAL_TRIAL_EVIDENCE_UNAVAILABLE,
        'Trial case with evidence checks requires an artifacts provider to be bound.'
      );
    }
  }
  if (trialVerifyUsesArtifactRef(validatedVerify) && !handles.getPort<ArtifactsPort>(ARTIFACTS_PORT)) {
    throw codedError(
      CODE_EVAL_TRIAL_EVIDENCE_UNAVAILABLE,
      'Trial case with check.verify artifact references requires an artifacts provider to be bound.'
    );
  }
  if (input.sourceRunId !== undefined && (typeof input.sourceRunId !== 'string' || input.sourceRunId.trim().length === 0)) {
    throw new Error('Trial case sourceRunId must be a non-empty string when provided.');
  }
  const sourceRunId = input.sourceRunId?.trim();
  await handles.getPort<RedactorPort>(REDACTOR_PORT)?.warmTenant(ctx);
  const redactedInput: TrialCase['input'] = {
    prompt: redactValue(rt, ctx, input.input.prompt),
    ...(input.input.contextItems !== undefined
      ? { contextItems: redactValue(rt, ctx, input.input.contextItems) }
      : {}),
    ...(input.input.procedureInput !== undefined
      ? { procedureInput: redactValue(rt, ctx, input.input.procedureInput) }
      : {}),
    ...(input.input.outputSchema !== undefined ? { outputSchema: input.input.outputSchema } : {}),
    ...(input.input.workerRole !== undefined ? { workerRole: input.input.workerRole } : {}),
  };
  const redactedCheck: TrialCase['check'] = {
    ...(input.check.expect !== undefined ? { expect: redactValue(rt, ctx, input.check.expect) } : {}),
    ...(input.check.evidence !== undefined && input.check.evidence.length > 0
      ? { evidence: input.check.evidence.map((c) => ({ path: c.path, equals: c.equals })) }
      : {}),
    ...(validatedVerify !== undefined
      ? {
          verify: {
            ...(validatedVerify.prompt !== undefined ? { prompt: redactValue(rt, ctx, validatedVerify.prompt) } : {}),
            ...(validatedVerify.workerRole !== undefined ? { workerRole: validatedVerify.workerRole } : {}),
            procedureInput: redactValue(rt, ctx, validatedVerify.procedureInput),
          },
        }
      : {}),
  };
  const redactedName = redactValue(rt, ctx, input.name.trim());
  const store = handles.storeFor(ctx);
  for (let attempt = 1; ; attempt++) {
    const suiteDoc = await store.get<StoredSuite>(SUITES, suite);
    if (suiteDoc && resolvedSuiteKind(suiteDoc.data) !== 'trial') {
      throw codedError(
        CODE_EVAL_SUITE_NOT_TRIAL,
        `Suite "${suite}" is a replay suite and cannot hold trial cases.`
      );
    }
    if (suiteDoc?.data.locked === true) {
      throw codedError(
        CODE_EVAL_SUITE_LOCKED,
        `Suite "${suite}" is locked and cannot accept new trial cases.`
      );
    }
    const current: StoredSuite = suiteDoc?.data ?? {
      kind: SUITE_KIND,
      suiteKind: 'trial',
      suite,
      cases: 0,
      baselinePassed: 0,
      createdAt: ctx.nowIso(),
    };
    const seq = current.cases + 1;
    const id = `tcase:${suite}:${seq}`;
    const trialCase: TrialCase = {
      id,
      suite,
      seq,
      name: redactedName,
      input: redactedInput,
      check: redactedCheck,
      ...(sourceRunId !== undefined ? { sourceRunId } : {}),
      createdAt: ctx.nowIso(),
      ...(ctx.actorId !== undefined ? { createdBy: ctx.actorId } : {}),
    };
    const nextSuite: StoredSuite = { ...current, cases: seq };
    try {
      await store.commit({
        writes: [
          {
            kind: 'put',
            collection: TRIAL_CASES,
            id,
            data: trialCase as unknown as Record<string, unknown>,
            expectedVersion: 0,
          },
          {
            kind: 'put',
            collection: SUITES,
            id: suite,
            data: nextSuite as unknown as Record<string, unknown>,
            expectedVersion: suiteDoc?.version ?? 0,
          },
        ],
      });
      return trialCase;
    } catch (err) {
      if (!isCasConflict(err) || attempt >= MAX_CAS_ATTEMPTS) throw err;
    }
  }
}

/** Creates suite `suite` or changes its kind, held-out and locked flags (each one way) or description. */
export async function configureSuite(
  rt: EvalsRuntime,
  ctx: RuntimeContext,
  suite: string,
  input: ConfigureSuiteInput
): Promise<EvalSuiteSummary> {
  const { handles } = rt;
  if (!SUITE_NAME.test(suite)) {
    throw new Error(`Suite name "${suite}" must be 1-64 letters, digits, ".", "_" or "-".`);
  }
  if (input.kind !== undefined && input.kind !== 'replay' && input.kind !== 'trial') {
    throw new Error(`Suite kind must be "replay" or "trial", got "${String(input.kind)}".`);
  }
  const store = handles.storeFor(ctx);
  for (let attempt = 1; ; attempt++) {
    const suiteDoc = await store.get<StoredSuite>(SUITES, suite);
    if (suiteDoc && input.kind !== undefined && resolvedSuiteKind(suiteDoc.data) !== input.kind) {
      const existingKind = resolvedSuiteKind(suiteDoc.data);
      throw codedError(
        existingKind === 'trial' ? CODE_EVAL_SUITE_IS_TRIAL : CODE_EVAL_SUITE_NOT_TRIAL,
        `Suite "${suite}" is already a "${existingKind}" suite and cannot be changed to "${input.kind}".`
      );
    }
    const current: StoredSuite = suiteDoc?.data ?? {
      kind: SUITE_KIND,
      ...(input.kind !== undefined ? { suiteKind: input.kind } : {}),
      suite,
      cases: 0,
      baselinePassed: 0,
      createdAt: ctx.nowIso(),
    };
    // One-way heldOut: a held-out gating suite can never be flipped back to non-held-out.
    if (current.heldOut === true && input.heldOut === false) {
      throw codedError(
        CODE_EVAL_SUITE_HELD_OUT_IMMUTABLE,
        `Suite "${suite}" is held-out and cannot be unmarked as non-held-out.`
      );
    }
    // One-way locked: a locked suite cannot be unlocked or modified.
    if (current.locked === true) {
      if (input.locked === false) {
        throw codedError(
          CODE_EVAL_SUITE_LOCKED,
          `Suite "${suite}" is locked and cannot be unlocked; create a new versioned suite to refresh benchmarks.`
        );
      }
      const nextDesc = input.description !== undefined ? redactValue(rt, ctx, input.description) : undefined;
      if (
        (input.heldOut !== undefined && input.heldOut !== (current.heldOut === true)) ||
        (nextDesc !== undefined && nextDesc !== current.description)
      ) {
        throw codedError(
          CODE_EVAL_SUITE_LOCKED,
          `Suite "${suite}" is locked and cannot be modified.`
        );
      }
    }
    // review #89: a held-out suite holds only cases chosen for it; one that already has cases
    // (auto-captured from production feedback, say) cannot become held-out.
    if (input.heldOut === true && current.heldOut !== true && current.cases > 0) {
      throw Object.assign(
        new Error(
          `Suite "${suite}" already has ${current.cases} case(s) and cannot become held-out; create a new held-out suite.`
        ),
        { code: 'SUITE_NOT_EMPTY' }
      );
    }
    const next: StoredSuite = {
      ...current,
      ...(input.heldOut !== undefined ? { heldOut: input.heldOut } : {}),
      ...(input.locked === true || current.locked === true ? { locked: true } : {}),
      ...(input.description !== undefined ? { description: redactValue(rt, ctx, input.description) } : {}),
    };
    try {
      await store.commit({
        writes: [
          {
            kind: 'put',
            collection: SUITES,
            id: suite,
            data: next as unknown as Record<string, unknown>,
            expectedVersion: suiteDoc?.version ?? 0,
          },
        ],
      });
      return toSuiteSummary(next);
    } catch (err) {
      if (!isCasConflict(err) || attempt >= MAX_CAS_ATTEMPTS) throw err;
    }
  }
}
