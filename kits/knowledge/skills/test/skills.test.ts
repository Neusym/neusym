import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { POINT_CONTEXT_BUILD } from '@neusym/contract-executor';
import { TOOLS_PORT, type ToolsPort } from '@neusym/contract-tools';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import processRunnerDriver from '@neusym/driver-runner-process';
import memoryStoreDriver from '@neusym/driver-store-memory';
import toolGatewayKit from '@neusym/kit-tool-gateway';
import type { DriverDefinition } from '@neusym/sdk';
import { bootKitInIsolation } from '@neusym/testkit';
import skillsKit from '../src/index.js';

describe('@neusym/kit-skills (standalone isolation)', () => {
  it('injects trusted skill playbooks on context.build and refuses skill scripts without runner@1', async () => {
    // 1. Skill scripts without runner@1 are refused by default
    await assert.rejects(
      () =>
        bootKitInIsolation(skillsKit, {
          level: 'review',
          driverDefinitions: new Map<string, DriverDefinition>([
            ['store', memoryStoreDriver],
            ['bus', inprocBusDriver],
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
      driverDefinitions: new Map<string, DriverDefinition>([
        ['store', memoryStoreDriver],
        ['bus', inprocBusDriver],
        ['runner', processRunnerDriver],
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

  it('filters triggered skill playbooks by ContextBuildInput.query and parses YAML block-list triggers', async () => {
    const ndaMd = `---
id: nda-review
workKind: legal
title: NDA Playbook
triggers:
  - nda
  - confidentiality
---
Verify mutual confidentiality exceptions and survival term.
`;
    const taxMd = `---
id: vat-check
workKind: finance
title: VAT Playbook
triggers:
  - vat
  - invoice
---
Verify EU VAT reverse-charge wording.
`;
    const h = await bootKitInIsolation(skillsKit, {
      level: 'review',
      driverDefinitions: new Map<string, DriverDefinition>([
        ['store', memoryStoreDriver],
        ['bus', inprocBusDriver],
      ]),
      kitConfig: {
        packages: [
          {
            id: 'always-on',
            workKind: 'general',
            title: 'General Citation Standard',
            instructions: 'Cite source document sections.',
          },
        ],
        markdownPackages: [ndaMd, taxMd],
      },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a' });
      // Matching query injects only always-on + matching triggered skill
      const ndaItems = await h.kernel.runContextPipeline(
        POINT_CONTEXT_BUILD,
        ctx,
        { query: 'Review this mutual NDA before signature' },
        []
      );
      assert.deepEqual(
        ndaItems.map((i) => i.id),
        ['skill:always-on', 'skill:nda-review']
      );

      // Unrelated query injects only untriggered skills
      const otherItems = await h.kernel.runContextPipeline(
        POINT_CONTEXT_BUILD,
        ctx,
        { query: 'Schedule quarterly board meeting' },
        []
      );
      assert.deepEqual(
        otherItems.map((i) => i.id),
        ['skill:always-on']
      );

      // Absent query keeps all skills active (backwards-compatible default)
      const allItems = await h.kernel.runContextPipeline(POINT_CONTEXT_BUILD, ctx, {}, []);
      assert.equal(allItems.length, 3);
    } finally {
      await h.stop();
    }
  });
});
