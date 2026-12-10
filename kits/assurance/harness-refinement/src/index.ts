import { BUDGET_CONTRACT } from '@neusym/contract-budget';
import { CONSTRAINTS_CONTRACT } from '@neusym/contract-constraints';
import {
  HARNESS_REFINEMENT_CONTRACT,
  HARNESS_REFINEMENT_EVENTS,
  HARNESS_REFINEMENT_PORT,
  type HarnessRefinementPort,
} from '@neusym/contract-harness-refinement';
import { CONVERGENCE_EVENTS } from '@neusym/contract-convergence';
import { DIAGNOSTICS_CONTRACT, DIAGNOSTICS_EVENTS } from '@neusym/contract-diagnostics';
import { EVALS_CONTRACT } from '@neusym/contract-evals';
import { EXECUTOR_CONTRACT, EXECUTOR_EVENTS, EXECUTOR_POINTS } from '@neusym/contract-executor';
import { JOBS_CONTRACT, JOBS_PORT, type JobsPort } from '@neusym/contract-jobs';
import { MEMORY_CONTRACT } from '@neusym/contract-memory';
import { MODEL_CONTRACT } from '@neusym/contract-model';
import { MODEL_ROUTER_CONTRACT } from '@neusym/contract-model-router';
import { PROPOSALS_CONTRACT } from '@neusym/contract-proposals';
import { REDACTOR_CONTRACT } from '@neusym/contract-redactor';
import { RELEASES_CONTRACT, RELEASES_EVENTS } from '@neusym/contract-releases';
import { REVIEW_EVENTS } from '@neusym/contract-review';
import { RULES_CONTRACT } from '@neusym/contract-rules';
import { SKILLS_CONTRACT } from '@neusym/contract-skills';
import { TASKS_CONTRACT } from '@neusym/contract-tasks';
import { TELEMETRY_CONTRACT } from '@neusym/contract-telemetry';
import { TOOLS_CONTRACT } from '@neusym/contract-tools';
import { WORKING_STATE_CONTRACT } from '@neusym/contract-working-state';
import type { KitDefinition } from '@neusym/sdk';
import { createHarnessRefinementCollectors } from './collectors.js';
import { HARNESS_REFINEMENT_KIT, REFINE_JOB_KIND } from './constants.js';
import {
  deactivatePromptNote,
  getComponent,
  listComponents,
  purgeSessionOverlays,
  rollbackGlobal,
  rollbackSessionRefinement,
  upsertPromptNote,
} from './crud.js';
import { createHarnessRefinementEvents } from './events.js';
import { requestRefinement, runRefineJob } from './refine-job.js';
import { getStoredRefinement, listStoredNotes, listStoredRefinements } from './store.js';
import { registerHarnessRefinementTools } from './tools.js';
import type { HarnessRefinementRuntime, RefineJobPayload } from './types.js';

export { HARNESS_REFINEMENT_KIT } from './constants.js';

export const harnessRefinementKit: KitDefinition = {
  manifest: HARNESS_REFINEMENT_KIT,
  contracts: {
    ports: [
      HARNESS_REFINEMENT_CONTRACT,
      TASKS_CONTRACT,
      DIAGNOSTICS_CONTRACT,
      EXECUTOR_CONTRACT,
      JOBS_CONTRACT,
      EVALS_CONTRACT,
      SKILLS_CONTRACT,
      MEMORY_CONTRACT,
      CONSTRAINTS_CONTRACT,
      RULES_CONTRACT,
      MODEL_ROUTER_CONTRACT,
      PROPOSALS_CONTRACT,
      RELEASES_CONTRACT,
      WORKING_STATE_CONTRACT,
      TELEMETRY_CONTRACT,
      REDACTOR_CONTRACT,
      BUDGET_CONTRACT,
      MODEL_CONTRACT,
      TOOLS_CONTRACT,
    ],
    points: EXECUTOR_POINTS,
    events: [
      ...HARNESS_REFINEMENT_EVENTS,
      ...EXECUTOR_EVENTS,
      ...DIAGNOSTICS_EVENTS,
      ...CONVERGENCE_EVENTS,
      ...REVIEW_EVENTS,
      ...RELEASES_EVENTS,
    ],
  },
  create(handles, config) {
    const rt: HarnessRefinementRuntime = {
      handles,
      enableSessionOverlays: (config.enableSessionOverlays as boolean | undefined) ?? true,
      defaultNoteTtlMs: (config.defaultNoteTtlMs as number | undefined) ?? 3_600_000,
      maxNotesPerSession: (config.maxNotesPerSession as number | undefined) ?? 8,
      maxNoteChars: (config.maxNoteChars as number | undefined) ?? 1500,
      autoRefineOnDefects: (config.autoRefineOnDefects as boolean | undefined) ?? false,
      autoRefineOnStalls: (config.autoRefineOnStalls as boolean | undefined) ?? false,
      autoRefineOnRecovered: (config.autoRefineOnRecovered as boolean | undefined) ?? false,
      autoRefineOnReviewRejected: (config.autoRefineOnReviewRejected as boolean | undefined) ?? false,
      refineBudgetScope: ((config.refineBudgetScope as string | undefined) ?? 'harness-refine-budget').trim(),
      allowUnmeteredRefine: (config.allowUnmeteredRefine as boolean | undefined) ?? false,
      refineModel: ((config.refineModel as string | undefined) ?? '').trim(),
      maxRefineTokens: (config.maxRefineTokens as number | undefined) ?? 768,
      defaultGlobalPromptTarget: ((config.defaultGlobalPromptTarget as string | undefined) ?? '').trim(),
      jobs: {},
    };

    const port: HarnessRefinementPort = {
      listComponents: (ctx, filter) => listComponents(rt, ctx, filter),
      getComponent: (ctx, layer, id) => getComponent(rt, ctx, layer, id),
      listPromptNotes: (ctx, filter) => listStoredNotes(rt, ctx, filter),
      upsertPromptNote: (ctx, input) => upsertPromptNote(rt, ctx, input),
      deactivatePromptNote: (ctx, input) => deactivatePromptNote(rt, ctx, input),
      requestRefinement: (ctx, input) => requestRefinement(rt, ctx, input),
      getRefinement: (ctx, refinementId) => getStoredRefinement(rt, ctx, refinementId),
      listRefinements: (ctx, filter) => listStoredRefinements(rt, ctx, filter),
      rollbackSessionRefinement: (ctx, input) => rollbackSessionRefinement(rt, ctx, input),
      rollbackGlobal: (ctx, input) => rollbackGlobal(rt, ctx, input),
      purgeSessionOverlays: (ctx, sessionId, reason) => purgeSessionOverlays(rt, ctx, sessionId, reason),
    };

    return {
      ports: { [HARNESS_REFINEMENT_PORT]: port },
      collectors: createHarnessRefinementCollectors(rt),
      events: createHarnessRefinementEvents(rt),
      start() {
        const jobs = handles.requirePort<JobsPort>(JOBS_PORT);
        const token = jobs.registerRunner<RefineJobPayload>(REFINE_JOB_KIND, (ctx, job) =>
          runRefineJob(rt, ctx, job)
        );
        rt.jobs.deferral = { port: jobs, token };
        registerHarnessRefinementTools(rt, port);
      },
      stop() {
        const deferral = rt.jobs.deferral;
        if (deferral) deferral.port.release(deferral.token);
      },
    };
  },
};

export function createHarnessRefinementKit(): KitDefinition {
  return harnessRefinementKit;
}

export default harnessRefinementKit;
