import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BLOBS_PORT, type BlobsDriver } from '@neusym/contract-blobs';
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
import { REDACTOR_PORT, type RedactorPort } from '@neusym/contract-redactor';
import {
  TASKS_PORT,
  type CreateTaskInput,
  type RunCheckpoint,
  type RunRecord,
  type TaskRecord,
  type TasksPort,
} from '@neusym/contract-tasks';
import { TOOLS_PORT, type ToolsPort } from '@neusym/contract-tools';
import memoryBlobsDriver from '@neusym/driver-blobs-memory';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import scriptedModelDriver, { type ScriptedModel, type ScriptedTurn } from '@neusym/driver-model-scripted';
import memoryStoreDriver from '@neusym/driver-store-memory';
import type { DriverDefinition } from '@neusym/sdk';
import { bootKitInIsolation, type BaseplateHarness } from '@neusym/testkit';
import harnessKit from '../src/index.js';
import { createStreamChannelRedactor, MAX_STREAM_HOLDBACK_CHARS } from '../src/stream-redactor.js';

function makeDrivers(): Map<string, DriverDefinition> {
  return new Map<string, DriverDefinition>([
    ['store', memoryStoreDriver],
    ['bus', inprocBusDriver],
    ['model', scriptedModelDriver],
    ['blobs', memoryBlobsDriver],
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

  const secretsPort: RedactorPort = {
    async warmTenant() {},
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
      driverDefinitions: makeDrivers(),
      stubPorts: { [TASKS_PORT]: stubs.tasksPort, [TOOLS_PORT]: stubs.toolsPort, [REDACTOR_PORT]: stubs.secretsPort },
      runtimeOverrides: { model: { turns } },
    });
    stubs.bind(h);

    const blobs = h.kernel.requirePort<BlobsDriver>(BLOBS_PORT);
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
      driverDefinitions: makeDrivers(),
      stubPorts: { [TASKS_PORT]: stubs.tasksPort, [TOOLS_PORT]: stubs.toolsPort },
      kitConfig: { maxAttachmentBytes: 1024 },
      runtimeOverrides: { model: { turns: [{ text: 'should not run' }] } },
    });
    stubs.bind(h);

    const blobs = h.kernel.requirePort<BlobsDriver>(BLOBS_PORT);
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
      driverDefinitions: makeDrivers(),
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

  it('redacts streamed deltas via redactor@1 and still enforces output.release on completion', async () => {
    const secretVal = 'sk-secret-token-999';
    const stubs = makeStubs({ refuseCompletion: true, redactSecret: secretVal });
    const h = await bootKitInIsolation(harnessKit, {
      driverDefinitions: makeDrivers(),
      stubPorts: { [TASKS_PORT]: stubs.tasksPort, [TOOLS_PORT]: stubs.toolsPort, [REDACTOR_PORT]: stubs.secretsPort },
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

  it('redacts >128-char JWTs, multi-word secrets, PEM keys, and variable-length API keys across small deltas without corrupting trailing text or going O(N^2)', () => {
    const streamChunks = (
      full: string,
      chunkSize: number,
      redactText: (s: string) => string,
      getMinHoldback: () => number = () => 0
    ): string => {
      const redactor = createStreamChannelRedactor(redactText, getMinHoldback);
      let out = '';
      for (let i = 0; i < full.length; i += chunkSize) {
        out += redactor.push(full.slice(i, i + chunkSize));
      }
      out += redactor.flush();
      return out;
    };

    // 1. 205-char JWT streamed in 10-char chunks — works even without maxSecretLength
    const jwt = 'eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.' + 'A'.repeat(168);
    const trailing = ' and here is the important conclusion after the token!';
    const jwtText = `Hello user, token is: ${jwt}${trailing}`;
    const jwtRedactedNoHint = streamChunks(jwtText, 10, (s) => s.replaceAll(jwt, '[REDACTED]'));
    assert.equal(jwtRedactedNoHint, `Hello user, token is: [REDACTED]${trailing}`);
    const jwtRedactedWithHint = streamChunks(
      jwtText,
      10,
      (s) => s.replaceAll(jwt, '[REDACTED]'),
      () => jwt.length
    );
    assert.equal(jwtRedactedWithHint, `Hello user, token is: [REDACTED]${trailing}`);

    // 2. 260-char multi-word secret containing spaces, dynamically sized via maxSecretLength
    const multiWordSecret = Array.from({ length: 26 }, (_, i) => `word${String(i).padStart(2, '0')}secret`).join(' ');
    assert.ok(multiWordSecret.length > 200);
    const multiWordInput = `${'prefix prose '.repeat(25)}secret="${multiWordSecret}" trailing conclusion remains intact!`;
    const multiWordOut = streamChunks(
      multiWordInput,
      10,
      (s) => s.replaceAll(multiWordSecret, '[REDACTED]'),
      () => multiWordSecret.length
    );
    assert.equal(multiWordOut, `${'prefix prose '.repeat(25)}secret="[REDACTED]" trailing conclusion remains intact!`);

    // 3. ~2,000-char PEM private key streamed in 20-char chunks
    const pemRe = /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/g;
    const pemKey = `-----BEGIN RSA PRIVATE KEY-----\n${'MIIEowIBAAKCAQEA'.repeat(120)}\n-----END RSA PRIVATE KEY-----`;
    const pemInput = `${'intro text '.repeat(20)}${pemKey}\nAfter PEM key everything survives.`;
    const pemOut = streamChunks(pemInput, 20, (s) => s.replace(pemRe, '[REDACTED]'));
    assert.equal(pemOut, `${'intro text '.repeat(20)}[REDACTED]\nAfter PEM key everything survives.`);

    // 4. Variable-length API key (`sk-proj-...`, 164 chars) split past its 24-char minimum match
    const apiKeyRe = /\bsk-(?:proj|ant|live|test)-[A-Za-z0-9_-]{24,}\b/g;
    const apiKey = `sk-proj-${'X'.repeat(80)}${'Y'.repeat(76)}`;
    const apiInput = `${'leading words '.repeat(20)}key=${apiKey} done!`;
    const apiOut = streamChunks(apiInput, 10, (s) => s.replace(apiKeyRe, '[REDACTED]'));
    assert.equal(apiOut, `${'leading words '.repeat(20)}key=[REDACTED] done!`);

    // 5. Linear complexity: 20 KB stream in 10-char chunks scans bounded windows, not O(N^2)
    let scannedChars = 0;
    const largeProse = 'hello world streaming text '.repeat(800); // ~21.6 KB
    const largeOut = streamChunks(largeProse, 10, (s) => {
      scannedChars += s.length;
      return s;
    });
    assert.equal(largeOut, largeProse);
    // O(N^2) would scan ~23M chars for 21.6 KB in 10-char chunks; sliding window stays well under 2M.
    assert.ok(scannedChars < 2_000_000, `expected linear redaction work, scanned ${scannedChars} chars`);

    // 6. Bounded buffer on pathological 100 KB stream with no whitespace
    let emittedDuringPush = 0;
    const bounded = createStreamChannelRedactor((s) => s);
    const chunk = 'z'.repeat(1_000);
    for (let i = 0; i < 100; i++) {
      emittedDuringPush += bounded.push(chunk).length;
    }
    const tail = bounded.flush();
    assert.ok(emittedDuringPush >= 100_000 - MAX_STREAM_HOLDBACK_CHARS, 'flushes before growing unbounded');
    assert.equal(emittedDuringPush + tail.length, 100_000);
  });
});
