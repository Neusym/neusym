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
});
