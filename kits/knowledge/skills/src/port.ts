import type { SkillsPort } from '@neusym/contract-skills';
import { setShadowOverride } from './shadow.js';
import { deactivateSkill, getActiveSkill, getSkill, listActiveSkills, listSkills, registerSkill, setActiveSkill } from './store.js';
import type { SkillsRuntime } from './types.js';

export function createSkillsPort(rt: SkillsRuntime): SkillsPort {
  const port: SkillsPort = {
    registerSkill: (ctx, input) => registerSkill(rt, ctx, input),
    getSkill: (ctx, skillVersionId) => getSkill(rt, ctx, skillVersionId),
    listSkills: (ctx, name) => listSkills(rt, ctx, name),
    setActiveSkill: (ctx, input) => setActiveSkill(rt, ctx, input),
    getActiveSkill: (ctx, name) => getActiveSkill(rt, ctx, name),
    listActiveSkills: (ctx) => listActiveSkills(rt, ctx),
    deactivateSkill: (ctx, name) => deactivateSkill(rt, ctx, name),
    setShadowSkillOverride: (ctx, skillVersionId) => setShadowOverride(rt, ctx, skillVersionId),
  };
  return port;
}
