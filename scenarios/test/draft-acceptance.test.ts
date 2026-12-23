import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { ARTIFACTS_PORT, type ArtifactsPort } from '@neusym/contract-artifacts';
import { GOALS_PORT, type GoalsPort } from '@neusym/contract-goals';
import { PLATFORM_LEVEL_RULES } from '@neusym/contract-levels';
import { TASKS_POINTS, TASKS_PORT, type TasksPort } from '@neusym/contract-tasks';
import { TOOLS_PORT, type ToolDefinition, type ToolsPort } from '@neusym/contract-tools';
import fsBlobsDriver from '@neusym/driver-blobs-fs';
import memoryBlobsDriver from '@neusym/driver-blobs-memory';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import scriptedModelDriver, { type ScriptedTurn } from '@neusym/driver-model-scripted';
import memoryStoreDriver from '@neusym/driver-store-memory';
import sqliteStoreDriver from '@neusym/driver-store-sqlite';
import memoryTelemetryDriver from '@neusym/driver-telemetry-memory';
import envVaultDriver from '@neusym/driver-vault-env';
import { CompositionError } from '@neusym/kernel';
import artifactsKit from '@neusym/kit-artifacts';
import completionGateKit from '@neusym/kit-completion-gate';
import goalsKit from '@neusym/kit-goals';
import validatorsKit from '@neusym/kit-validators';
import {
  EMPTY_CONFIG_SCHEMA,
  type DriverDefinition,
  type KitDefinition,
  type WorkspaceLevel,
} from '@neusym/sdk';
import { createBaseplateHarness } from '@neusym/testkit';
import { createReviewKits } from './review-acceptance.test.js';

function createDraftKits(): readonly KitDefinition[] {
  return [...createReviewKits(), goalsKit, artifactsKit, validatorsKit, completionGateKit];
}

async function bootDraftWorkspace(opts?: {
  level?: WorkspaceLevel;
  kits?: readonly KitDefinition[];
  turns?: readonly ScriptedTurn[];
  kitConfigs?: Readonly<Record<string, Record<string, unknown>>>;
  sqlitePath?: string;
  blobsDir?: string;
}) {
  const level = opts?.level ?? 'draft';
  const kits = opts?.kits ?? createDraftKits();
  const driverDefinitions = new Map<string, DriverDefinition>([
    ['store', opts?.sqlitePath ? sqliteStoreDriver : memoryStoreDriver],
    ['bus', inprocBusDriver],
    ['vault', envVaultDriver],
    ['blobs', opts?.blobsDir ? fsBlobsDriver : memoryBlobsDriver],
    ['model', scriptedModelDriver],
    ['telemetry', memoryTelemetryDriver],
  ]);

  const bindingOverrides: Record<string, { driver: string; config: Record<string, unknown> }> = {};
  if (opts?.sqlitePath) {
    bindingOverrides.store = { driver: '@neusym/driver-store-sqlite', config: { path: opts.sqlitePath } };
  }
  if (opts?.blobsDir) {
    bindingOverrides.blobs = { driver: '@neusym/driver-blobs-fs', config: { rootDir: opts.blobsDir } };
  }

  return createBaseplateHarness({
    level,
    kits,
    driverDefinitions,
    levelRules: PLATFORM_LEVEL_RULES,
    grants: { systemStore: ['tenancy'] },
    ...(opts?.kitConfigs ? { kitConfigs: opts.kitConfigs } : {}),
    ...(Object.keys(bindingOverrides).length > 0 ? { bindingOverrides } : {}),
    runtimeOverrides: {
      model: { turns: opts?.turns ?? [] },
      vault: { env: {} },
    },
  });
}

function makeWriteTool(name: string, effect: 'execute' | 'commit'): ToolDefinition {
  return {
    name,
    description: `Test ${effect} tool`,
    effect,
    inputSchema: {
      type: 'object',
      properties: { target: { type: 'string' } },
      additionalProperties: false,
    },
    execute() {
      return { untrusted: false, data: { written: true } };
    },
  };
}

describe('M2 Draft Level Acceptance Scenarios (v5-22, v5-26, v5-31) & Proofs', () => {
  it('v5-22: write tool denied in empty workspace, at review level, and at draft level', async () => {
    // 1. Empty workspace refuses any kits and denies write proposals at the kernel level ceiling
    const empty = await createBaseplateHarness({
      level: 'empty',
      kits: [],
      driverDefinitions: new Map<string, DriverDefinition>([
        ['store', memoryStoreDriver],
        ['bus', inprocBusDriver],
      ]),
      levelRules: PLATFORM_LEVEL_RULES,
    });
    try {
      const ctx = empty.kernel.createContext({ tenantId: 'tenant-a' });
      const res = await empty.kernel.runGuards('action.authorize', ctx, {
        toolName: 'crm.update_record',
        effect: 'execute',
        args: { target: 'item-1' },
      });
      assert.equal(res.decision, 'deny');
      assert.equal(res.code, 'LEVEL_CEILING_DENIED');
    } finally {
      await empty.stop();
    }

    // 2. Review level denies both draft and execute write tools
    const review = await bootDraftWorkspace({ level: 'review', kits: createReviewKits() });
    try {
      const ctx = review.kernel.createContext({ tenantId: 'tenant-a' });
      const tools = review.kernel.requirePort<ToolsPort>(TOOLS_PORT);
      tools.registerTool(makeWriteTool('crm.update_record', 'execute'));
      tools.registerTool({
        name: 'draft.write_note',
        description: 'Draft tool',
        effect: 'draft',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        execute: () => ({ untrusted: false, data: { ok: true } }),
      });

      const execRes = await tools.invoke(ctx, { toolName: 'crm.update_record', args: { target: 'item-1' } });
      assert.equal(execRes.status, 'denied');
      assert.equal(execRes.code, 'LEVEL_CEILING_DENIED');

      const draftRes = await tools.invoke(ctx, { toolName: 'draft.write_note', args: {} });
      assert.equal(draftRes.status, 'denied');
      assert.equal(draftRes.code, 'LEVEL_CEILING_DENIED');
    } finally {
      await review.stop();
    }

    // 3. Draft level denies execute and commit write tools, while allowing draft tools (artifacts.save)
    const draft = await bootDraftWorkspace({ level: 'draft' });
    try {
      const ctx = draft.kernel.createContext({ tenantId: 'tenant-a' });
      const tools = draft.kernel.requirePort<ToolsPort>(TOOLS_PORT);
      tools.registerTool(makeWriteTool('crm.update_record', 'execute'));
      tools.registerTool(makeWriteTool('bank.send_payment', 'commit'));

      const execRes = await tools.invoke(ctx, { toolName: 'crm.update_record', args: { target: 'item-1' } });
      assert.equal(execRes.status, 'denied');
      assert.equal(execRes.code, 'LEVEL_CEILING_DENIED');

      const commitRes = await tools.invoke(ctx, { toolName: 'bank.send_payment', args: { target: 'item-1' } });
      assert.equal(commitRes.status, 'denied');
      assert.equal(commitRes.code, 'LEVEL_CEILING_DENIED');

      // Draft-level tool (`artifacts.save`) IS allowed at level `draft`
      const saveRes = await tools.invoke(ctx, {
        toolName: 'artifacts.save',
        args: { key: 'drafts/plan.md', content: '# Draft plan', kind: 'draft' },
      });
      assert.equal(saveRes.status, 'ok');
      assert.equal(saveRes.data?.version, 1);
    } finally {
      await draft.stop();
    }
  });

  it('v5-26: agent claiming done without computed evidence cannot close task', async () => {
    // 1. Agent tries to finish without saving any evidence artifact, and again once told what is missing -> refused by completion-gate
    const hFail = await bootDraftWorkspace({
      turns: [{ text: 'Everything looks fine, task is complete.' }, { text: 'It really is complete.' }],
    });
    try {
      const ctx = hFail.kernel.createContext({ tenantId: 'tenant-a' });
      const goals = hFail.kernel.requirePort<GoalsPort>(GOALS_PORT);
      const tasks = hFail.kernel.requirePort<TasksPort>(TASKS_PORT);

      const goal = await goals.createGoal(ctx, {
        title: 'Inspect system health with evidence',
        acceptanceCriteria: [{ id: 'c1', description: 'Record computed evidence artifact', minEvidenceCount: 1 }],
      });
      const task = await tasks.createTask(ctx, {
        prompt: 'Verify health and report back.',
        goalId: goal.id,
      });

      const finished = await tasks.runTask(ctx, task.id);
      assert.notEqual(finished.status, 'completed');
      assert.equal(finished.status, 'failed');
      assert.equal(finished.haltCode, 'MISSING_COMPUTED_EVIDENCE');
      assert.equal(finished.output, undefined);
      assert.equal(finished.refusedAnswer?.output, 'It really is complete.');
    } finally {
      await hFail.stop();
    }

    // 2. Agent computes evidence, saves an evidence artifact, and then closes cleanly
    const hPass = await bootDraftWorkspace({
      turns: [
        {
          toolCalls: [
            {
              id: 'call-ev-1',
              toolName: 'artifacts.save',
              args: {
                key: 'evidence/health-check.json',
                kind: 'evidence',
                content: JSON.stringify({ checked: true, ok: true }),
                contentType: 'application/json',
              },
            },
          ],
        },
        { text: 'Verified health check; evidence saved to evidence/health-check.json.' },
      ],
    });
    try {
      const ctx = hPass.kernel.createContext({ tenantId: 'tenant-a' });
      const goals = hPass.kernel.requirePort<GoalsPort>(GOALS_PORT);
      const tasks = hPass.kernel.requirePort<TasksPort>(TASKS_PORT);
      const artifacts = hPass.kernel.requirePort<ArtifactsPort>(ARTIFACTS_PORT);

      const goal = await goals.createGoal(ctx, {
        title: 'Inspect system health with evidence',
        acceptanceCriteria: [
          {
            id: 'c1',
            description: 'Record computed evidence artifact',
            requiredEvidenceKinds: ['evidence'],
            minEvidenceCount: 1,
          },
        ],
      });
      const task = await tasks.createTask(ctx, {
        prompt: 'Verify health and record evidence.',
        goalId: goal.id,
      });

      const finished = await tasks.runTask(ctx, task.id);
      assert.equal(finished.status, 'completed');
      assert.deepEqual(finished.evidenceIds, ['call-ev-1']);

      const saved = await artifacts.listArtifacts(ctx, { taskId: task.id, kind: 'evidence' });
      assert.equal(saved.length, 1);
      assert.equal(saved[0]?.key, 'evidence/health-check.json');

      // Verify goal-summary collector injected the active goal into step-0 context
      const run = await tasks.getRun(ctx, finished.activeRunId!);
      const messages = (run?.checkpoint.executorState as { messages?: { role: string; content: string }[] })?.messages ?? [];
      assert.ok(
        messages.some((m) => m.role === 'system' && m.content.includes('Inspect system health with evidence')),
        'goal-summary collector should inject trusted goal summary into system context'
      );
    } finally {
      await hPass.stop();
    }
  });

  it('v5-31: duplicate artifact save deduplicates; edit creates new immutable version (durable with SQLite + fs blobs)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-draft-v5-31-'));
    const sqlitePath = join(dir, 'state.db');
    const blobsDir = join(dir, 'blobs');

    let v1Id: string;
    let v2Id: string;
    try {
      // Session 1: save v1, save duplicate (deduplicates), then edit -> v2
      const h1 = await bootDraftWorkspace({ sqlitePath, blobsDir });
      try {
        const ctx = h1.kernel.createContext({ tenantId: 'tenant-a' });
        const artifacts = h1.kernel.requirePort<ArtifactsPort>(ARTIFACTS_PORT);

        const first = await artifacts.saveArtifact(ctx, {
          key: 'deliverables/architecture-brief.md',
          kind: 'draft',
          content: '# Brief v1\nInitial findings.',
          taskId: 'task-doc-1',
        });
        assert.equal(first.deduplicated, false);
        assert.equal(first.artifact.version, 1);
        v1Id = first.artifact.id;

        const duplicate = await artifacts.saveArtifact(ctx, {
          key: 'deliverables/architecture-brief.md',
          kind: 'draft',
          content: '# Brief v1\nInitial findings.',
          taskId: 'task-doc-1',
        });
        assert.equal(duplicate.deduplicated, true);
        assert.equal(duplicate.artifact.id, v1Id);
        assert.equal(duplicate.artifact.version, 1);

        const edited = await artifacts.saveArtifact(ctx, {
          key: 'deliverables/architecture-brief.md',
          kind: 'draft',
          content: '# Brief v2\nUpdated with verified measurements.',
          taskId: 'task-doc-1',
        });
        assert.equal(edited.deduplicated, false);
        assert.equal(edited.artifact.version, 2);
        assert.equal(edited.artifact.previousVersionId, v1Id);
        assert.notEqual(edited.artifact.sha256, first.artifact.sha256);
        v2Id = edited.artifact.id;
      } finally {
        await h1.stop();
      }

      // Session 2 (after process restart): both immutable versions survive intact on disk
      const h2 = await bootDraftWorkspace({ sqlitePath, blobsDir });
      try {
        const ctx = h2.kernel.createContext({ tenantId: 'tenant-a' });
        const artifacts = h2.kernel.requirePort<ArtifactsPort>(ARTIFACTS_PORT);

        const versions = await artifacts.listVersions(ctx, 'deliverables/architecture-brief.md');
        assert.deepEqual(
          versions.map((v) => ({ id: v.id, version: v.version })),
          [
            { id: v1Id, version: 1 },
            { id: v2Id, version: 2 },
          ]
        );

        const v1Content = await artifacts.getArtifactContent(ctx, v1Id);
        const v2Content = await artifacts.getArtifactContent(ctx, v2Id);
        assert.equal(v1Content?.text, '# Brief v1\nInitial findings.');
        assert.equal(v2Content?.text, '# Brief v2\nUpdated with verified measurements.');
      } finally {
        await h2.stop();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Rule 8: kernel refuses level draft when goals, artifacts, validators, or completion-gate is omitted', async () => {
    for (const omittedId of ['goals', 'artifacts', 'validators', 'completion-gate']) {
      const subset = createDraftKits().filter((k) => k.manifest.id !== omittedId);
      await assert.rejects(
        () => bootDraftWorkspace({ level: 'draft', kits: subset }),
        (err: unknown) => err instanceof CompositionError,
        `level draft must fail composition when "${omittedId}" is missing`
      );
    }
  });

  it('Rule 12 (Swap): replaces completion-gate with an alternative task.complete authority kit', async () => {
    const altAuthorityKit: KitDefinition = {
      manifest: {
        id: 'alt-completion-authority',
        version: '0.1.0',
        needs: { minLevel: 'draft' },
        provides: [],
        requires: [],
        optional: [],
        owns: [],
        collections: [],
        runs: [],
        contributes: [
          {
            point: 'task.complete',
            kind: 'guard',
            stage: 'alt-authority-check',
            phase: 'authority',
          },
        ],
        authorityFor: ['task.complete'],
        events: { publishes: [], listens: [] },
        configSchema: EMPTY_CONFIG_SCHEMA,
      },
      contracts: {
        points: [...TASKS_POINTS],
      },
      create() {
        return {
          guards: {
            'alt-authority-check': (_evalCtx, input: { output?: string }) =>
              input.output?.includes('[APPROVED]')
                ? { decision: 'allow' }
                : { decision: 'deny', code: 'ALT_STAMP_REQUIRED', reason: 'Output must contain [APPROVED].' },
          },
        };
      },
    };

    const swappedKits = createDraftKits().map((k) => (k.manifest.id === 'completion-gate' ? altAuthorityKit : k));
    const h = await bootDraftWorkspace({
      kits: swappedKits,
      turns: [{ text: 'Finished draft [APPROVED]' }],
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a' });
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const t = await tasks.createTask(ctx, { prompt: 'Produce stamped output' });
      const done = await tasks.runTask(ctx, t.id);
      assert.equal(done.status, 'completed');
      assert.equal(done.output, 'Finished draft [APPROVED]');
    } finally {
      await h.stop();
    }
  });
});
