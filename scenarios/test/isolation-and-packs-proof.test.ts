import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { BLOBS_PORT, type BlobsDriver } from '@neusym/contract-blobs';
import { GRANTS_PORT, type GrantsPort } from '@neusym/contract-grants';
import { PLATFORM_LEVEL_POLICY, PLATFORM_LEVEL_RULES } from '@neusym/contract-levels';
import { SECRETS_PORT, type SecretsPort } from '@neusym/contract-secrets';
import { TASKS_PORT, type TasksPort } from '@neusym/contract-tasks';
import { TOOLS_PORT, type ToolDefinition, type ToolsPort } from '@neusym/contract-tools';
import memoryBlobsDriver from '@neusym/driver-blobs-memory';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import scriptedModelDriver from '@neusym/driver-model-scripted';
import cliNotifierDriver from '@neusym/driver-notifier-cli';
import dockerRunnerDriver from '@neusym/driver-runner-docker';
import processRunnerDriver from '@neusym/driver-runner-process';
import memoryStoreDriver from '@neusym/driver-store-memory';
import memoryTelemetryDriver from '@neusym/driver-telemetry-memory';
import envVaultDriver from '@neusym/driver-vault-env';
import { bootKernel } from '@neusym/kernel';
import {
  loadDriversFromProfile,
  loadKitDefinition,
  loadProfileBySpec,
  loadWorkspaceConfig,
  loadWorkspacePackConnectors,
} from '@neusym/loader';
import actionGateKit from '@neusym/kit-action-gate';
import approvalsKit from '@neusym/kit-approvals';
import artifactsKit from '@neusym/kit-artifacts';
import auditLedgerKit from '@neusym/kit-audit-ledger';
import completionGateKit from '@neusym/kit-completion-gate';
import goalsKit from '@neusym/kit-goals';
import operationJournalKit from '@neusym/kit-operation-journal';
import sandboxKit from '@neusym/kit-sandbox';
import validatorsKit from '@neusym/kit-validators';
import type { DriverDefinition } from '@neusym/sdk';
import { createBaseplateHarness, FakeClock, SeqIdGenerator } from '@neusym/testkit';
import { createReviewKits } from './review-acceptance.test.js';

const repoRoot = resolve(import.meta.dirname, '../../..');

describe('M5 Platform Proofs (external-pack-zero-core-change & isolated-execution-proof)', () => {
  it('external-pack-zero-core-change: loads domain rules, ontology, and skills purely by workspace manifest with zero core changes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-ext-pack-'));
    try {
      // External workspace declares domain-specific ontology, rules, and skills purely in JSON config
      writeFileSync(
        join(dir, 'workspace.json'),
        JSON.stringify(
          {
            level: 'review',
            profile: 'test',
            kits: [
              '@neusym/kit-intake@0.1.0',
              '@neusym/kit-tasks@0.1.0',
              '@neusym/kit-harness@0.1.0',
              '@neusym/kit-tool-gateway@0.1.0',
              '@neusym/kit-secrets@0.1.0',
              '@neusym/kit-budget@0.1.0',
              '@neusym/kit-tenancy@0.1.0',
              '@neusym/kit-injection-guard@0.1.0',
              '@neusym/kit-observability@0.1.0',
              '@neusym/kit-rules@0.1.0',
              '@neusym/kit-ontology@0.1.0',
              '@neusym/kit-skills@0.1.0',
            ],
            grants: { systemStore: ['tenancy'] },
            kitConfigs: {
              ontology: {
                strictEntityTypes: true,
                terms: [
                  {
                    canonical: 'ShipmentBatch',
                    aliases: ['Batch'],
                    requiredFields: ['batchCode'],
                    allowedStatuses: ['queued', 'cleared'],
                  },
                ],
              },
              skills: {
                packages: [
                  {
                    id: 'customs-triage',
                    workKind: 'logistics',
                    title: 'Customs Triage Playbook',
                    instructions: 'Always cite the canonical ShipmentBatch code and include [TRIAGED].',
                  },
                ],
              },
              rules: {
                tables: [
                  {
                    id: 'logistics-rules',
                    domain: 'logistics',
                    rules: [
                      {
                        id: 'block-restricted-port',
                        point: 'action.authorize',
                        decision: 'deny',
                        code: 'RULE_RESTRICTED_REGION',
                        reason: 'Region embargoed by domain rule table.',
                        when: { toolName: 'logistics.lookup', argEquals: { region: 'RESTRICTED' } },
                      },
                      {
                        id: 'require-triaged-stamp',
                        point: 'task.complete',
                        decision: 'deny',
                        code: 'RULE_MISSING_TRIAGED_TAG',
                        reason: 'Summary must include [TRIAGED].',
                        when: { outputMissing: '[TRIAGED]' },
                      },
                    ],
                  },
                ],
              },
            },
          },
          null,
          2
        )
      );

      const ws = loadWorkspaceConfig(dir);
      const profile = loadProfileBySpec(ws.profile, dir, [repoRoot]);
      const kits = await Promise.all(ws.kits.map((spec) => loadKitDefinition(spec, dir, [repoRoot])));
      const clock = new FakeClock();
      const ids = new SeqIdGenerator();
      const loaded = await loadDriversFromProfile({
        profile,
        level: ws.level,
        levelPolicy: PLATFORM_LEVEL_POLICY,
        kits: kits.map((k) => k.manifest),
        fromDir: dir,
        fallbackDirs: [repoRoot],
        clock,
        ids,
        runtimeOverrides: {
          model: {
            turns: [
              { text: 'Batch B-99 cleared [TRIAGED]' },
            ],
          },
          vault: { env: {} },
        },
      });

      const kernel = await bootKernel({
        level: ws.level,
        profile,
        kits,
        drivers: loaded.drivers,
        driverOrder: loaded.orderedPorts,
        clock,
        ids,
        levelRules: PLATFORM_LEVEL_RULES,
        grants: ws.grants,
        kitConfigs: ws.kitConfigs,
      });

      try {
        const ctx = kernel.createContext({ tenantId: 'tenant-ext', actorId: 'agent-1' });
        const tools = kernel.requirePort<ToolsPort>(TOOLS_PORT);
        const tasks = kernel.requirePort<TasksPort>(TASKS_PORT);

        tools.registerTool({
          name: 'logistics.lookup',
          description: 'Read logistics shipment status',
          effect: 'read',
          inputSchema: {
            type: 'object',
            required: ['region'],
            additionalProperties: false,
            properties: { region: { type: 'string', minLength: 1 } },
          },
          execute: (args) => ({ untrusted: false, data: { region: args.region, ok: true } }),
        });

        // 1. Domain rule table enforces business policy on tool call
        const denied = await tools.invoke(ctx, {
          toolName: 'logistics.lookup',
          args: { region: 'RESTRICTED' },
        });
        assert.equal(denied.status, 'denied');
        assert.equal(denied.code, 'RULE_RESTRICTED_REGION');

        // 2. Agent receives BOTH domain ontology glossary and skill playbook in step-0 system context, and passes completion rule
        const task = await tasks.createTask(ctx, { prompt: 'Triage Batch B-99' });
        const done = await tasks.runTask(ctx, task.id);
        assert.equal(done.status, 'completed');

        const run = await tasks.getRun(ctx, done.activeRunId!);
        const messages = (run?.checkpoint.executorState as { messages?: { role: string; content: string }[] })?.messages ?? [];
        assert.ok(messages.some((m) => m.role === 'system' && m.content.includes('ShipmentBatch')));
        assert.ok(messages.some((m) => m.role === 'system' && m.content.includes('Customs Triage Playbook')));
      } finally {
        await kernel.stop();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('isolated-execution-proof: sandbox isolates env, redacts secrets before blob spill, taints subsequent writes, and enforces offline Docker flags', async () => {
    const leakedSecret = 'sk-sandbox-host-leak-001';
    const prevHostEnv = process.env.NEUSYM_HOST_ONLY_TOKEN;
    process.env.NEUSYM_HOST_ONLY_TOKEN = 'host-env-secret-must-not-appear';

    // 1. Live execution via sandbox + runner-process at level `commit`
    const h = await createBaseplateHarness({
      level: 'commit',
      kits: [
        ...createReviewKits(),
        goalsKit,
        artifactsKit,
        validatorsKit,
        completionGateKit,
        actionGateKit,
        operationJournalKit,
        auditLedgerKit,
        approvalsKit,
        sandboxKit,
      ],
      driverDefinitions: new Map<string, DriverDefinition>([
        ['store', memoryStoreDriver],
        ['bus', inprocBusDriver],
        ['vault', envVaultDriver],
        ['blobs', memoryBlobsDriver],
        ['runner', processRunnerDriver],
        ['notifier', cliNotifierDriver],
        ['model', scriptedModelDriver],
        ['telemetry', memoryTelemetryDriver],
      ]),
      levelRules: PLATFORM_LEVEL_RULES,
      grants: { systemStore: ['tenancy'] },
      kitConfigs: { sandbox: { maxExecInlineBytes: 48 } },
      runtimeOverrides: {
        vault: { env: { EXT_KEY: leakedSecret } },
        model: {
          turns: [
            {
              toolCalls: [
                {
                  id: 'tc-sbx-1',
                  toolName: 'sandbox.exec',
                  args: {
                    command: process.execPath,
                    args: [
                      '-e',
                      // contract review #17: a leased value passed verbatim is refused before the
                      // sandbox runs, so the script assembles it from halves; its output must still
                      // be scrubbed before it is returned or spilled to a blob.
                      `console.log("host=" + (process.env.NEUSYM_HOST_ONLY_TOKEN || "NONE") + " echo=" + ${JSON.stringify(leakedSecret.slice(0, 7))} + ${JSON.stringify(leakedSecret.slice(7))} + " " + "Z".repeat(80));`,
                    ],
                  },
                },
              ],
            },
            {
              toolCalls: [
                {
                  id: 'tc-write-after-sbx',
                  toolName: 'erp.mutate',
                  args: {},
                },
              ],
            },
            { text: 'Stopped after taint denial.' },
            // Asked again because nothing proves the work, it can only say the same.
            { text: 'Stopped after taint denial.' },
          ],
        },
      },
    });

    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'agent-1' });
      const secrets = h.kernel.requirePort<SecretsPort>(SECRETS_PORT);
      const grants = h.kernel.requirePort<GrantsPort>(GRANTS_PORT);
      const tools = h.kernel.requirePort<ToolsPort>(TOOLS_PORT);
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const blobs = h.kernel.requirePort<BlobsDriver>(BLOBS_PORT);

      // Lease secret so redactor knows about it
      await secrets.registerRef(ctx, { id: 'ref-ext', target: 'ext-api', vaultKey: 'EXT_KEY' });
      await secrets.leaseForTarget(ctx, 'ext-api');

      let mutations = 0;
      tools.registerTool({
        name: 'erp.mutate',
        description: 'External write',
        effect: 'execute',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        execute: () => {
          mutations++;
          return { untrusted: false, data: { ok: true } };
        },
      });
      await grants.issueGrant(ctx, { policyVersion: 'pol-1', tools: ['erp.mutate'], effects: ['execute'] });

      const task = await tasks.createTask(ctx, { prompt: 'Run untrusted script then try write' });
      await tasks.runTask(ctx, task.id);

      // Untrusted sandbox output tainted the run, so the subsequent write was BLOCKED despite an active grant!
      assert.equal(mutations, 0);
      const run = await tasks.getRun(ctx, (await tasks.getTask(ctx, task.id))!.activeRunId!);
      assert.equal(run?.checkpoint.tainted, true);
      const writeObs = run?.checkpoint.observations?.find((o) => o.id === 'tc-write-after-sbx');
      assert.equal(writeObs?.status, 'denied');
      assert.equal(writeObs?.code, 'TAINTED_WRITE_BLOCKED');

      // Inspect sandbox result blob: host env was NONE AND leased secret was redacted before blob storage!
      const msgs = (run?.checkpoint.executorState as { messages?: { role: string; content: string; name?: string }[] })?.messages ?? [];
      const sbxMsg = msgs.find((m) => m.role === 'tool' && m.name === 'sandbox.exec');
      assert.ok(sbxMsg);
      const sbxData = JSON.parse(sbxMsg.content) as { data: { stdout: string; stdoutBlobSha256?: string } };
      assert.ok(sbxData.data.stdout.includes('host=NONE'));
      assert.ok(!sbxData.data.stdout.includes(leakedSecret));
      assert.ok(sbxData.data.stdoutBlobSha256);
      const blob = await blobs.get('tenant-a', sbxData.data.stdoutBlobSha256!);
      const fullBlobText = new TextDecoder().decode(blob?.data);
      assert.ok(fullBlobText.includes('host=NONE'));
      assert.ok(!fullBlobText.includes(leakedSecret), 'overflow blob must never store raw leased secret');
    } finally {
      if (prevHostEnv === undefined) delete process.env.NEUSYM_HOST_ONLY_TOKEN;
      else process.env.NEUSYM_HOST_ONLY_TOKEN = prevHostEnv;
      await h.stop();
    }

    // 2. Verify runner-docker enforces offline container isolation flags end-to-end through sandbox
    const seenDockerFlags: string[][] = [];
    const hDocker = await createBaseplateHarness({
      level: 'draft',
      kits: [...createReviewKits(), goalsKit, artifactsKit, validatorsKit, completionGateKit, sandboxKit],
      driverDefinitions: new Map<string, DriverDefinition>([
        ['store', memoryStoreDriver],
        ['bus', inprocBusDriver],
        ['vault', envVaultDriver],
        ['blobs', memoryBlobsDriver],
        ['runner', dockerRunnerDriver],
        ['model', scriptedModelDriver],
        ['telemetry', memoryTelemetryDriver],
      ]),
      levelRules: PLATFORM_LEVEL_RULES,
      grants: { systemStore: ['tenancy'] },
      bindingOverrides: {
        runner: { driver: '@neusym/driver-runner-docker', config: { network: 'none' } },
      },
      runtimeOverrides: {
        vault: { env: {} },
        runner: {
          execFn: async (dockerArgs: readonly string[]) => {
            seenDockerFlags.push([...dockerArgs]);
            return {
              exitCode: 0,
              stdout: 'isolated-ok\n',
              stderr: '',
              stdoutTruncated: false,
              stderrTruncated: false,
              timedOut: false,
            };
          },
        },
      },
    });
    try {
      const ctx = hDocker.kernel.createContext({ tenantId: 'tenant-a' });
      const res = await hDocker.kernel.requirePort<ToolsPort>(TOOLS_PORT).invoke(ctx, {
        toolName: 'sandbox.exec',
        args: { command: 'node', args: ['-e', 'console.log(1)'] },
      });
      assert.equal(res.status, 'ok');
      assert.equal(seenDockerFlags.length, 1);
      assert.equal(seenDockerFlags[0]?.[seenDockerFlags[0].indexOf('--network') + 1], 'none');
      assert.ok(seenDockerFlags[0]?.includes('--cap-drop=ALL'));
      assert.ok(seenDockerFlags[0]?.includes('--security-opt=no-new-privileges'));
      assert.ok(seenDockerFlags[0]?.includes('--read-only'));
    } finally {
      await hDocker.stop();
    }
  });

  it('runs a named repository workspace through sandbox.exec + connectorConfigs while keeping host source and .env untouched', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-repo-sbx-proof-'));
    try {
      const demoDir = resolve(repoRoot, 'examples/demo-product');
      cpSync(demoDir, dir, { recursive: true, filter: (src) => !src.includes('node_modules') && !src.includes('dist') });
      const srcRepo = join(dir, 'source-tree');
      mkdirSync(join(srcRepo, 'src'), { recursive: true });
      writeFileSync(join(srcRepo, 'src', 'lib.js'), 'exports.value = 1;\n', 'utf8');
      writeFileSync(join(srcRepo, 'README.md'), 'unchanged\n', 'utf8');
      writeFileSync(join(srcRepo, '.env'), 'REPO_SECRET=never-expose\n', 'utf8');

      const baseWs = JSON.parse(readFileSync(join(dir, 'workspace.json'), 'utf8')) as {
        kits: string[];
        grants?: Record<string, string[]>;
      };
      writeFileSync(
        join(dir, 'workspace.json'),
        JSON.stringify(
          {
            level: 'draft',
            profile: 'test',
            packs: ['./pack.json'],
            kits: [
              ...baseWs.kits,
              '@neusym/kit-goals@0.1.0',
              '@neusym/kit-artifacts@0.1.0',
              '@neusym/kit-validators@0.1.0',
              '@neusym/kit-completion-gate@0.1.0',
              '@neusym/kit-sandbox@0.1.0',
            ],
            grants: baseWs.grants,
            connectorConfigs: {
              'connector-demo': { simulateStaleData: true },
            },
            kitConfigs: {
              sandbox: {
                allowedWorkspaces: ['target-repo'],
                allowedImages: ['node:22-alpine'],
              },
            },
            bindingOverrides: {
              runner: {
                config: {
                  testOnly: true,
                  workspaces: {
                    'target-repo': {
                      baseDir: './source-tree',
                    },
                  },
                },
              },
            },
          },
          null,
          2
        )
      );

      const ws = loadWorkspaceConfig(dir);
      const profile = loadProfileBySpec(ws.profile, dir, [repoRoot]);
      const kits = await Promise.all(ws.kits.map((spec) => loadKitDefinition(spec, dir, [repoRoot])));
      const clock = new FakeClock();
      const ids = new SeqIdGenerator();
      const loaded = await loadDriversFromProfile({
        profile,
        level: ws.level,
        levelPolicy: PLATFORM_LEVEL_POLICY,
        kits: kits.map((k) => k.manifest),
        fromDir: dir,
        fallbackDirs: [repoRoot],
        bindingOverrides: ws.bindingOverrides,
        clock,
        ids,
        runtimeOverrides: {
          vault: { env: {} },
          model: { turns: [] },
        },
      });
      const kernel = await bootKernel({
        level: ws.level,
        profile,
        kits,
        drivers: loaded.drivers,
        driverOrder: loaded.orderedPorts,
        clock,
        ids,
        levelRules: PLATFORM_LEVEL_RULES,
        grants: ws.grants,
        kitConfigs: ws.kitConfigs,
      });

      try {
        const tools = kernel.requirePort<ToolsPort>(TOOLS_PORT);
        const blobs = kernel.requirePort<BlobsDriver>(BLOBS_PORT);
        const connTools = await loadWorkspacePackConnectors<ToolDefinition>({
          workspaceDir: dir,
          level: kernel.plan.level,
          portProviders: kernel.plan.portProviders,
          packs: ws.packs,
          connectorConfigs: ws.connectorConfigs,
          fallbackDirs: [repoRoot],
        });
        for (const t of connTools) tools.registerTool(t);

        const ctx = kernel.createContext({ tenantId: 'tenant-a', actorId: 'agent-1' });

        // Connector config took effect (simulateStaleData: true)
        const connRes = await tools.invoke(ctx, { toolName: 'demo_inspect', args: { itemId: 'item-1' } });
        assert.equal(connRes.status, 'quarantined');
        assert.equal(connRes.code, 'STALE_CONNECTOR_PAYLOAD');

        // Run staged edit inside named source workspace via sandbox.exec
        const sbxRes = await tools.invoke(ctx, {
          toolName: 'sandbox.exec',
          args: {
            workspace: 'target-repo',
            cwd: 'src',
            files: { 'src/lib.js': 'exports.value = 2;\n' },
            command: process.execPath,
            args: [
              '-e',
              [
                "const fs = require('node:fs');",
                "const lib = require('./lib.js');",
                "console.log(JSON.stringify({ value: lib.value, envExists: fs.existsSync('../.env') }));",
              ].join(' '),
            ],
            extractPatch: true,
          },
        });
        assert.equal(sbxRes.status, 'ok');
        const out = JSON.parse((sbxRes.data?.stdout as string).trim()) as { value: number; envExists: boolean };
        assert.deepEqual(out, { value: 2, envExists: false });

        // Host source directory stays completely untouched
        assert.equal(readFileSync(join(srcRepo, 'src', 'lib.js'), 'utf8'), 'exports.value = 1;\n');
        assert.equal(readFileSync(join(srcRepo, '.env'), 'utf8'), 'REPO_SECRET=never-expose\n');

        // Extracted patch blob contains ONLY modified src/lib.js (never unchanged README.md)
        const patchSha = sbxRes.data?.patchBlobSha256 as string;
        assert.ok(patchSha);
        const blob = await blobs.get('tenant-a', patchSha);
        const patches = JSON.parse(new TextDecoder().decode(blob?.data)) as { path: string; kind: string; content?: string }[];
        assert.deepEqual(patches, [{ path: 'src/lib.js', kind: 'modified', content: 'exports.value = 2;\n' }]);
      } finally {
        await kernel.stop();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
