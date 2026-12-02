import type { SkillsPort } from '@neusym/contract-skills';
import { shadowKey } from './helpers.js';
import { deactivateSkill, getActiveSkill, getSkill, listActiveSkills, listSkills, registerSkill, setActiveSkill } from './store.js';
import type { SkillsRuntime } from './types.js';

export function createSkillsPort(rt: SkillsRuntime): SkillsPort {
  const { shadowOverrides } = rt;
  const port: SkillsPort = {
    registerSkill: (ctx, input) => registerSkill(rt, ctx, input),
    getSkill: (ctx, skillVersionId) => getSkill(rt, ctx, skillVersionId),
    listSkills: (ctx, name) => listSkills(rt, ctx, name),
    setActiveSkill: (ctx, input) => setActiveSkill(rt, ctx, input),
    getActiveSkill: (ctx, name) => getActiveSkill(rt, ctx, name),
    listActiveSkills: (ctx) => listActiveSkills(rt, ctx),
    deactivateSkill: (ctx, name) => deactivateSkill(rt, ctx, name),
    async setShadowSkillOverride(ctx, skillVersionId) {
      const key = shadowKey(ctx);
      if (skillVersionId === undefined) {
        shadowOverrides.delete(key);
      } else {
        shadowOverrides.set(key, skillVersionId);
      }
    },
  };
  return port;
}
