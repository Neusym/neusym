import type { ConstraintsPort } from '@neusym/contract-constraints';
import { CODE_TRIAL_TARGET_NOT_FOUND } from '@neusym/contract-tasks';
import { bindShadowCandidate } from './shadow.js';
import {
  deactivateConstraintSet,
  getActiveConstraintSet,
  getConstraintSet,
  listActiveConstraintSets,
  listConstraintSets,
  registerConstraintSet,
  resolveMatchingConstraints,
  setActiveConstraintSet,
} from './store.js';
import type { ConstraintsRuntime } from './types.js';

export function createConstraintsPort(rt: ConstraintsRuntime): ConstraintsPort {
  const port: ConstraintsPort = {
    registerConstraintSet: (ctx, input) => registerConstraintSet(rt, ctx, input),
    getConstraintSet: (ctx, versionId) => getConstraintSet(rt, ctx, versionId),
    listConstraintSets: (ctx, name) => listConstraintSets(rt, ctx, name),
    setActiveConstraintSet: (ctx, input) => setActiveConstraintSet(rt, ctx, input),
    getActiveConstraintSet: (ctx, name) => getActiveConstraintSet(rt, ctx, name),
    listActiveConstraintSets: (ctx) => listActiveConstraintSets(rt, ctx),
    deactivateConstraintSet: (ctx, name) => deactivateConstraintSet(rt, ctx, name),
    resolveMatchingConstraints: (ctx, scope) => resolveMatchingConstraints(rt, ctx, scope),
    async setShadowConstraintSetOverride(ctx, versionId) {
      const cand = versionId === undefined ? undefined : await getConstraintSet(rt, ctx, versionId);
      // An unknown version would replay the active set under the candidate's name.
      if (versionId !== undefined && !cand) {
        throw Object.assign(new Error(`Shadow candidate constraint_set "${versionId}" was not found.`), {
          code: CODE_TRIAL_TARGET_NOT_FOUND,
          retryable: false,
        });
      }
      await bindShadowCandidate(rt, ctx, cand);
    },
  };
  return port;
}
