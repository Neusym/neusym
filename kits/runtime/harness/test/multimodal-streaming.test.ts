import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BLOBS_PORT, type BlobsEngine } from '@neusym/contract-blobs';
import {
  CONTEXT_KIND_ATTACHMENT,
  EXECUTOR_PORT,
  type ExecutorPort,
  type ExecutorStreamEvent,
} from '@neusym/contract-executor';
import {
  CODE_MODEL_ROUTE_REQUIREMENTS_UNMET,
  MODEL_ROUTER_PORT,
  type ModelRouteDecision,
  type ModelRouterPort,
} from '@neusym/contract-model-router';
import { SECRETS_PORT, type SecretsPort } from '@neusym/contract-secrets';
import {
  TASKS_PORT,
  type CreateTaskInput,
  type RunCheckpoint,
  type RunRecord,
  type TaskRecord,
  type TasksPort,
} from '@neusym/contract-tasks';
import { TOOLS_PORT, type ToolsPort } from '@neusym/contract-tools';
import memoryBlobsEngine from '@neusym/engine-blobs-memory';
import inprocBusEngine from '@neusym/engine-bus-inproc';
import scriptedModelEngine, { type ScriptedModel, type ScriptedTurn } from '@neusym/engine-model-scripted';
import memoryStoreEngine from '@neusym/engine-store-memory';
import type { EngineDefinition } from '@neusym/sdk';
import { bootKitInIsolation, type BaseplateHarness } from '@neusym/testkit';
import harnessKit from '../src/index.js';

function makeEngines(): Map<string, EngineDefinition> {
  return new Map<string, EngineDefinition>([
    ['store', memoryStoreEngine],
    ['bus', inprocBusEngine],
    ['model', scriptedModelEngine],
    ['blobs', memoryBlobsEngine],
  ]);
}

function makeStubs(opts?: { readonly refuseCompletion?: boolean; readonly redactSecret?: string }) {
  let executor: ExecutorPort | undefined;
  const tasksMap = new Map<string, TaskRecord>();
  const runsMap = new Map<string, RunRecord>();

  const tasksPort: TasksPort = {
    async checkCreateTask() {},
    async createTask(ctx, input: CreateTaskInput) {
      const id = input.id ?? ctx.nextId('task');
      const task: TaskRecord = {
        id,
        tenantId: ctx.tenantId,
        status: 'queued',
        prompt: input.prompt,
        contextItems: input.contextItems ?? [],
        createdAt: ctx.nowIso(),
        updatedAt: ctx.nowIso(),
      };
      tasksMap.set(id, task);
      return task;
    },
    async getTask(_ctx, id) {
      return tasksMap.get(id);
    },
    async getRun(_ctx, id) {
      return runsMap.get(id);
    },
    async getLatestRunForTask(_ctx, taskId) {
      return [...runsMap.values()].find((r) => r.taskId === taskId);
    },
    async saveCheckpoint(_ctx, runId, checkpoint: RunCheckpoint) {
      const updated = { ...runsMap.get(runId)!, checkpoint };
      runsMap.set(runId, updated);
      return updated;
    },
    async transitionTask(_ctx, taskId, status, patch = {}) {
      const updated = { ...tasksMap.get(taskId)!, ...patch, status };
      tasksMap.set(taskId, updated);
      return updated;
    },
    async completeTask(_ctx, taskId, payload) {
      if (opts?.refuseCompletion) {
        const halted: TaskRecord = {
          ...tasksMap.get(taskId)!,
          status: 'halted',
          haltCode: 'OUTPUT_RELEASE_BLOCKED',
          haltReason: 'Policy blocked final output release.',
        };
        tasksMap.set(taskId, halted);
        return {
          completed: false,
          code: 'OUTPUT_RELEASE_BLOCKED',
          reason: 'Policy blocked final output release.',
          task: halted,
        };
      }
      const updated: TaskRecord = {
        ...tasksMap.get(taskId)!,
        status: 'completed',
        output: payload.output,
        structuredOutput: payload.structuredOutput,
        evidenceIds: payload.evidenceIds,
      };
      tasksMap.set(taskId, updated);
      const run = [...runsMap.values()].find((r) => r.taskId === taskId);
      if (run) {
        runsMap.set(run.id, {
          ...run,
          status: 'completed',
          checkpoint: payload.finalCheckpoint ?? run.checkpoint,
        });
      }
      return { completed: true, task: updated };
    },
    registerExecutor() {
      throw new Error('unused');
    },
    async runTask(ctx, taskId) {
      const task = { ...tasksMap.get(taskId)!, status: 'running' as const };
      const run: RunRecord = {
        id: `run-${taskId}`,
        taskId,
        tenantId: ctx.tenantId,
        status: 'running',
        checkpoint: { step: 0, tainted: false },
        createdAt: ctx.nowIso(),
        updatedAt: ctx.nowIso(),
      };
      tasksMap.set(taskId, task);
      runsMap.set(run.id, run);
      return executor!.executeTask({ ...ctx, taskId, runId: run.id }, task, run);
    },
  };

  const toolsPort: ToolsPort = {
    registerTool() {},
    listTools: () => [],
    getTool: () => undefined,
    async invoke() {
      return { status: 'denied', code: 'NONE', reason: 'none' };
    },
  };

  const secretsPort: SecretsPort = {
    async registerRef() {},
    async leaseForTarget() {
      throw new Error('unused');
    },
    containsSecret(_ctx, text) {
      return opts?.redactSecret ? text.includes(opts.redactSecret) : false;
    },
    redactText(_ctx, text) {
      return opts?.redactSecret ? text.replaceAll(opts.redactSecret, '[REDACTED]') : text;
    },
    redactValue(_ctx, value) {
      return value;
    },
  };

  return {
    tasksPort,
    toolsPort,
    secretsPort,
    runsMap,
    bind(h: BaseplateHarness) {
      executor = h.kernel.requirePort<ExecutorPort>(EXECUTOR_PORT);
    },
  };
}

describe('@neusym/kit-harness multimodal attachments and streaming (R1-5A)', () => {
  it('stores compact blob references in checkpoints and hydrates file bytes tenant-scoped for model@1', async () => {
    const stubs = makeStubs();
    const turns: ScriptedTurn[] = [{ text: 'Invoice #42 total is $199.' }];
    const h = await bootKitInIsolation(harnessKit, {
      engineDefinitions: makeEngines(),
      stubPorts: { [TASKS_PORT]: stubs.tasksPort, [TOOLS_PORT]: stubs.toolsPort, [SECRETS_PORT]: stubs.secretsPort },
      runtimeOverrides: { model: { turns } },
    });
    stubs.bind(h);

    const blobs = h.kernel.requirePort<BlobsEngine>(BLOBS_PORT);
    const pdfPayload = new TextEncoder().encode('%PDF-1.7 fake invoice binary payload');
    const stored = await blobs.put('t1', pdfPayload, { contentType: 'application/pdf' });

    const ctx = h.kernel.createContext({ tenantId: 't1' });
    const task = await stubs.tasksPort.createTask(ctx, {
      prompt: 'Extract the invoice total.',
      contextItems: [
        {
          id: 'att-1',
          source: 'upload:portal',
          tenantId: 't1',
          kind: CONTEXT_KIND_ATTACHMENT,
          tainted: true,
          content: {
            blobSha256: stored.sha256,
            mediaType: 'application/pdf',
            filename: 'invoice-42.pdf',
            sizeBytes: stored.sizeBytes,
          },
        },
      ],
    });

    const finished = await stubs.tasksPort.runTask(ctx, task.id);
    assert.equal(finished.status, 'completed');

    // Checkpoint must carry ONLY the compact `blob` reference, never raw bytes.
    const run = stubs.runsMap.get(`run-${task.id}`)!;
    assert.equal(run.checkpoint.tainted, true);
    const serializedCheckpoint = JSON.stringify(run.checkpoint);
    assert.ok(serializedCheckpoint.includes(stored.sha256));
    assert.ok(!serializedCheckpoint.includes('fake invoice binary payload'));

    // Model received hydrated `file` bytes for tenant t1.
    const model = h.kernel.requirePort<ScriptedModel>('model@1');
    const calls = model.getCalls();
    assert.equal(calls.length, 1);
    const attachmentMsg = calls[0]!.request.messages.find((m) => m.parts?.some((p) => p.type === 'file'));
    assert.ok(attachmentMsg);
    assert.equal(attachmentMsg.role, 'user');
    const filePart = attachmentMsg.parts!.find((p) => p.type === 'file');
    assert.ok(filePart && filePart.type === 'file');
    assert.equal(filePart.mediaType, 'application/pdf');
    assert.equal(filePart.filename, 'invoice-42.pdf');
    assert.deepEqual(filePart.data, pdfPayload);

    // Tenant t2 cannot hydrate tenant t1's blob even with the exact sha256.
    const ctx2 = h.kernel.createContext({ tenantId: 't2' });
    const crossTenantTask = await stubs.tasksPort.createTask(ctx2, {
      prompt: 'Read stolen blob',
      contextItems: [
        {
          id: 'att-stolen',
          source: 'upload:portal',
          tenantId: 't2',
          kind: CONTEXT_KIND_ATTACHMENT,
          tainted: true,
          content: { blobSha256: stored.sha256, mediaType: 'application/pdf' },
        },
      ],
    });
    const failed = await stubs.tasksPort.runTask(ctx2, crossTenantTask.id);
    assert.equal(failed.status, 'failed');
    assert.equal(failed.haltCode, 'ATTACHMENT_UNAVAILABLE');
  });

  it('rejects oversized blob attachments exceeding maxAttachmentBytes before calling model@1', async () => {
    const stubs = makeStubs();
    const h = await bootKitInIsolation(harnessKit, {
      engineDefinitions: makeEngines(),
      stubPorts: { [TASKS_PORT]: stubs.tasksPort, [TOOLS_PORT]: stubs.toolsPort },
      kitConfig: { maxAttachmentBytes: 1024 },
      runtimeOverrides: { model: { turns: [{ text: 'should not run' }] } },
    });
    stubs.bind(h);

    const blobs = h.kernel.requirePort<BlobsEngine>(BLOBS_PORT);
    const stored = await blobs.put('t1', new Uint8Array(2048), { contentType: 'image/png' });
    const ctx = h.kernel.createContext({ tenantId: 't1' });
    const task = await stubs.tasksPort.createTask(ctx, {
      prompt: 'Inspect big image',
      contextItems: [
        {
          id: 'att-big',
          source: 'upload:portal',
          tenantId: 't1',
          kind: CONTEXT_KIND_ATTACHMENT,
          content: { blobSha256: stored.sha256, mediaType: 'image/png', sizeBytes: stored.sizeBytes },
        },
      ],
    });

    const failed = await stubs.tasksPort.runTask(ctx, task.id);
    assert.equal(failed.status, 'failed');
    assert.equal(failed.haltCode, 'ATTACHMENT_TOO_LARGE');
    const model = h.kernel.requirePort<ScriptedModel>('model@1');
    assert.equal(model.getCalls().length, 0);
  });

  it('fails the step when model-router finds no model that meets the call, instead of using the default model', async () => {
    const stubs = makeStubs();
    const unmet: ModelRouteDecision = {
      routeId: 'route-a',
      policyHash: 'p1',
      primaryModel: '',
      candidates: [],
      skippedInCooldown: [],
      unmetRequirements: ['json_schema'],
    };
    const router = {
      async selectRoute() {
        return unmet;
      },
      async recordOutcome() {},
    } as unknown as ModelRouterPort;
    const h = await bootKitInIsolation(harnessKit, {
      engineDefinitions: makeEngines(),
      stubPorts: { [TASKS_PORT]: stubs.tasksPort, [TOOLS_PORT]: stubs.toolsPort, [MODEL_ROUTER_PORT]: router },
      runtimeOverrides: { model: { turns: [{ text: 'should not run' }] } },
    });
    stubs.bind(h);
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1' });
      const task = await stubs.tasksPort.createTask(ctx, { prompt: 'Answer in JSON' });
      const failed = await stubs.tasksPort.runTask(ctx, task.id);
      assert.equal(failed.status, 'failed');
      assert.equal(failed.haltCode, CODE_MODEL_ROUTE_REQUIREMENTS_UNMET);
      assert.match(String(failed.haltReason), /json_schema/);
      assert.equal(h.kernel.requirePort<ScriptedModel>('model@1').getCalls().length, 0);
    } finally {
      await h.stop();
    }
  });

  it('redacts streamed deltas via secrets@1 and still enforces output.release on completion', async () => {
    const secretVal = 'sk-secret-token-999';
    const stubs = makeStubs({ refuseCompletion: true, redactSecret: secretVal });
    const h = await bootKitInIsolation(harnessKit, {
      engineDefinitions: makeEngines(),
      stubPorts: { [TASKS_PORT]: stubs.tasksPort, [TOOLS_PORT]: stubs.toolsPort, [SECRETS_PORT]: stubs.secretsPort },
      runtimeOverrides: { model: { turns: [{ text: `Answer with ${secretVal} inside` }] } },
    });
    stubs.bind(h);

    const executor = h.kernel.requirePort<ExecutorPort>(EXECUTOR_PORT);
    assert.equal(typeof executor.subscribeStream, 'function');
    const events: ExecutorStreamEvent[] = [];
    const unsubscribe = executor.subscribeStream!((ev) => events.push(ev));

    const ctx = h.kernel.createContext({ tenantId: 't1' });
    const task = await stubs.tasksPort.createTask(ctx, { prompt: 'Stream answer' });
    const result = await stubs.tasksPort.runTask(ctx, task.id);
    unsubscribe();

    // Completion gate still blocked release even though tokens streamed.
    assert.equal(result.status, 'halted');
    assert.equal(result.haltCode, 'OUTPUT_RELEASE_BLOCKED');

    // Stream listeners received deltas with no raw secret leakage.
    assert.ok(events.length >= 1);
    const joined = events
      .filter((e) => e.chunk.type === 'text_delta')
      .map((e) => (e.chunk.type === 'text_delta' ? e.chunk.delta : ''))
      .join('');
    assert.ok(!joined.includes(secretVal), `Expected secret redacted from streamed deltas: ${joined}`);
    assert.equal(events[0]!.tenantId, 't1');
    assert.equal(events[0]!.taskId, task.id);
  });
});
