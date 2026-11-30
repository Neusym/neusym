import type { ConstraintsPort } from '@neusym/contract-constraints';
import { shadowKey } from './helpers.js';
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
  const { shadowOverrides } = rt;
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
      const key = shadowKey(ctx);
      if (versionId === undefined) {
        shadowOverrides.delete(key);
      } else {
        shadowOverrides.set(key, versionId);
      }
    },
  };
  return port;
}
