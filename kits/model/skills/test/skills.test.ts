import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { POINT_CONTEXT_BUILD } from '@nsym/contract-executor';
import { TOOLS_PORT, type ToolsPort } from '@nsym/contract-tools';
import inprocBusEngine from '@nsym/engine-bus-inproc';
import processRunnerEngine from '@nsym/engine-runner-process';
import memoryStoreEngine from '@nsym/engine-store-memory';
import toolGatewayKit from '@nsym/kit-tool-gateway';
import type { EngineDefinition } from '@nsym/sdk';
import { bootKitInIsolation } from '@nsym/testkit';
import skillsKit from '../src/index.js';

describe('@nsym/kit-skills (standalone isolation)', () => {
  it('injects trusted skill playbooks on context.build and refuses skill scripts without runner@1', async () => {
    // 1. Skill scripts without runner@1 are refused by default
    await assert.rejects(
      () =>
        bootKitInIsolation(skillsKit, {
          level: 'review',
          engineDefinitions: new Map<string, EngineDefinition>([
            ['store', memoryStoreEngine],
            ['bus', inprocBusEngine],
          ]),
          kitConfig: {
            packages: [
              {
                id: 'lint',
                workKind: 'qa',
                title: 'Lint check',
                instructions: 'Run lint.',
                script: { command: process.execPath, args: ['-e', 'console.log("ok")'] },
              },
            ],
          },
        }),
      /require runner@1/i
    );

    // 2. With runner@1 + tool-gateway: playbook is collected and isolated skill tool executes cleanly
    const h = await bootKitInIsolation(skillsKit, {
      level: 'draft',
      engineDefinitions: new Map<string, EngineDefinition>([
        ['store', memoryStoreEngine],
        ['bus', inprocBusEngine],
        ['runner', processRunnerEngine],
      ]),
      extraKits: [toolGatewayKit],
      kitConfig: {
        packages: [
          {
            id: 'summarize-metrics',
            workKind: 'analytics',
            title: 'Metrics Playbook',
            instructions: 'Always check P95 latency first.',
            script: {
              command: process.execPath,
              args: ['-e', 'process.stdout.write("skill:" + (process.env.SKILL_INPUT || ""))'],
            },
          },
        ],
      },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a' });
      const items = await h.kernel.runContextPipeline(POINT_CONTEXT_BUILD, ctx, {}, []);
      assert.equal(items.length, 1);
      assert.equal(items[0]?.kind, 'skill_playbook');
      assert.equal(items[0]?.tainted, false);

      const tools = h.kernel.requirePort<ToolsPort>(TOOLS_PORT);
      const res = await tools.invoke(ctx, {
        toolName: 'skill.summarize-metrics',
        args: { input: 'p95=42ms' },
      });
      assert.equal(res.status, 'ok');
      assert.equal(res.data?.stdout, 'skill:p95=42ms');
    } finally {
      await h.stop();
    }
  });
});
