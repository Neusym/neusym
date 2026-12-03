import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { POINT_CONTEXT_BUILD } from '@neusym/contract-executor';
import { buildSkillsContractCases, SKILLS_PORT, type SkillsPort } from '@neusym/contract-skills';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import memoryStoreDriver from '@neusym/driver-store-memory';
import type { DriverDefinition } from '@neusym/sdk';
import { bootKitInIsolation } from '@neusym/testkit';
import skillsKit from '../src/index.js';

function makeDrivers(): Map<string, DriverDefinition> {
  return new Map<string, DriverDefinition>([
    ['store', memoryStoreDriver],
    ['bus', inprocBusDriver],
  ]);
}

describe('@neusym/kit-skills versioning and shadow overrides (R1-5D)', () => {
  for (const c of buildSkillsContractCases(async () => {
    const h = await bootKitInIsolation(skillsKit, { driverDefinitions: makeDrivers() });
    return {
      skills: h.kernel.requirePort<SkillsPort>(SKILLS_PORT),
      ctx: h.kernel.createContext({ tenantId: 't1', actorId: 'op' }),
      otherTenantCtx: h.kernel.createContext({ tenantId: 't2', actorId: 'op' }),
      cleanup: () => h.stop(),
    };
  })) {
    it(c.name, () => c.run());
  }

  it('merges active versioned skills into context.build and isolates shadow overrides from live traffic', async () => {
    const h = await bootKitInIsolation(skillsKit, {
      driverDefinitions: makeDrivers(),
      kitConfig: {
        packages: [
          {
            id: 'refund-playbook',
            workKind: 'billing',
            title: 'Refund Playbook',
            instructions: 'Static baseline v0 instructions.',
          },
        ],
      },
    });
    try {
      const skills = h.kernel.requirePort<SkillsPort>(SKILLS_PORT);
      const liveCtx = h.kernel.createContext({ tenantId: 't1', traceId: 'tr-1', mode: 'live' });
      const shadowCtx = h.kernel.createContext({ tenantId: 't1', traceId: 'tr-eval-1', mode: 'shadow' });

      const v1 = await skills.registerSkill(liveCtx, {
        name: 'refund-playbook',
        workKind: 'billing',
        title: 'Refund Playbook',
        instructions: 'Version 1 active instructions.',
      });
      await skills.setActiveSkill(liveCtx, { skillVersionId: v1.id });

      const v2 = await skills.registerSkill(liveCtx, {
        name: 'refund-playbook',
        workKind: 'billing',
        title: 'Refund Playbook',
        instructions: 'Version 2 candidate instructions.',
      });

      await skills.setShadowSkillOverride!(shadowCtx, v2.id);

      const liveItems = await h.kernel.runContextPipeline(POINT_CONTEXT_BUILD, liveCtx, { query: 'refund' }, []);
      const shadowItems = await h.kernel.runContextPipeline(POINT_CONTEXT_BUILD, shadowCtx, { query: 'refund' }, []);
      assert.equal((liveItems[0]!.content as { instructions: string }).instructions, 'Version 1 active instructions.');
      assert.equal((shadowItems[0]!.content as { instructions: string }).instructions, 'Version 2 candidate instructions.');

      await skills.setShadowSkillOverride!(shadowCtx, undefined);
      const afterClear = await h.kernel.runContextPipeline(POINT_CONTEXT_BUILD, shadowCtx, { query: 'refund' }, []);
      assert.equal((afterClear[0]!.content as { instructions: string }).instructions, 'Version 1 active instructions.');

      // Switching the version off serves the static baseline again; a second call has nothing to do.
      const removed = await skills.deactivateSkill!(liveCtx, 'refund-playbook');
      assert.equal(removed?.skillVersionId, v1.id);
      assert.equal(await skills.getActiveSkill(liveCtx, 'refund-playbook'), undefined);
      const afterOff = await h.kernel.runContextPipeline(POINT_CONTEXT_BUILD, liveCtx, { query: 'refund' }, []);
      assert.equal((afterOff[0]!.content as { instructions: string }).instructions, 'Static baseline v0 instructions.');
      assert.equal(await skills.deactivateSkill!(liveCtx, 'refund-playbook'), undefined);
      assert.equal((await skills.listSkills(liveCtx, 'refund-playbook')).length, 2, 'the versions stay on record');
    } finally {
      await h.stop();
    }
  });

  it('binds candidates of several skills for one trace, on every process sharing the store, and refuses a second version of one', async () => {
    const procA = await bootKitInIsolation(skillsKit, { driverDefinitions: makeDrivers() });
    const sharedStore = procA.store;
    const procB = await bootKitInIsolation(skillsKit, {
      driverDefinitions: new Map<string, DriverDefinition>([
        ['store', { ...memoryStoreDriver, create: () => sharedStore }],
        ['bus', inprocBusDriver],
      ]),
    });
    const instructionsOf = async (h: typeof procA, ctx: ReturnType<typeof procA.kernel.createContext>) =>
      new Map(
        (await h.kernel.runContextPipeline(POINT_CONTEXT_BUILD, ctx, {}, [])).map((item) => {
          const content = item.content as { title: string; instructions: string };
          return [content.title, content.instructions] as const;
        })
      );
    try {
      const skillsA = procA.kernel.requirePort<SkillsPort>(SKILLS_PORT);
      const live = procA.kernel.createContext({ tenantId: 't1', traceId: 'tr-live', mode: 'live' });
      const shadowA = procA.kernel.createContext({ tenantId: 't1', traceId: 'tr-eval-2', mode: 'shadow' });
      const register = (name: string, instructions: string) =>
        skillsA.registerSkill(live, { name, workKind: 'ops', title: name, instructions });
      const refundV1 = await register('refund', 'refund v1');
      const triageV1 = await register('triage', 'triage v1');
      await skillsA.setActiveSkill(live, { skillVersionId: refundV1.id });
      await skillsA.setActiveSkill(live, { skillVersionId: triageV1.id });
      const refundV2 = await register('refund', 'refund v2');
      const triageV2 = await register('triage', 'triage v2');

      // A bundle with two skills: the second does not replace the first.
      await skillsA.setShadowSkillOverride!(shadowA, refundV2.id);
      await skillsA.setShadowSkillOverride!(shadowA, triageV2.id);
      await skillsA.setShadowSkillOverride!(shadowA, triageV2.id);
      assert.deepEqual(Object.fromEntries(await instructionsOf(procA, shadowA)), { refund: 'refund v2', triage: 'triage v2' });

      // Another process running work under the same trace sees the same candidates.
      const shadowB = procB.kernel.createContext({ tenantId: 't1', traceId: 'tr-eval-2', mode: 'shadow' });
      assert.deepEqual(Object.fromEntries(await instructionsOf(procB, shadowB)), { refund: 'refund v2', triage: 'triage v2' });
      // Live work, another trace and another tenant do not.
      const otherTrace = procB.kernel.createContext({ tenantId: 't1', traceId: 'tr-eval-3', mode: 'shadow' });
      assert.deepEqual(Object.fromEntries(await instructionsOf(procB, otherTrace)), { refund: 'refund v1', triage: 'triage v1' });
      assert.deepEqual(Object.fromEntries(await instructionsOf(procA, live)), { refund: 'refund v1', triage: 'triage v1' });
      const otherTenant = procB.kernel.createContext({ tenantId: 't2', traceId: 'tr-eval-2', mode: 'shadow' });
      assert.equal((await instructionsOf(procB, otherTenant)).size, 0);

      // Two versions of one skill for one trace, or a version that does not exist, are refused.
      await assert.rejects(skillsA.setShadowSkillOverride!(shadowA, refundV1.id), { code: 'SHADOW_OVERRIDE_CONFLICT' });
      await assert.rejects(skillsA.setShadowSkillOverride!(shadowA, 'no-such-version'), { code: 'TRIAL_TARGET_NOT_FOUND' });

      // Clearing on one process clears them for all.
      await procB.kernel.requirePort<SkillsPort>(SKILLS_PORT).setShadowSkillOverride!(shadowB, undefined);
      assert.deepEqual(Object.fromEntries(await instructionsOf(procA, shadowA)), { refund: 'refund v1', triage: 'triage v1' });
      assert.equal((await sharedStore.query('t1', 'skill_packages', { index: 'by_kind', values: ['shadow'] })).length, 0);

      // Overrides a stopped run never cleared are swept once they are a day old.
      await skillsA.setShadowSkillOverride!(shadowA, refundV2.id);
      procA.clock.advance(86_400_000);
      const next = procA.kernel.createContext({ tenantId: 't1', traceId: 'tr-eval-4', mode: 'shadow' });
      await skillsA.setShadowSkillOverride!(next, refundV2.id);
      const left = await sharedStore.query('t1', 'skill_packages', { index: 'by_kind', values: ['shadow'] });
      assert.deepEqual(left.map((d) => d.id), ['__shadow__:tr-eval-4']);
    } finally {
      await procB.stop();
      await procA.stop();
    }
  });
});
