import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { POINT_CONTEXT_BUILD } from '@neusym/contract-executor';
import { CODE_SHADOW_SIDE_EFFECT_BLOCKED } from '@neusym/contract-releases';
import { SKILLS_PORT, type SkillsPort } from '@neusym/contract-skills';
import { TOOLS_PORT, type ToolsPort } from '@neusym/contract-tools';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import processRunnerDriver from '@neusym/driver-runner-process';
import memoryStoreDriver from '@neusym/driver-store-memory';
import toolGatewayKit from '@neusym/kit-tool-gateway';
import type { DriverDefinition } from '@neusym/sdk';
import { bootKitInIsolation, type BaseplateHarness } from '@neusym/testkit';
import skillsKit from '../src/index.js';

const printScript = (label: string) => ({
  command: process.execPath,
  args: ['-e', `process.stdout.write(${JSON.stringify(label)} + ":" + (process.env.SKILL_INPUT || ""))`],
});

async function withSkills(
  packages: readonly Record<string, unknown>[],
  body: (h: BaseplateHarness, skills: SkillsPort, tools: ToolsPort) => Promise<void>
): Promise<void> {
  const h = await bootKitInIsolation(skillsKit, {
    level: 'draft',
    driverDefinitions: new Map<string, DriverDefinition>([
      ['store', memoryStoreDriver],
      ['bus', inprocBusDriver],
      ['runner', processRunnerDriver],
    ]),
    extraKits: [toolGatewayKit],
    kitConfig: { packages },
  });
  try {
    await body(h, h.kernel.requirePort<SkillsPort>(SKILLS_PORT), h.kernel.requirePort<ToolsPort>(TOOLS_PORT));
  } finally {
    await h.stop();
  }
}

interface PlaybookContent {
  readonly id: string;
  readonly version?: number;
  readonly toolName?: string;
  readonly toolArgs?: Record<string, unknown>;
}

describe('@neusym/kit-skills tools for registered skill versions', () => {
  it('gives an active registered version with a script a runnable tool that runs its own script', () =>
    withSkills([], async (h, skills, tools) => {
      const ctx = h.kernel.createContext({ tenantId: 't1', traceId: 'tr-1', mode: 'live' });
      const v1 = await skills.registerSkill(ctx, {
        name: 'stored-only',
        workKind: 'ops',
        title: 'Stored only',
        instructions: 'Run the stored script.',
        script: printScript('stored-v1'),
      });
      await skills.setActiveSkill(ctx, { skillVersionId: v1.id });

      const items = await h.kernel.runContextPipeline(POINT_CONTEXT_BUILD, ctx, {}, []);
      const content = items[0]!.content as PlaybookContent;
      assert.ok(content.toolName !== undefined, 'the playbook names a tool');
      assert.ok(tools.getTool(content.toolName), `tool "${content.toolName}" is registered`);

      const res = await tools.invoke(ctx, {
        toolName: content.toolName,
        args: { ...(content.toolArgs ?? {}), input: 'x' },
      });
      assert.equal(res.status, 'ok');
      assert.equal((res.data as { stdout: string }).stdout, 'stored-v1:x');
    }));

  it('runs the active version\'s script, not the config one, under a config package\'s tool', () =>
    withSkills(
      [{ id: 'shared', workKind: 'ops', title: 'Shared', instructions: 'Config v0.', script: printScript('config-v0') }],
      async (h, skills, tools) => {
        const ctx = h.kernel.createContext({ tenantId: 't1', traceId: 'tr-2', mode: 'live' });
        const v1 = await skills.registerSkill(ctx, {
          name: 'shared',
          workKind: 'ops',
          title: 'Shared',
          instructions: 'Stored v1.',
          script: printScript('stored-v1'),
        });
        await skills.setActiveSkill(ctx, { skillVersionId: v1.id });

        const items = await h.kernel.runContextPipeline(POINT_CONTEXT_BUILD, ctx, {}, []);
        const content = items[0]!.content as PlaybookContent;
        assert.equal(content.toolName, 'skill.shared');
        const res = await tools.invoke(ctx, { toolName: 'skill.shared', args: { input: 'y' } });
        assert.equal(res.status, 'ok');
        assert.equal((res.data as { stdout: string }).stdout, 'stored-v1:y');

        // Another tenant without a stored version still runs the config script.
        const other = h.kernel.createContext({ tenantId: 't2', traceId: 'tr-3', mode: 'live' });
        const otherRes = await tools.invoke(other, { toolName: 'skill.shared', args: { input: 'z' } });
        assert.equal((otherRes.data as { stdout: string }).stdout, 'config-v0:z');
      }
    ));

  it('shows a shadow candidate version for its trace only, and never runs its script live in shadow mode', () =>
    withSkills([], async (h, skills, tools) => {
      const live = h.kernel.createContext({ tenantId: 't1', traceId: 'tr-live', mode: 'live' });
      const shadow = h.kernel.createContext({ tenantId: 't1', traceId: 'tr-shadow', mode: 'shadow' });
      const base = { name: 'cand', workKind: 'ops', title: 'Candidate', instructions: 'Try it.' };
      const v1 = await skills.registerSkill(live, { ...base, script: printScript('v1') });
      await skills.setActiveSkill(live, { skillVersionId: v1.id });
      const v2 = await skills.registerSkill(live, { ...base, script: printScript('v2') });
      await skills.setShadowSkillOverride!(shadow, v2.id);

      const shadowItems = await h.kernel.runContextPipeline(POINT_CONTEXT_BUILD, shadow, {}, []);
      const content = shadowItems[0]!.content as PlaybookContent;
      assert.equal(content.version, v2.version);
      const liveItems = await h.kernel.runContextPipeline(POINT_CONTEXT_BUILD, live, {}, []);
      assert.equal((liveItems[0]!.content as PlaybookContent).version, v1.version);
      const run = (ctx: typeof live) =>
        tools.invoke(ctx, { toolName: content.toolName!, args: { ...(content.toolArgs ?? {}), input: 'q' } });
      // A skill tool is a draft: outside live work the gateway refuses it unless a stage answers it
      // (an eval replay answers it from its recording), so no script runs from a shadow trace.
      const shadowRun = await run(shadow);
      assert.equal(shadowRun.status, 'error');
      assert.equal(shadowRun.code, CODE_SHADOW_SIDE_EFFECT_BLOCKED);
      assert.equal(((await run(live)).data as { stdout: string }).stdout, 'v1:q');
    }));

  it('advertises no tool for a version without a script, and its tool refuses to run an old script', () =>
    withSkills(
      [{ id: 'retired', workKind: 'ops', title: 'Retired', instructions: 'Config v0.', script: printScript('config-v0') }],
      async (h, skills, tools) => {
        const ctx = h.kernel.createContext({ tenantId: 't1', traceId: 'tr-4', mode: 'live' });
        const v1 = await skills.registerSkill(ctx, {
          name: 'retired',
          workKind: 'ops',
          title: 'Retired',
          instructions: 'No script any more.',
        });
        await skills.setActiveSkill(ctx, { skillVersionId: v1.id });

        const items = await h.kernel.runContextPipeline(POINT_CONTEXT_BUILD, ctx, {}, []);
        assert.equal((items[0]!.content as PlaybookContent).toolName, undefined);
        const res = await tools.invoke(ctx, { toolName: 'skill.retired', args: { input: 'w' } });
        assert.notEqual(res.status, 'ok');
      }
    ));
});
