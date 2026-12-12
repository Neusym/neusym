import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ARTIFACTS_PORT, type ArtifactsPort } from '@neusym/contract-artifacts';
import { REVERSIBILITY_EVALUATE_TOOL } from '@neusym/contract-reversibility';
import { TASKS_PORT, type TasksPort } from '@neusym/contract-tasks';
import { TOOLS_PORT, type ToolsPort } from '@neusym/contract-tools';
import memoryBlobsDriver from '@neusym/driver-blobs-memory';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import cliNotifierDriver from '@neusym/driver-notifier-cli';
import memoryStoreDriver from '@neusym/driver-store-memory';
import envVaultDriver from '@neusym/driver-vault-env';
import actionGateKit from '@neusym/kit-action-gate';
import artifactsKit from '@neusym/kit-artifacts';
import auditLedgerKit from '@neusym/kit-audit-ledger';
import budgetKit from '@neusym/kit-budget';
import completionGateKit from '@neusym/kit-completion-gate';
import goalsKit from '@neusym/kit-goals';
import injectionGuardKit from '@neusym/kit-injection-guard';
import operationJournalKit from '@neusym/kit-operation-journal';
import procedureExecutorKit from '@neusym/kit-procedure-executor';
import reversibilityGateKit from '@neusym/kit-reversibility-gate';
import secretsKit from '@neusym/kit-secrets';
import tasksKit from '@neusym/kit-tasks';
import tenancyKit from '@neusym/kit-tenancy';
import toolGatewayKit from '@neusym/kit-tool-gateway';
import validatorsKit from '@neusym/kit-validators';
import type { DriverDefinition } from '@neusym/sdk';
import { createBaseplateHarness } from '@neusym/testkit';

describe('reversibility.evaluate: the undo tier as a trusted tool result a plan can branch on', () => {
  it('reports the tier the gate would give a call, and whether any policy governs it', async () => {
    const h = await createBaseplateHarness({
      level: 'execute',
      driverDefinitions: new Map<string, DriverDefinition>([
        ['store', memoryStoreDriver],
        ['bus', inprocBusDriver],
        ['blobs', memoryBlobsDriver],
        ['vault', envVaultDriver],
        ['notifier', cliNotifierDriver],
      ]),
      kits: [
        tenancyKit,
        secretsKit,
        injectionGuardKit,
        budgetKit,
        toolGatewayKit,
        tasksKit,
        goalsKit,
        artifactsKit,
        validatorsKit,
        completionGateKit,
        procedureExecutorKit,
        actionGateKit,
        operationJournalKit,
        auditLedgerKit,
        reversibilityGateKit,
      ],
      grants: { systemStore: ['tenancy'] },
      kitConfigs: {
        tasks: { allowedCreateRoles: ['*'] },
        'procedure-executor': { tools: { tier: REVERSIBILITY_EVALUATE_TOOL } },
        'reversibility-gate': {
          staticPolicies: [
            {
              name: 'changes',
              appliesToTools: ['change.apply'],
              rules: [
                { id: 'interfaces', tier: 'cleanup', mutatedPathPrefixes: ['api/'] },
                { id: 'migrations', tier: 'no_undo', mutatedPathPrefixes: ['migrations/'] },
                { id: 'manifests', tier: 'no_undo', mutatedPathSegments: ['package.json'] },
                { id: 'outside', tier: 'cleanup', mutatedPathsOutsidePrefixes: ['src/', 'api/', 'migrations/'] },
              ],
            },
          ],
        },
      },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'pipeline' });
      const tools = h.kernel.requirePort<ToolsPort>(TOOLS_PORT);
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const artifacts = h.kernel.requirePort<ArtifactsPort>(ARTIFACTS_PORT);
      const noop = async () => ({ data: {}, untrusted: false });
      tools.registerTool({ name: 'change.apply', description: 'Applies an archive', effect: 'execute', inputSchema: { type: 'object', properties: {} }, execute: noop });
      tools.registerTool({ name: 'change.revert', description: 'Reverts a change', effect: 'execute', inputSchema: { type: 'object', properties: {} }, execute: noop });
      tools.registerTool({ name: 'change.status', description: 'Reads a status', effect: 'read', inputSchema: { type: 'object', properties: {} }, execute: noop });

      const archive = async (key: string, paths: readonly string[]) =>
        (
          await artifacts.saveArtifact(ctx, {
            key,
            kind: 'data',
            contentType: 'application/vnd.neusym.tree-delta+json',
            content: JSON.stringify({ entries: paths.map((p) => ({ path: p })) }),
          })
        ).artifact.id;
      const evaluate = async (toolName: string, args: Record<string, unknown> = {}) => {
        const res = await tools.invoke(ctx, { toolName: REVERSIBILITY_EVALUATE_TOOL, args: { toolName, args } });
        assert.equal(res.status, 'ok', `${res.code}: ${res.reason}`);
        assert.equal(res.untrusted, false);
        return res.data as { effectiveTier: string; baseTier: string; governed: boolean; matchedRuleIds: string[]; policyNames: string[] };
      };

      const internal = await archive('a/internal', ['src/util.ts']);
      const iface = await archive('a/interface', ['api/orders.ts']);
      const migration = await archive('a/migration', ['migrations/002.sql']);
      assert.deepEqual(await evaluate('change.apply', { archiveArtifactId: internal }), {
        effectiveTier: 'one_click',
        baseTier: 'one_click',
        governed: true,
        matchedRuleIds: [],
        policyNames: ['changes'],
      });
      assert.equal((await evaluate('change.apply', { archiveArtifactId: iface })).effectiveTier, 'cleanup');
      const mig = await evaluate('change.apply', { archiveArtifactIds: [internal, migration] });
      assert.deepEqual([mig.effectiveTier, mig.matchedRuleIds], ['no_undo', ['migrations']]);
      // A file name anywhere in the tree, and a change outside the listed folders.
      const manifest = await archive('a/manifest', ['src/libs/a/package.json']);
      const manifestTier = await evaluate('change.apply', { archiveArtifactId: manifest });
      assert.deepEqual([manifestTier.effectiveTier, manifestTier.matchedRuleIds], ['no_undo', ['manifests']]);
      const elsewhere = await archive('a/elsewhere', ['src/util.ts', 'ops/run.yml']);
      const elsewhereTier = await evaluate('change.apply', { archiveArtifactId: elsewhere });
      assert.deepEqual([elsewhereTier.effectiveTier, elsewhereTier.matchedRuleIds], ['cleanup', ['outside']]);
      // A label can only raise a tier.
      assert.equal((await evaluate('change.apply', { archiveArtifactId: iface, changeLabels: ['trivial'] })).effectiveTier, 'cleanup');
      // Tools no policy names, and reads, are not held by the gate.
      assert.equal((await evaluate('change.revert', { archiveArtifactId: migration })).governed, false);
      assert.equal((await evaluate('change.status')).governed, false);
      // An unknown tool has no effect to classify.
      const unknown = await tools.invoke(ctx, { toolName: REVERSIBILITY_EVALUATE_TOOL, args: { toolName: 'nope.tool' } });
      assert.equal(unknown.status, 'error');

      // As a plan step: a procedure task returns the tier as trusted structured output and evidence.
      const step = await tasks.createTask(ctx, {
        prompt: 'tier',
        workerRole: 'tier',
        procedureInput: { toolName: 'change.apply', args: { archiveArtifactId: migration } },
      });
      const done = await tasks.runTask(ctx, step.id);
      assert.equal(done.status, 'completed');
      assert.equal((done.structuredOutput as { effectiveTier?: string }).effectiveTier, 'no_undo');
      const run = await tasks.getLatestRunForTask(ctx, step.id);
      const obs = run?.checkpoint.observations?.find((o) => o.toolName === REVERSIBILITY_EVALUATE_TOOL);
      assert.deepEqual(obs?.evidence, { effectiveTier: 'no_undo', baseTier: 'no_undo', governed: true });
    } finally {
      await h.stop();
    }
  });
});
