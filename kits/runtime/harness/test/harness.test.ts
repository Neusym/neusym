import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BUDGET_PORT, type BudgetLedger, type BudgetPort } from '@nsym/contract-budget';
import { buildExecutorContractCases, EVENT_MODEL_CALLED, EXECUTOR_POINTS, EXECUTOR_PORT, type ExecutorPort, type ModelCalledPayload, POINT_CONTEXT_BUILD } from '@nsym/contract-executor';
import { SECRETS_PORT, type SecretsPort } from '@nsym/contract-secrets';
import {
  TASKS_PORT,
  type CompleteTaskPayload,
  type CreateTaskInput,
  type RunCheckpoint,
  type RunRecord,
  type TaskRecord,
  type TasksPort,
} from '@nsym/contract-tasks';
import { TOOLS_PORT, type ToolDescriptor, type ToolInvocationResult, type ToolsPort } from '@nsym/contract-tools';
import inprocBusEngine from '@nsym/engine-bus-inproc';
import scriptedModelEngine, { type ScriptedModel, type ScriptedTurn } from '@nsym/engine-model-scripted';
import memoryStoreEngine from '@nsym/engine-store-memory';
import { EMPTY_CONFIG_SCHEMA, type EngineDefinition, type KitDefinition, type RuntimeContext } from '@nsym/sdk';
import { bootKitInIsolation, type BaseplateHarness } from '@nsym/testkit';
import harnessKit, { type RunManifest } from '../src/index.js';

function engines(): Map<string, EngineDefinition> {
  return new Map<string, EngineDefinition>([
    ['store', memoryStoreEngine],
    ['bus', inprocBusEngine],
    ['model', scriptedModelEngine],
  ]);
}

type Executor = ExecutorPort;

/** The conversation the harness keeps in its own checkpoint state (`harness/1`). */
function harnessMessages(checkpoint: RunCheckpoint | undefined): readonly { role: string; content: string }[] {
  const state = checkpoint?.executorState as { format?: string; messages?: { role: string; content: string }[] } | undefined;
  assert.equal(state?.format, 'harness/1');
  return state?.messages ?? [];
}

/** In-memory tasks@1 and tools@1 stand-ins; the harness under test is reached through executor@1. */
function createStubs(
  toolResult: ToolInvocationResult = { status: 'ok', data: { echo: true }, untrusted: false },
  evidenceFields?: readonly string[]
) {
  let executor: Executor | undefined;
  const tasksMap = new Map<string, TaskRecord>();
  const runsMap = new Map<string, RunRecord>();
  const completions: CompleteTaskPayload[] = [];
  const toolsList: ToolDescriptor[] = [{
    name: 'ping', description: 'Ping', effect: 'read', inputSchema: { type: 'object', properties: {} },
    ...(evidenceFields ? { dataContract: { evidenceFields } } : {}),
  }];

  const tasksPort: TasksPort = {
    async createTask(ctx, input: CreateTaskInput) {
      const id = input.id ?? ctx.nextId('task');
      const task: TaskRecord = {
        id,
        tenantId: ctx.tenantId,
        status: 'queued',
        prompt: input.prompt,
        contextItems: input.contextItems ?? [],
        ...(input.outputSchema ? { outputSchema: input.outputSchema } : {}),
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
      completions.push(payload);
      const updated: TaskRecord = {
        ...tasksMap.get(taskId)!,
        status: 'completed',
        output: payload.output,
        structuredOutput: payload.structuredOutput,
        evidenceIds: payload.evidenceIds,
      };
      tasksMap.set(taskId, updated);
      return { completed: true, task: updated };
    },
    registerExecutor() {
      throw new Error('the harness provides executor@1 and never registers');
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
    registerTool() {
      throw new Error('not used');
    },
    listTools: () => toolsList,
    getTool: (name) => toolsList.find((t) => t.name === name),
    async invoke() {
      return toolResult;
    },
  };

  return {
    tasksPort,
    toolsPort,
    completions,
    runsMap,
    bind(h: BaseplateHarness) {
      executor = h.kernel.requirePort<Executor>(EXECUTOR_PORT);
    },
  };
}

async function bootHarness(
  stubs: ReturnType<typeof createStubs>,
  turns: ScriptedTurn[],
  extra: { kitConfig?: Record<string, unknown>; stubPorts?: Record<string, unknown>; extraKits?: KitDefinition[] } = {}
) {
  const h = await bootKitInIsolation(harnessKit, {
    engineDefinitions: engines(),
    stubPorts: { [TASKS_PORT]: stubs.tasksPort, [TOOLS_PORT]: stubs.toolsPort, ...extra.stubPorts },
    runtimeOverrides: { model: { turns } },
    kitConfig: extra.kitConfig,
    extraKits: extra.extraKits,
  });
  stubs.bind(h);
  const ctx = h.kernel.createContext({ tenantId: 't1' });
  return { h, ctx, model: h.kernel.requirePort<ScriptedModel>('model@1') };
}

describe('@nsym/kit-harness (standalone)', () => {
  for (const tc of buildExecutorContractCases(async () => {
    const stubs = createStubs();
    const { h, ctx } = await bootHarness(stubs, [{ text: 'Contract answer.' }]);
    return {
      executor: h.kernel.requirePort<Executor>(EXECUTOR_PORT),
      ctx,
      async prepare() {
        const task = await stubs.tasksPort.createTask(ctx, { prompt: 'p' });
        const run: RunRecord = {
          id: 'run-contract',
          taskId: task.id,
          tenantId: 't1',
          status: 'running',
          checkpoint: { step: 0, tainted: false },
          createdAt: ctx.nowIso(),
          updatedAt: ctx.nowIso(),
        };
        stubs.runsMap.set(run.id, run);
        return { task, run };
      },
      cleanup: () => h.stop(),
    };
  })) {
    it(`executor@1 contract: ${tc.name}`, () => tc.run());
  }

  it('provides executor@1, runs the model loop, emits model.called, and enforces maxSteps & loopRepeatThreshold', async () => {
    const stubs = createStubs();
    const { h, ctx } = await bootHarness(
      stubs,
      [{ toolCalls: [{ id: 'tc1', toolName: 'ping', args: { x: 1 } }] }, { text: 'All good.' }],
      { kitConfig: { maxSteps: 5, loopRepeatThreshold: 2 } }
    );
    const task = await stubs.tasksPort.createTask(ctx, { prompt: 'Say hello' });
    const done = await stubs.tasksPort.runTask(ctx, task.id);
    assert.equal(done.status, 'completed');
    assert.equal(done.output, 'All good.');
    // The answer cites the tool observation, and the final checkpoint goes to completeTask (one commit).
    assert.deepEqual(stubs.completions[0]!.evidenceIds, ['tc1']);
    assert.equal(harnessMessages(stubs.completions[0]!.finalCheckpoint).at(-1)?.content, 'All good.');
    assert.equal(stubs.completions[0]!.finalCheckpoint?.observations?.[0]?.status, 'ok');

    const events = await h.store.readEvents({ tenantId: 't1' });
    assert.equal(events.filter((e) => e.type === EVENT_MODEL_CALLED).length, 2);
    await h.stop();

    // Loop repeat threshold from configSchema halts on 2 repeated tool steps
    const loopStubs = createStubs();
    const loop = await bootHarness(
      loopStubs,
      [{ toolCalls: [{ id: 'a', toolName: 'ping', args: {} }] }, { toolCalls: [{ id: 'b', toolName: 'ping', args: {} }] }],
      { kitConfig: { loopRepeatThreshold: 2 } }
    );
    const t2 = await loopStubs.tasksPort.createTask(loop.ctx, { prompt: 'loop' });
    const halted = await loopStubs.tasksPort.runTask(loop.ctx, t2.id);
    assert.equal(halted.status, 'halted');
    assert.equal(halted.haltCode, 'LOOP_DETECTED');
    await loop.h.stop();
  });

  it('refuses to resume a run checkpointed in a state format it does not read', async () => {
    const stubs = createStubs();
    const { h, ctx } = await bootHarness(stubs, [{ text: 'never asked' }]);
    const task = await stubs.tasksPort.createTask(ctx, { prompt: 'p' });
    const run: RunRecord = {
      id: 'run-foreign',
      taskId: task.id,
      tenantId: 't1',
      status: 'running',
      checkpoint: { step: 3, tainted: false, executorState: { format: 'other-executor/2', plan: [] } },
      createdAt: ctx.nowIso(),
      updatedAt: ctx.nowIso(),
    };
    const result = await h.kernel.requirePort<Executor>(EXECUTOR_PORT).executeTask(ctx, task, run);
    assert.equal(result.status, 'failed');
    assert.equal(result.haltCode, 'EXECUTOR_STATE_UNRECOGNIZED');
    assert.equal(h.kernel.requirePort<ScriptedModel>('model@1').getCalls().length, 0);
    await h.stop();
  });

  it('never completes a truncated or empty model turn', async () => {
    const stubs = createStubs();
    const { h, ctx } = await bootHarness(stubs, [
      { text: 'The status is', finishReason: 'length' },
      { text: '   ' },
    ]);
    const truncated = await stubs.tasksPort.runTask(ctx, (await stubs.tasksPort.createTask(ctx, { prompt: 'a' })).id);
    assert.equal(truncated.status, 'failed');
    assert.equal(truncated.haltCode, 'MODEL_OUTPUT_TRUNCATED');

    const empty = await stubs.tasksPort.runTask(ctx, (await stubs.tasksPort.createTask(ctx, { prompt: 'b' })).id);
    assert.equal(empty.status, 'failed');
    assert.equal(empty.haltCode, 'EMPTY_MODEL_OUTPUT');
    assert.equal(stubs.completions.length, 0);
    await h.stop();
  });

  it('asks for the task outputSchema and feeds a mismatching reply back instead of completing with it', async () => {
    const stubs = createStubs();
    const { h, ctx, model } = await bootHarness(stubs, [
      { text: '{"status":"fine"}', structured: { status: 'fine' } },
      { text: '{"status":"ok"}', structured: { status: 'ok' } },
    ]);
    const outputSchema = {
      type: 'object',
      required: ['status'],
      properties: { status: { type: 'string', enum: ['ok', 'broken'] } },
    };
    const task = await stubs.tasksPort.createTask(ctx, { prompt: 'Report status as JSON', outputSchema });
    const done = await stubs.tasksPort.runTask(ctx, task.id);

    assert.equal(done.status, 'completed');
    assert.deepEqual(done.structuredOutput, { status: 'ok' });
    assert.equal(stubs.completions.length, 1);
    const calls = model.getCalls();
    assert.deepEqual(calls[0]!.request.responseSchema, outputSchema);
    assert.match(calls[1]!.request.messages.at(-1)!.content, /does not match the required output schema/);
    await h.stop();

    // If the final allowed step still misses the schema, fail with OUTPUT_SCHEMA_INVALID (not MAX_STEPS_EXCEEDED).
    const exhaustStubs = createStubs();
    const exhaust = await bootHarness(
      exhaustStubs,
      [{ text: '{"status":"fine"}', structured: { status: 'fine' } }],
      { kitConfig: { maxSteps: 1 } }
    );
    const t2 = await exhaustStubs.tasksPort.createTask(exhaust.ctx, { prompt: 'Report status', outputSchema });
    const failed = await exhaustStubs.tasksPort.runTask(exhaust.ctx, t2.id);
    assert.equal(failed.status, 'failed');
    assert.equal(failed.haltCode, 'OUTPUT_SCHEMA_INVALID');
    assert.equal(exhaustStubs.completions.length, 0);
    await exhaust.h.stop();

    // A model engine that returns JSON in `text` without populating `structured` still validates and completes.
    const textJsonStubs = createStubs();
    const textJson = await bootHarness(textJsonStubs, [{ text: '{"status":"ok"}' }]);
    const t3 = await textJsonStubs.tasksPort.createTask(textJson.ctx, { prompt: 'Report status', outputSchema });
    const parsedDone = await textJsonStubs.tasksPort.runTask(textJson.ctx, t3.id);
    assert.equal(parsedDone.status, 'completed');
    assert.deepEqual(parsedDone.structuredOutput, { status: 'ok' });
    await textJson.h.stop();
  });

  it('charges model usage to the budget before the next step and caps the request to the tokens left', async () => {
    const charged: Array<{ scopeId: string; usageKey: string; tokens: number }> = [];
    let used = 0;
    const ledger = (): BudgetLedger => ({
      scopeId: 's',
      limits: { maxTokens: 1_000 },
      usedSteps: 0,
      usedActions: 0,
      usedTokens: used,
      usedCostUsd: 0,
    });
    const budget: BudgetPort = {
      setScopeBudget: async () => ledger(),
      getScopeBudget: async () => ledger(),
      setKillSwitch: async () => {},
      isKillSwitchEnabled: async () => false,
      async recordModelUsage(_ctx, scopeId, usage, usageKey) {
        used += usage.inputTokens + usage.outputTokens;
        charged.push({ scopeId, usageKey, tokens: usage.inputTokens + usage.outputTokens });
        return ledger();
      },
    };
    const stubs = createStubs();
    const usage = { inputTokens: 100, outputTokens: 40, costUsd: 0 };
    const { h, ctx, model } = await bootHarness(
      stubs,
      [{ toolCalls: [{ id: 'tc1', toolName: 'ping', args: {} }], usage }, { text: 'done', usage }],
      { stubPorts: { [BUDGET_PORT]: budget } }
    );
    const task = await stubs.tasksPort.createTask(ctx, { prompt: 'p' });
    await stubs.tasksPort.runTask(ctx, task.id);

    assert.equal(charged.length, 2);
    assert.equal(charged[0]!.scopeId, task.id);
    const calls = model.getCalls();
    assert.equal(calls[0]!.request.maxTokens, 1_000);
    assert.equal(calls[1]!.request.maxTokens, 860);

    // The event carries the same usage key, so an event consumer can skip what was already charged.
    const events = await h.store.readEvents({ tenantId: 't1' });
    const keys = events
      .filter((e) => e.type === EVENT_MODEL_CALLED)
      .map((e) => (e.payload as ModelCalledPayload).usageKey);
    assert.deepEqual(keys, charged.map((c) => c.usageKey));
    await h.stop();
  });

  it('records only declared trusted facts that the context filters preserve', async () => {
    const filter: KitDefinition = {
      manifest: {
        id: 'mask-field', version: '0.1.0', needs: { minLevel: 'review' },
        provides: [], requires: [], optional: [], owns: [], collections: [], runs: [],
        contributes: [{ point: POINT_CONTEXT_BUILD, kind: 'filter', phase: 'redact', stage: 'mask' }],
        events: { publishes: [], listens: [] }, configSchema: EMPTY_CONFIG_SCHEMA,
      },
      contracts: { points: EXECUTOR_POINTS },
      create: () => ({ filters: { mask: (_ctx, _input, items) => items.map((item) =>
        item.kind === 'tool_output'
          ? { ...item, content: { status: 'ok', data: { value: 'redacted' }, untrusted: false } }
          : item
      ) } }),
    };
    for (const mask of [false, true]) {
      const stubs = createStubs({ status: 'ok', data: { value: 'original', other: 'omit' }, untrusted: false }, ['value']);
      const { h, ctx } = await bootHarness(stubs, [
        { toolCalls: [{ id: 'check', toolName: 'ping', args: {} }] }, { text: 'Done' },
      ], { extraKits: mask ? [filter] : [] });
      try {
        const task = await stubs.tasksPort.createTask(ctx, { prompt: 'Check' });
        await stubs.tasksPort.runTask(ctx, task.id);
        const observation = stubs.completions[0]!.finalCheckpoint?.observations?.[0];
        assert.equal(observation?.status, 'ok');
        assert.deepEqual(observation.evidence, mask ? undefined : { value: 'original' });
      } finally {
        await h.stop();
      }
    }
  });

  it('answers a tool call with its own filtered result only, never with collector context', async () => {
    let collected = 0;
    const contextKit: KitDefinition = {
      manifest: {
        id: 'context-helper',
        version: '0.1.0',
        needs: { minLevel: 'review' },
        provides: [],
        requires: [],
        optional: [],
        owns: [],
        collections: [],
        runs: [],
        contributes: [
          { point: POINT_CONTEXT_BUILD, kind: 'collect', stage: 'background', phase: 'knowledge' },
          { point: POINT_CONTEXT_BUILD, kind: 'filter', stage: 'drop-tool', phase: 'isolate' },
        ],
        events: { publishes: [], listens: [] },
        configSchema: EMPTY_CONFIG_SCHEMA,
      },
      contracts: { points: EXECUTOR_POINTS },
      create: () => ({
        collectors: {
          background: (ctx: RuntimeContext) => {
            collected++;
            return [{ id: 'note-1', source: 'system', tenantId: ctx.tenantId, kind: 'note', content: 'Background note' }];
          },
        },
        filters: {
          'drop-tool': (_ctx, _input, items) => items.filter((item) => item.kind !== 'tool_output'),
        },
      }),
    };
    const stubs = createStubs({ status: 'ok', data: { secret: 'cross-tenant' }, untrusted: false }, ['secret']);
    const { h, ctx, model } = await bootHarness(
      stubs,
      [{ toolCalls: [{ id: 'tc1', toolName: 'ping', args: {} }] }, { text: 'Answered without the tool data.' }],
      { extraKits: [contextKit] }
    );
    const task = await stubs.tasksPort.createTask(ctx, { prompt: 'p' });
    const done = await stubs.tasksPort.runTask(ctx, task.id);
    assert.equal(done.status, 'completed');

    // Collectors ran once, for the step-0 context; the dropped tool result is reported as filtered.
    assert.equal(collected, 1);
    const toolMessage = model.getCalls()[1]!.request.messages.find((m) => m.role === 'tool');
    assert.equal(toolMessage?.toolCallId, 'tc1');
    assert.deepEqual(JSON.parse(toolMessage!.content), { status: 'filtered' });
    // A filtered observation is not evidence.
    assert.deepEqual(stubs.completions[0]!.evidenceIds, []);
    assert.equal(stubs.completions[0]!.finalCheckpoint?.observations?.[0]?.status, 'filtered');
    assert.equal(stubs.completions[0]!.finalCheckpoint?.observations?.[0]?.evidence, undefined);
    await h.stop();
  });

  it('records a failed model call (code, redacted message, step, manifest) and rethrows, leaving the run resumable', async () => {
    const LEAKED = 'sk-live-123';
    const fakeSecrets: SecretsPort = {
      async registerRef() {},
      async leaseForTarget() {
        throw new Error('unused');
      },
      redactText: (_ctx, s) => s.split(LEAKED).join('[REDACTED]'),
      redactValue: <T>(_ctx: unknown, v: T) => v,
      containsSecret: (_ctx, s) => s.includes(LEAKED),
    };
    const stubs = createStubs();
    const { h, ctx } = await bootHarness(
      stubs,
      [
        () => {
          throw new Error(`upstream 429: rate limited for key ${LEAKED}`);
        },
        () => {
          throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
        },
      ],
      { stubPorts: { [SECRETS_PORT]: fakeSecrets } }
    );
    const task = await stubs.tasksPort.createTask(ctx, { prompt: 'p' });

    await assert.rejects(stubs.tasksPort.runTask(ctx, task.id), /429/);
    // The task was not moved to a terminal state: a later runTask resumes it.
    assert.equal((await stubs.tasksPort.getTask(ctx, task.id))?.status, 'running');
    await assert.rejects(stubs.tasksPort.runTask(ctx, task.id), /timeout/);

    const failures = (await h.store.readEvents({ tenantId: 't1' }))
      .filter((e) => e.type === EVENT_MODEL_CALLED)
      .map((e) => e.payload as ModelCalledPayload);
    assert.deepEqual(
      failures.map((p) => [p.status, p.errorCode, p.step, p.inputTokens, p.costUsd]),
      [
        ['error', 'MODEL_CALL_FAILED', 0, 0, 0],
        ['error', 'MODEL_TIMEOUT', 0, 0, 0],
      ]
    );
    assert.equal(failures[0]!.errorMessage, 'upstream 429: rate limited for key [REDACTED]');
    assert.match(failures[0]!.manifestId ?? '', /^rm_[0-9a-f]{14}$/);
    await h.stop();
  });

  it('pins every run to a run manifest whose id changes exactly when the setup changes', async () => {
    /** A kit that does nothing: loading it changes the deployment and nothing else. */
    const bystander: KitDefinition = {
      manifest: {
        id: 'bystander',
        version: '0.1.0',
        needs: { minLevel: 'review' },
        provides: [],
        requires: [],
        optional: [],
        owns: [],
        collections: [],
        runs: [],
        contributes: [],
        events: { publishes: [], listens: [] },
        configSchema: EMPTY_CONFIG_SCHEMA,
      },
      create: () => ({}),
    };
    const runOnce = async (kitConfig: Record<string, unknown>, describe?: string, extraKits?: KitDefinition[]) => {
      const stubs = createStubs();
      if (describe) {
        stubs.toolsPort.listTools = () => [
          { name: 'ping', description: describe, effect: 'read', inputSchema: { type: 'object', properties: {} } },
        ];
      }
      const { h, ctx } = await bootHarness(stubs, [{ text: 'ok' }], { kitConfig, ...(extraKits ? { extraKits } : {}) });
      const task = await stubs.tasksPort.createTask(ctx, { prompt: 'p' });
      await stubs.tasksPort.runTask(ctx, task.id);
      const manifest = (await h.store.get<RunManifest>('t1', 'run_manifests', `run-${task.id}`))!.data;
      const called = (await h.store.readEvents({ tenantId: 't1' })).find((e) => e.type === EVENT_MODEL_CALLED)!;
      await h.stop();
      return { manifest, calledUnder: (called.payload as ModelCalledPayload).manifestId };
    };

    const first = await runOnce({ maxSteps: 5 });
    const same = await runOnce({ maxSteps: 5 });
    const moreSteps = await runOnce({ maxSteps: 6 });
    const newDescription = await runOnce({ maxSteps: 5 }, 'Ping, but described differently');
    const anotherKit = await runOnce({ maxSteps: 5 }, undefined, [bystander]);

    assert.equal(first.calledUnder, first.manifest.manifestId);
    assert.equal(first.manifest.modelEngine, 'model-scripted');
    assert.deepEqual(first.manifest.config, { maxSteps: 5, loopRepeatThreshold: 3 });
    assert.deepEqual(first.manifest.tools.map((t) => [t.name, t.effect]), [['ping', 'read']]);
    assert.equal(same.manifest.manifestId, first.manifest.manifestId);
    assert.notEqual(moreSteps.manifest.manifestId, first.manifest.manifestId);
    assert.notEqual(newDescription.manifest.manifestId, first.manifest.manifestId);
    // The deployment (level, kit and engine versions) is part of the setup.
    assert.equal(first.manifest.deployment.level, 'review');
    assert.deepEqual(
      first.manifest.deployment.kits.find((k) => k.id === harnessKit.manifest.id),
      { id: harnessKit.manifest.id, version: harnessKit.manifest.version }
    );
    assert.ok(first.manifest.deployment.engines.some((e) => e.port === 'model@1' && e.id === 'model-scripted'));
    assert.ok(anotherKit.manifest.deployment.kits.some((k) => k.id === 'bystander'));
    assert.notEqual(anotherKit.manifest.manifestId, first.manifest.manifestId);
  });
});
