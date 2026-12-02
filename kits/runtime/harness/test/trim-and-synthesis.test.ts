import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BUDGET_PORT, type BudgetPort } from '@neusym/contract-budget';
import {
  EVENT_MODEL_CALLED,
  EXECUTOR_POINTS,
  EXECUTOR_PORT,
  POINT_CONTEXT_BUILD,
  POINT_HARNESS_STEP,
  type ExecutorPort,
  type HarnessStepInput,
  type ModelCalledPayload,
} from '@neusym/contract-executor';
import { MODEL_CONTRACT, type ModelDriver, type ModelMessage, type ModelRequest, type ModelResponse } from '@neusym/contract-model';
import {
  TASKS_PORT,
  type CompleteTaskPayload,
  type CreateTaskInput,
  type RunCheckpoint,
  type RunRecord,
  type TaskRecord,
  type TasksPort,
} from '@neusym/contract-tasks';
import {
  TOOLS_PORT,
  type ToolDescriptor,
  type ToolInvocationRequest,
  type ToolInvocationResult,
  type ToolsPort,
} from '@neusym/contract-tools';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import memoryStoreDriver from '@neusym/driver-store-memory';
import { EMPTY_CONFIG_SCHEMA, type DriverDefinition, type KitDefinition, type RuntimeContext } from '@neusym/sdk';
import { bootKitInIsolation } from '@neusym/testkit';
import harnessKit, {
  buildSynthesisMessages,
  compactMessagesForBudget,
  compactToolContent,
  estimateInputTokens,
  MAX_STEPS_SYNTHESIS_NOTE,
  trimSeenToolMessages,
} from '../src/index.js';

function createRecordingModelDriver(
  handler: (request: ModelRequest, callIndex: number) => ModelResponse
): { driver: DriverDefinition<ModelDriver>; requests: ModelRequest[] } {
  const requests: ModelRequest[] = [];
  const driver: DriverDefinition<ModelDriver> = {
    manifest: {
      id: 'model-recording-test',
      version: '0.1.0',
      port: 'model@1',
      profile: 'test',
      network: false,
      capabilities: ['tool-calling'],
      requires: [],
      configSchema: EMPTY_CONFIG_SCHEMA,
      description: 'Test model driver recording outbound requests.',
    },
    contract: MODEL_CONTRACT,
    create() {
      return {
        id: 'model-recording-test',
        async propose(request) {
          const idx = requests.length;
          requests.push(request);
          return handler(request, idx);
        },
      };
    },
  };
  return { driver, requests };
}

function createStubs(toolResultFactory: (callIndex: number) => ToolInvocationResult) {
  let executor: ExecutorPort | undefined;
  let toolCallCount = 0;
  const tasksMap = new Map<string, TaskRecord>();
  const runsMap = new Map<string, RunRecord>();
  const completions: CompleteTaskPayload[] = [];
  const invocations: ToolInvocationRequest[] = [];
  const toolsList: ToolDescriptor[] = [
    { name: 'fetch_doc', description: 'Fetch document', effect: 'read', inputSchema: { type: 'object', properties: { id: { type: 'string' } } } },
  ];

  const tasksPort: TasksPort = {
    registerExecutor() {},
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
    async getTask(_ctx, taskId) {
      return tasksMap.get(taskId);
    },
    async runTask(ctx, taskId) {
      const task = tasksMap.get(taskId)!;
      const runId = ctx.nextId('run');
      const run: RunRecord = {
        id: runId,
        taskId,
        tenantId: ctx.tenantId,
        status: 'running',
        claimEpoch: 3,
        checkpoint: { step: 0, tainted: false },
        createdAt: ctx.nowIso(),
        updatedAt: ctx.nowIso(),
      };
      runsMap.set(runId, run);
      task.activeRunId = runId;
      task.status = 'running';
      return executor!.executeTask({ ...ctx, taskId, runId }, task, run);
    },
    async saveCheckpoint(_ctx, runId, checkpoint: RunCheckpoint) {
      const run = runsMap.get(runId)!;
      run.checkpoint = checkpoint;
      return run;
    },
    async transitionTask(_ctx, taskId, status, patch = {}) {
      const task = tasksMap.get(taskId)!;
      task.status = status;
      if (patch.haltCode !== undefined) task.haltCode = patch.haltCode;
      if (patch.haltReason !== undefined) task.haltReason = patch.haltReason;
      return task;
    },
    async completeTask(_ctx, taskId, payload) {
      completions.push(payload);
      const task = tasksMap.get(taskId)!;
      task.status = 'completed';
      task.output = payload.output;
      if (task.activeRunId && payload.finalCheckpoint) {
        const run = runsMap.get(task.activeRunId)!;
        run.checkpoint = payload.finalCheckpoint;
        run.status = 'completed';
      }
      return { completed: true, task };
    },
    async getRun(_ctx, runId) {
      return runsMap.get(runId);
    },
    async getLatestRunForTask(_ctx, taskId) {
      return [...runsMap.values()].filter((r) => r.taskId === taskId).at(-1);
    },
  };

  const toolsPort: ToolsPort = {
    registerTool() {},
    listTools() {
      return toolsList;
    },
    getTool(name) {
      return toolsList.find((t) => t.name === name);
    },
    async invoke(_ctx, request) {
      invocations.push(request);
      return toolResultFactory(toolCallCount++);
    },
  };

  return {
    ports: { [TASKS_PORT]: tasksPort, [TOOLS_PORT]: toolsPort },
    invocations,
    setExecutor(exec: ExecutorPort) {
      executor = exec;
    },
    completions,
    runsMap,
  };
}

describe('@neusym/kit-harness trim and max-steps synthesis modules', () => {
  it('trimSeenToolMessages trims earlier oversized tool outputs while preserving the latest turn intact', () => {
    const big1 = 'A'.repeat(600);
    const big2 = 'B'.repeat(600);
    const messages: ModelMessage[] = [
      { role: 'user', content: 'Inspect both docs' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'c1', toolName: 'fetch_doc', args: { id: '1' } }] },
      { role: 'tool', toolCallId: 'c1', name: 'fetch_doc', content: big1 },
      { role: 'assistant', content: '', toolCalls: [{ id: 'c2', toolName: 'fetch_doc', args: { id: '2' } }] },
      { role: 'tool', toolCallId: 'c2', name: 'fetch_doc', content: big2 },
    ];

    const trimmed = trimSeenToolMessages(messages, 200);
    assert.notEqual(trimmed, messages);
    // Earlier tool message (already read by assistant turn 2) is compacted into valid JSON.
    const parsed = JSON.parse(trimmed[2]!.content) as { _trimmed: boolean; originalChars: number; preview: string };
    assert.equal(parsed._trimmed, true);
    assert.equal(parsed.originalChars, 600);
    assert.ok(parsed.preview.startsWith('AAA'));
    // Most recent tool message (fresh for the upcoming model call) is untouched.
    assert.equal(trimmed[4]!.content, big2);
    // Original message array is never mutated.
    assert.equal(messages[2]!.content, big1);
    // Setting maxSeenToolChars to 0 disables trimming.
    assert.equal(trimSeenToolMessages(messages, 0), messages);
    assert.equal(compactToolContent('short', 200), 'short');
  });

  it('buildSynthesisMessages appends MAX_STEPS_SYNTHESIS_NOTE and trims seen tool outputs', () => {
    const messages: ModelMessage[] = [
      { role: 'user', content: 'Summarize' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'c1', toolName: 'fetch_doc', args: { id: '1' } }] },
      { role: 'tool', toolCallId: 'c1', name: 'fetch_doc', content: 'X'.repeat(500) },
      { role: 'assistant', content: 'Still checking...' },
    ];
    const out = buildSynthesisMessages(messages, 150);
    assert.equal(out.length, messages.length + 1);
    assert.equal(out.at(-1)!.role, 'user');
    assert.equal(out.at(-1)!.content, MAX_STEPS_SYNTHESIS_NOTE);
    const parsed = JSON.parse(out[2]!.content) as { _trimmed: boolean };
    assert.equal(parsed._trimmed, true);
  });

  it('harness compacts seen oversized tool outputs in outbound requests while keeping full checkpoint content', async () => {
    const bigPayload = 'Z'.repeat(500);
    const { driver: recModel, requests } = createRecordingModelDriver((_req, idx) => {
      if (idx === 0) {
        return {
          modelId: 'm1',
          toolCalls: [{ id: 'c1', toolName: 'fetch_doc', args: { id: '1' } }],
          usage: { inputTokens: 10, outputTokens: 10, costUsd: 0 },
          finishReason: 'tool_calls',
        };
      }
      if (idx === 1) {
        return {
          modelId: 'm1',
          toolCalls: [{ id: 'c2', toolName: 'fetch_doc', args: { id: '2' } }],
          usage: { inputTokens: 10, outputTokens: 10, costUsd: 0 },
          finishReason: 'tool_calls',
        };
      }
      return {
        modelId: 'm1',
        text: 'Both documents inspected.',
        toolCalls: [],
        usage: { inputTokens: 10, outputTokens: 10, costUsd: 0 },
        finishReason: 'stop',
      };
    });

    const stubs = createStubs(() => ({ status: 'ok', data: { body: bigPayload }, untrusted: false }));
    const harness = await bootKitInIsolation(harnessKit, {
      kitConfig: { maxSteps: 5, maxSeenToolChars: 180 },
      driverDefinitions: new Map<string, DriverDefinition>([
        ['store', memoryStoreDriver],
        ['bus', inprocBusDriver],
        ['model', recModel],
      ]),
      stubPorts: stubs.ports,
    });
    try {
      stubs.setExecutor(harness.kernel.requirePort<ExecutorPort>(EXECUTOR_PORT));
      const ctx: RuntimeContext = harness.kernel.createContext({ tenantId: 't1', actorId: 'u1' });
      const tasks = harness.kernel.requirePort<TasksPort>(TASKS_PORT);
      const task = await tasks.createTask(ctx, { prompt: 'Check two docs' });
      const final = await tasks.runTask(ctx, task.id);

      assert.equal(final.status, 'completed');
      assert.equal(requests.length, 3);
      // On call #2 (step 1), c1 was fresh -> sent in full.
      const call1Tool = requests[1]!.messages.find((m) => m.role === 'tool' && m.toolCallId === 'c1')!;
      assert.ok(call1Tool.content.includes(bigPayload));
      // On call #3 (step 2), c1 was already seen -> trimmed; c2 is fresh -> sent in full.
      const call2Tool1 = requests[2]!.messages.find((m) => m.role === 'tool' && m.toolCallId === 'c1')!;
      const call2Tool2 = requests[2]!.messages.find((m) => m.role === 'tool' && m.toolCallId === 'c2')!;
      assert.equal((JSON.parse(call2Tool1.content) as { _trimmed?: boolean })._trimmed, true);
      assert.ok(call2Tool2.content.includes(bigPayload));
      // Stored checkpoint still retains the full untrimmed payload.
      const run = [...stubs.runsMap.values()][0]!;
      const savedMessages = (run.checkpoint.executorState as { messages: ModelMessage[] }).messages;
      assert.ok(savedMessages.find((m) => m.toolCallId === 'c1')!.content.includes(bigPayload));
    } finally {
      await harness.stop();
    }
  });

  it('synthesizeOnMaxSteps runs one tools-off synthesis call through completeTask when maxSteps is hit', async () => {
    const { driver: recModel, requests } = createRecordingModelDriver((req, idx) => {
      if (idx === 0) {
        return {
          modelId: 'm1',
          toolCalls: [{ id: 'c1', toolName: 'fetch_doc', args: { id: '1' } }],
          usage: { inputTokens: 10, outputTokens: 10, costUsd: 0 },
          finishReason: 'tool_calls',
        };
      }
      // Final synthesis call must have tools disabled and carry MAX_STEPS_SYNTHESIS_NOTE.
      assert.equal(req.tools, undefined);
      assert.equal(req.messages.at(-1)!.content, MAX_STEPS_SYNTHESIS_NOTE);
      return {
        modelId: 'm1',
        text: 'Synthesized answer from gathered doc.',
        toolCalls: [],
        usage: { inputTokens: 12, outputTokens: 8, costUsd: 0 },
        finishReason: 'stop',
      };
    });

    const stubs = createStubs(() => ({ status: 'ok', data: { metric: 42 }, untrusted: false }));
    const harness = await bootKitInIsolation(harnessKit, {
      kitConfig: { maxSteps: 1, synthesizeOnMaxSteps: true },
      driverDefinitions: new Map<string, DriverDefinition>([
        ['store', memoryStoreDriver],
        ['bus', inprocBusDriver],
        ['model', recModel],
      ]),
      stubPorts: stubs.ports,
    });
    try {
      stubs.setExecutor(harness.kernel.requirePort<ExecutorPort>(EXECUTOR_PORT));
      const ctx: RuntimeContext = harness.kernel.createContext({ tenantId: 't1', actorId: 'u1' });
      const tasks = harness.kernel.requirePort<TasksPort>(TASKS_PORT);
      const task = await tasks.createTask(ctx, { prompt: 'Gather and answer' });
      const final = await tasks.runTask(ctx, task.id);

      assert.equal(final.status, 'completed');
      assert.equal(final.output, 'Synthesized answer from gathered doc.');
      assert.equal(requests.length, 2);
      assert.equal(stubs.completions.length, 1);
      assert.deepEqual(stubs.completions[0]!.evidenceIds, ['c1']);
    } finally {
      await harness.stop();
    }
  });

  it('billingMode=external-proxy skips local budget billing, sets skipReservation, emits billingDelegated, and forwards callerMetadata', async () => {
    const { driver: recModel, requests } = createRecordingModelDriver(() => ({
      modelId: 'm1',
      text: 'Delegated answer.',
      toolCalls: [],
      usage: { inputTokens: 15, outputTokens: 10, costUsd: 0.05 },
      finishReason: 'stop',
    }));

    const budgetCalls: string[] = [];
    const budgetStub: BudgetPort = {
      async setScopeBudget() {
        throw new Error('unexpected');
      },
      async getScopeBudget() {
        return undefined;
      },
      async setKillSwitch() {
        throw new Error('unexpected');
      },
      async isKillSwitchEnabled() {
        return false;
      },
      async recordModelUsage() {
        budgetCalls.push('recordModelUsage');
        return undefined;
      },
      async releaseTokenReservation() {
        budgetCalls.push('releaseTokenReservation');
      },
    };

    const observedStepInputs: HarnessStepInput[] = [];
    const stubs = createStubs(() => ({ status: 'ok', data: {}, untrusted: false }));
    const harness = await bootKitInIsolation(harnessKit, {
      kitConfig: { maxSteps: 3, billingMode: 'external-proxy' },
      driverDefinitions: new Map<string, DriverDefinition>([
        ['store', memoryStoreDriver],
        ['bus', inprocBusDriver],
        ['model', recModel],
      ]),
      stubPorts: { ...stubs.ports, [BUDGET_PORT]: budgetStub },
      extraKits: [
        {
          manifest: {
            id: 'step-observer',
            version: '0.1.0',
            needs: { minLevel: 'review' },
            provides: [],
            requires: [],
            optional: [],
            owns: [],
            collections: [],
            runs: [],
            contributes: [{ point: POINT_HARNESS_STEP, kind: 'guard', stage: 'observe', phase: 'budget' }],
            events: { publishes: [], listens: [] },
            configSchema: EMPTY_CONFIG_SCHEMA,
          },
          create() {
            return {
              guards: {
                observe(_evalCtx, input: unknown) {
                  observedStepInputs.push(input as HarnessStepInput);
                  return { decision: 'allow' as const };
                },
              },
            };
          },
        },
      ],
    });
    try {
      stubs.setExecutor(harness.kernel.requirePort<ExecutorPort>(EXECUTOR_PORT));
      const ctx: RuntimeContext = harness.kernel.createContext({ tenantId: 't1', actorId: 'u1' });
      const tasks = harness.kernel.requirePort<TasksPort>(TASKS_PORT);
      const task = await tasks.createTask(ctx, { prompt: 'Run under external proxy' });
      const final = await tasks.runTask(ctx, task.id);

      assert.equal(final.status, 'completed');
      assert.deepEqual(budgetCalls, []);
      assert.equal(observedStepInputs.length, 1);
      assert.equal(observedStepInputs[0]!.skipReservation, true);

      assert.equal(requests.length, 1);
      assert.deepEqual(requests[0]!.callerMetadata, {
        claimEpoch: '3',
        budgetScopeId: task.id,
      });

      const events = await harness.store.readEvents({ tenantId: 't1' });
      const modelCalled = events.find((e) => e.type === EVENT_MODEL_CALLED);
      assert.ok(modelCalled);
      const payload = modelCalled.payload as ModelCalledPayload;
      assert.equal(payload.billingDelegated, true);
    } finally {
      await harness.stop();
    }
  });

  it('compactToolContent preserves structured JSON status and top-level data summary', () => {
    const raw = JSON.stringify({
      status: 'ok',
      untrusted: false,
      data: {
        invoiceId: 'inv-42',
        totalCents: 19900,
        items: [1, 2, 3, 4],
        blob: 'X'.repeat(800),
      },
    });
    const compacted = JSON.parse(compactToolContent(raw, 300)) as {
      _trimmed: boolean;
      originalChars: number;
      summary: { status: string; untrusted: boolean; dataSummary: Record<string, unknown> };
      preview: string;
    };
    assert.equal(compacted._trimmed, true);
    assert.equal(compacted.originalChars, raw.length);
    assert.equal(compacted.summary.status, 'ok');
    assert.equal(compacted.summary.untrusted, false);
    assert.equal(compacted.summary.dataSummary.invoiceId, 'inv-42');
    assert.equal(compacted.summary.dataSummary.totalCents, 19900);
    assert.equal(compacted.summary.dataSummary.items, '[array:4]');
  });

  it('compactMessagesForBudget folds older turns into a user summary without breaking assistant/tool pairs or mutating checkpoints', async () => {
    const messages: ModelMessage[] = [
      { role: 'system', content: 'Follow verification policy strictly.' },
      { role: 'user', content: 'Audit five vendor invoices.' },
    ];
    for (let i = 1; i <= 5; i++) {
      messages.push({
        role: 'assistant',
        content: `Checking invoice ${i}`,
        toolCalls: [{ id: `c${i}`, toolName: 'fetch_doc', args: { id: `inv-${i}` } }],
      });
      messages.push({
        role: 'tool',
        toolCallId: `c${i}`,
        name: 'fetch_doc',
        content: JSON.stringify({ status: 'ok', data: { id: `inv-${i}`, notes: `note-${i}-` + 'W'.repeat(600) } }),
      });
    }

    const beforeTokens = estimateInputTokens({ messages });
    const compacted = compactMessagesForBudget(messages, {
      maxSeenToolChars: 4000,
      maxContextTokens: 450,
      keepRecentTurns: 2,
    });
    const afterTokens = estimateInputTokens({ messages: compacted });
    assert.ok(afterTokens < beforeTokens, `expected compacted tokens (${afterTokens}) < raw (${beforeTokens})`);
    assert.ok(afterTokens <= 450, `expected compacted tokens (${afterTokens}) <= budget 450`);
    // System instruction & initial prompt stay intact.
    assert.equal(compacted[0]!.role, 'system');
    assert.equal(compacted[1]!.content, 'Audit five vendor invoices.');
    // Folded summary is inserted as `user` (never `system`) and preserves tool names/statuses.
    const summaryMsg = compacted.find((m) => m.content.startsWith('[compacted conversation summary:'));
    assert.ok(summaryMsg);
    assert.equal(summaryMsg.role, 'user');
    assert.ok(summaryMsg.content.includes('fetch_doc'));
    assert.ok(summaryMsg.content.includes('ok'));
    // Latest fresh tool result (c5) remains intact and paired with its assistant turn.
    const lastTool = compacted.at(-1)!;
    assert.equal(lastTool.role, 'tool');
    assert.equal(lastTool.toolCallId, 'c5');
    assert.ok(lastTool.content.includes('note-5-'));

    // End-to-end harness run with tight maxContextTokens: outbound prompt compacts while checkpoint stays full.
    const { driver: recModel, requests } = createRecordingModelDriver((_req, idx) => {
      if (idx < 4) {
        return {
          modelId: 'm1',
          toolCalls: [{ id: `call-${idx + 1}`, toolName: 'fetch_doc', args: { id: String(idx + 1) } }],
          usage: { inputTokens: 40, outputTokens: 15, costUsd: 0 },
          finishReason: 'tool_calls',
        };
      }
      return {
        modelId: 'm1',
        text: 'All 4 invoices audited.',
        toolCalls: [],
        usage: { inputTokens: 40, outputTokens: 15, costUsd: 0 },
        finishReason: 'stop',
      };
    });

    const stubs = createStubs((n) => ({
      status: 'ok',
      data: { id: `doc-${n + 1}`, body: `CHUNK_${n + 1}_` + 'Q'.repeat(700) },
      untrusted: false,
    }));
    const harness = await bootKitInIsolation(harnessKit, {
      kitConfig: { maxSteps: 6, maxSeenToolChars: 4000, maxContextTokens: 450, keepRecentTurns: 1 },
      driverDefinitions: new Map<string, DriverDefinition>([
        ['store', memoryStoreDriver],
        ['bus', inprocBusDriver],
        ['model', recModel],
      ]),
      stubPorts: stubs.ports,
    });
    try {
      stubs.setExecutor(harness.kernel.requirePort<ExecutorPort>(EXECUTOR_PORT));
      const ctx: RuntimeContext = harness.kernel.createContext({ tenantId: 't1', actorId: 'u1' });
      const tasks = harness.kernel.requirePort<TasksPort>(TASKS_PORT);
      const task = await tasks.createTask(ctx, { prompt: 'Audit 4 docs' });
      const final = await tasks.runTask(ctx, task.id);

      assert.equal(final.status, 'completed');
      assert.equal(requests.length, 5);
      const lastOutbound = requests[4]!.messages;
      assert.ok(lastOutbound.some((m) => m.content.startsWith('[compacted conversation summary:')));
      // Checkpoint retains all 4 full unmodified tool results and all 4 observations!
      const run = [...stubs.runsMap.values()][0]!;
      assert.equal(run.checkpoint.observations?.length, 4);
      const savedMessages = (run.checkpoint.executorState as { messages: ModelMessage[] }).messages;
      assert.ok(savedMessages.find((m) => m.toolCallId === 'call-1')!.content.includes('CHUNK_1_' + 'Q'.repeat(700)));
    } finally {
      await harness.stop();
    }
  });
  it('taints the run when compaction refreshes untrusted context, before the next model call or tool call', async () => {
    let collected = 0;
    // A working-state ledger written during the folded turns now holds an untrusted entry.
    const ledgerKit: KitDefinition = {
      manifest: {
        id: 'ledger-helper',
        version: '0.1.0',
        needs: { minLevel: 'review' },
        provides: [],
        requires: [],
        optional: [],
        owns: [],
        collections: [],
        runs: [],
        contributes: [{ point: POINT_CONTEXT_BUILD, kind: 'collect', stage: 'ledger', phase: 'knowledge' }],
        events: { publishes: [], listens: [] },
        configSchema: EMPTY_CONFIG_SCHEMA,
      },
      contracts: { points: EXECUTOR_POINTS },
      create: () => ({
        collectors: {
          ledger: (ctx: RuntimeContext) => {
            collected++;
            return collected === 1
              ? [{ id: 'ledger', source: 'system', tenantId: ctx.tenantId, kind: 'working-state', content: 'empty' }]
              : [
                  {
                    id: 'ledger',
                    source: 'working-state',
                    tenantId: ctx.tenantId,
                    kind: 'working-state',
                    content: 'note copied from a fetched page',
                    tainted: true,
                  },
                ];
          },
        },
      }),
    };
    const { driver: recModel, requests } = createRecordingModelDriver((_req, idx) =>
      idx < 4
        ? {
            modelId: 'm1',
            toolCalls: [{ id: `call-${idx + 1}`, toolName: 'fetch_doc', args: { id: String(idx + 1) } }],
            usage: { inputTokens: 40, outputTokens: 15, costUsd: 0 },
            finishReason: 'tool_calls',
          }
        : {
            modelId: 'm1',
            text: 'Done.',
            toolCalls: [],
            usage: { inputTokens: 40, outputTokens: 15, costUsd: 0 },
            finishReason: 'stop',
          }
    );
    const stubs = createStubs((n) => ({
      status: 'ok',
      data: { id: `doc-${n + 1}`, body: `CHUNK_${n + 1}_` + 'Q'.repeat(700) },
      untrusted: false,
    }));
    const harness = await bootKitInIsolation(harnessKit, {
      kitConfig: { maxSteps: 6, maxSeenToolChars: 4000, maxContextTokens: 450, keepRecentTurns: 1 },
      driverDefinitions: new Map<string, DriverDefinition>([
        ['store', memoryStoreDriver],
        ['bus', inprocBusDriver],
        ['model', recModel],
      ]),
      stubPorts: stubs.ports,
      extraKits: [ledgerKit],
    });
    try {
      stubs.setExecutor(harness.kernel.requirePort<ExecutorPort>(EXECUTOR_PORT));
      const ctx: RuntimeContext = harness.kernel.createContext({ tenantId: 't1', actorId: 'u1' });
      const tasks = harness.kernel.requirePort<TasksPort>(TASKS_PORT);
      const task = await tasks.createTask(ctx, { prompt: 'Audit 4 docs' });
      const final = await tasks.runTask(ctx, task.id);
      assert.equal(final.status, 'completed');

      // The refreshed entry reached the model as untrusted reference data...
      const refreshedAt = requests.findIndex((r) =>
        r.messages.some((m) => m.content.startsWith('[untrusted context:working-state:working-state]'))
      );
      assert.ok(refreshedAt > 0, 'compaction refreshed the ledger');
      // ...the tool calls before it were clean, every call from that step on is tainted...
      assert.equal(stubs.invocations[0]!.tainted, false);
      assert.ok(stubs.invocations.length > refreshedAt);
      for (const later of stubs.invocations.slice(refreshedAt)) assert.equal(later.tainted, true);
      // ...and the run's checkpoint says so.
      const run = [...stubs.runsMap.values()][0]!;
      assert.equal(run.checkpoint.tainted, true);
    } finally {
      await harness.stop();
    }
  });
});
