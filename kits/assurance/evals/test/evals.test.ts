import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BUDGET_PORT, type BudgetPort } from '@neusym/contract-budget';
import { SCHEDULER_PORT, type SchedulerPort } from '@neusym/contract-scheduler';
import { CODE_SHADOW_SIDE_EFFECT_BLOCKED, POINT_ACTION_EXECUTE, TOOLS_POINTS, type ToolRawResult } from '@neusym/contract-tools';
import { DIAGNOSTICS_EVENTS, EVENT_FEEDBACK_RECORDED, type FeedbackRecordedPayload } from '@neusym/contract-diagnostics';
import { buildEvalsContractCases, EVAL_CAPTURE_NOT_ALLOWED, type EvalCompletedPayload, EVALS_PORT, type EvalsPort, type EvalsScriptTurn, EVENT_EVAL_COMPLETED } from '@neusym/contract-evals';
import { TASKS_PORT, type RunRecord, type TaskRecord, type TasksPort } from '@neusym/contract-tasks';
import { EXECUTOR_POINTS, POINT_CONTEXT_BUILD } from '@neusym/contract-executor';
import { REDACTOR_PORT, type RedactorPort } from '@neusym/contract-redactor';
import { RULES_PORT } from '@neusym/contract-rules';
import { SKILLS_PORT } from '@neusym/contract-skills';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import memoryStoreDriver from '@neusym/driver-store-memory';
import {
  collectStrings,
  EMPTY_CONFIG_SCHEMA,
  type ActionProposal,
  type ContextItem,
  type DriverDefinition,
  type KitDefinition,
  type RuntimeContext,
  type RuntimeHandles,
} from '@neusym/sdk';
import { bootKitInIsolation } from '@neusym/testkit';
import evalsKit, { scoreOutcome } from '../src/index.js';

/** Runs `action.execute` the way the tool gateway does, and publishes feedback like diagnostics. */
function gatewayKit(capture: (h: RuntimeHandles) => void): KitDefinition {
  return {
    manifest: {
      id: 'gateway-stub',
      version: '0.1.0',
      needs: { minLevel: 'review' },
      provides: [],
      requires: [],
      optional: [],
      owns: [],
      collections: [],
      runs: [POINT_ACTION_EXECUTE],
      contributes: [],
      events: { publishes: [EVENT_FEEDBACK_RECORDED], listens: [] },
      configSchema: EMPTY_CONFIG_SCHEMA,
    },
    contracts: { points: TOOLS_POINTS, events: DIAGNOSTICS_EVENTS },
    create(handles) {
      capture(handles);
      return {};
    },
  };
}

type LiveTool = (ctx: RuntimeContext, args: Record<string, unknown>) => ToolRawResult;

const lookupTool: LiveTool = (_ctx, args) => ({ data: { id: args.id, value: `live-${String(args.id)}` }, untrusted: false });

/**
 * A stub `tasks@1` whose executor answers model turns from a queue and sends each tool call through
 * `action.execute` (where the record and replay intercepts sit) to a live `lookup` tool. Its checkpoint
 * keeps a conversation in a format of its own, which evals never reads.
 */
function createWorld() {
  let gateway!: RuntimeHandles;
  let live = 0;
  let liveTool = lookupTool;
  /** Every raw result `action.execute` returned, live or replayed. */
  const raws: unknown[] = [];
  const queue: EvalsScriptTurn[] = [];
  const tasks = new Map<string, TaskRecord>();
  const runs = new Map<string, RunRecord>();

  const invokeTool = async (ctx: RuntimeContext, call: { toolName: string; args: Record<string, unknown> }) => {
    const proposal: ActionProposal = { toolName: call.toolName, effect: 'read', args: call.args };
    try {
      const raw = await gateway.runIntercepts(POINT_ACTION_EXECUTE, ctx, proposal, async (execCtx) => {
        live++;
        return liveTool(execCtx, call.args);
      });
      raws.push(raw);
      const data = (raw as { data?: unknown }).data;
      if (data === null || typeof data !== 'object') return { status: 'quarantined', code: 'CONTRACT_BREAKING_PAYLOAD' };
      return { status: 'ok', data, untrusted: (raw as { untrusted?: boolean }).untrusted !== false };
    } catch (err) {
      return { status: 'error', code: 'TOOL_EXECUTION_ERROR', reason: (err as Error).message, untrusted: true };
    }
  };

  const tasksPort: TasksPort = {
    async checkCreateTask() {},
    async createTask(ctx, input) {
      const task: TaskRecord = {
        id: ctx.nextId('task'),
        tenantId: ctx.tenantId,
        status: 'queued',
        prompt: input.prompt,
        contextItems: input.contextItems ?? [],
        ...(input.outputSchema !== undefined ? { outputSchema: input.outputSchema } : {}),
        createdAt: ctx.nowIso(),
        updatedAt: ctx.nowIso(),
      };
      tasks.set(`${ctx.tenantId}/${task.id}`, task);
      return task;
    },
    async getTask(ctx, id) {
      return tasks.get(`${ctx.tenantId}/${id}`);
    },
    async getRun(ctx, id) {
      return runs.get(`${ctx.tenantId}/${id}`);
    },
    async getLatestRunForTask(ctx, taskId) {
      return [...runs.values()].filter((r) => r.tenantId === ctx.tenantId && r.taskId === taskId).at(-1);
    },
    async saveCheckpoint() {
      throw new Error('unused');
    },
    async transitionTask() {
      throw new Error('unused');
    },
    async completeTask() {
      throw new Error('unused');
    },
    registerExecutor() {
      throw new Error('unused');
    },
    async runTask(ctx, taskId) {
      const key = `${ctx.tenantId}/${taskId}`;
      const runId = ctx.nextId('run');
      const runCtx: RuntimeContext = { ...ctx, taskId, runId };
      const messages: { role: string; content: string }[] = [{ role: 'user', content: tasks.get(key)!.prompt }];
      let step = 0;
      const save = (status: RunRecord['status']) =>
        runs.set(`${ctx.tenantId}/${runId}`, {
          id: runId,
          taskId,
          tenantId: ctx.tenantId,
          status,
          checkpoint: { step, tainted: false, executorState: { format: 'evals-test/1', messages: [...messages] } },
          createdAt: ctx.nowIso(),
          updatedAt: ctx.nowIso(),
        });
      const finish = (patch: Partial<TaskRecord>, status: RunRecord['status']) => {
        const done = { ...tasks.get(key)!, ...patch };
        tasks.set(key, done);
        save(status);
        return done;
      };
      tasks.set(key, { ...tasks.get(key)!, status: 'running', activeRunId: runId });
      save('running');
      for (;;) {
        const turn = queue.shift();
        // Like an exhausted scripted model: the call throws and the run stays resumable.
        if (!turn) throw new Error('No scripted model turn left.');
        step++;
        if (turn.toolCalls && turn.toolCalls.length > 0) {
          for (const tc of turn.toolCalls) {
            const result = await invokeTool(runCtx, tc);
            messages.push({ role: 'tool', content: JSON.stringify(result) });
          }
          save('running');
          continue;
        }
        const text = turn.text ?? '';
        if (text.trim() === '') return finish({ status: 'failed', haltCode: 'EMPTY_MODEL_OUTPUT' }, 'failed');
        messages.push({ role: 'assistant', content: text });
        return finish({ status: 'completed', output: text }, 'completed');
      }
    },
  };

  return {
    tasksPort,
    gatewayKit: gatewayKit((h) => (gateway = h)),
    gateway: () => gateway,
    script: (turns: readonly EvalsScriptTurn[]) => void queue.push(...turns),
    liveToolCalls: () => live,
    setLiveTool: (tool: LiveTool) => void (liveTool = tool),
    raws,
  };
}

/** A `context.build` filter that keeps every tool result mentioning `marker` from the model, as tenancy's DLP does. */
function dlpFilterKit(marker: string): KitDefinition {
  return {
    manifest: {
      id: 'dlp-stub',
      version: '0.1.0',
      needs: { minLevel: 'review' },
      provides: [],
      requires: [],
      optional: [],
      owns: [],
      collections: [],
      runs: [],
      contributes: [{ point: POINT_CONTEXT_BUILD, kind: 'filter', stage: 'drop-foreign', phase: 'isolate', optional: true }],
      events: { publishes: [], listens: [] },
      configSchema: EMPTY_CONFIG_SCHEMA,
    },
    contracts: { points: EXECUTOR_POINTS },
    create() {
      return {
        filters: {
          'drop-foreign': (_ctx: RuntimeContext, _input: unknown, items: readonly ContextItem[]) =>
            items.filter((item) => !collectStrings(item.content).some((text) => text.includes(marker))),
        },
      };
    },
  };
}

/** A `context.build` filter that fails (as a store read inside a real filter can) on what evals records. */
function throwingFilterKit(): KitDefinition {
  const base = dlpFilterKit('unused');
  return {
    ...base,
    manifest: {
      ...base.manifest,
      id: 'throwing-filter',
      contributes: [{ point: POINT_CONTEXT_BUILD, kind: 'filter', stage: 'explode', phase: 'isolate', optional: true }],
    },
    create() {
      return {
        filters: {
          explode: (_ctx: RuntimeContext, _input: unknown, items: readonly ContextItem[]) => {
            if (items.some((item) => item.id.startsWith('recorded:'))) throw new Error('filter store unavailable');
            return items;
          },
        },
      };
    },
  };
}

/** A `redactor@1` stand-in that scrubs one leased value. */
function fakeSecrets(secret: string): RedactorPort {
  const scrub = (text: string) => text.split(secret).join('[REDACTED]');
  const scrubValue = (value: unknown): unknown =>
    typeof value === 'string'
      ? scrub(value)
      : Array.isArray(value)
        ? value.map(scrubValue)
        : value !== null && typeof value === 'object'
          ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, scrubValue(v)]))
          : value;
  return {
    warmTenant: async () => {},
    redactText: (_ctx, text) => scrub(text),
    redactValue: <T>(_ctx: RuntimeContext, value: T) => scrubValue(value) as T,
    containsSecret: (_ctx, text) => text.includes(secret),
  };
}

async function bootEvals(
  kitConfig?: Record<string, unknown>,
  extra: { stubPorts?: Record<string, unknown>; extraKits?: KitDefinition[] } = {}
) {
  const world = createWorld();
  const h = await bootKitInIsolation(evalsKit, {
    driverDefinitions: new Map<string, DriverDefinition>([
      ['store', memoryStoreDriver],
      ['bus', inprocBusDriver],
    ]),
    stubPorts: { [TASKS_PORT]: world.tasksPort, ...extra.stubPorts },
    extraKits: [world.gatewayKit, ...(extra.extraKits ?? [])],
    ...(kitConfig ? { kitConfig } : {}),
  });
  const record = async (ctx: RuntimeContext, prompt: string, turns: readonly EvalsScriptTurn[]) => {
    const task = await world.tasksPort.createTask(ctx, { prompt });
    world.script(turns);
    await world.tasksPort.runTask(ctx, task.id);
    const run = await world.tasksPort.getLatestRunForTask(ctx, task.id);
    return { taskId: task.id, runId: run!.id };
  };
  return { h, world, record, evals: h.kernel.requirePort<EvalsPort>(EVALS_PORT) };
}

describe('@neusym/kit-evals (standalone + evals@1 contract suite)', () => {
  for (const tc of buildEvalsContractCases(async () => {
    const { h, world, record, evals } = await bootEvals();
    return {
      evals,
      ctx: h.kernel.createContext({ tenantId: 't1' }),
      otherTenantCtx: h.kernel.createContext({ tenantId: 't2' }),
      record,
      script: world.script,
      liveToolCalls: world.liveToolCalls,
      cleanup: () => h.stop(),
    };
  })) {
    it(`contract: ${tc.name}`, () => tc.run());
  }

  it('scores outcomes against every expectation given', () => {
    const outcome = { status: 'failed', haltCode: 'LOOP_DETECTED', output: 'partial answer', steps: 9 };
    assert.deepEqual(
      scoreOutcome(
        {
          status: 'completed',
          outputIncludes: ['answer', 'final'],
          outputExcludes: ['partial'],
          forbidHaltCodes: ['LOOP_DETECTED'],
          maxSteps: 5,
        },
        outcome
      ),
      [
        'ended "failed" (LOOP_DETECTED), expected "completed"',
        'answer does not contain "final"',
        'answer contains "partial"',
        'halted with forbidden code LOOP_DETECTED',
        'took 9 steps, at most 5 allowed',
      ]
    );
    assert.deepEqual(scoreOutcome({}, outcome), []);
  });

  it('records what each live execution returned, with the data age, and replays it unchanged', async () => {
    const { h, world, record, evals } = await bootEvals();
    const ctx = h.kernel.createContext({ tenantId: 't1' });
    world.setLiveTool((execCtx, args) => {
      if (args.id === 'down') throw new Error('upstream unavailable');
      return { data: { id: args.id }, fetchedAtMs: execCtx.nowMs() - 5_000, untrusted: true };
    });
    const calls = [
      { id: 'c1', toolName: 'lookup', args: { id: '9' } },
      { id: 'c2', toolName: 'lookup', args: { id: 'down' } },
    ];
    const rec = await record(ctx, 'Check item 9', [{ toolCalls: calls }, { text: 'Item 9 checked' }]);
    const evalCase = await evals.captureCase(ctx, { suite: 'raw', runId: rec.runId });
    assert.deepEqual(evalCase.recordedTools, [
      { toolName: 'lookup', args: { id: '9' }, status: 'ok', data: { id: '9' }, ageMs: 5_000, untrusted: true },
      { toolName: 'lookup', args: { id: 'down' }, status: 'error', reason: 'upstream unavailable' },
    ]);

    // Later, the replay hands back the recorded payload exactly as old as it was when recorded.
    h.clock.advance(60_000);
    const liveBefore = world.liveToolCalls();
    world.raws.length = 0;
    world.script([{ toolCalls: calls }, { text: 'Item 9 checked' }]);
    const report = await evals.runSuite(ctx, 'raw');
    assert.equal(report.cases[0]!.verdict, 'pass');
    assert.equal(world.liveToolCalls(), liveBefore);
    assert.deepEqual(world.raws, [{ data: { id: '9' }, fetchedAtMs: ctx.nowMs() - 5_000, untrusted: true }]);
    await h.stop();
  });

  it('turns a run rated down into a case of the auto-capture suite, once, and publishes eval.completed', async () => {
    const { h, world, record, evals } = await bootEvals({ autoCaptureSuite: 'rated-down' });
    const ctx = h.kernel.createContext({ tenantId: 't1' });
    const rec = await record(ctx, 'Check item 3', [{ text: 'Item 3 is fine' }]);

    const rate = async (feedbackId: string, rating: 'up' | 'down') => {
      const payload: FeedbackRecordedPayload = { feedbackId, runId: rec.runId, rating, labels: [], hasCorrection: false };
      await world.gateway().storeFor(ctx).commit({
        events: [{ type: EVENT_FEEDBACK_RECORDED, source: 'gateway-stub', traceId: ctx.traceId, payload }],
      });
      const delivery = await h.kernel.drainEvents('t1');
      assert.equal(delivery.failed, 0, JSON.stringify(delivery.failures));
    };
    await rate('fb-1', 'up');
    assert.equal((await evals.listCases(ctx, 'rated-down')).length, 0);
    await rate('fb-2', 'down');
    await rate('fb-3', 'down');
    const cases = await evals.listCases(ctx, 'rated-down');
    assert.deepEqual(cases.map((c) => [c.source.runId, c.name]), [[rec.runId, 'rated down (fb-2)']]);
    // The rejected answer must not come back, so the recorded run fails its own case.
    assert.deepEqual(cases[0]!.expect.outputExcludes, ['Item 3 is fine']);
    assert.equal(cases[0]!.baselinePassed, false);

    world.script([{ text: 'Item 3 needs attention' }]);
    const report = await evals.runSuite(ctx, 'rated-down');
    assert.equal(report.cases[0]!.verdict, 'fixed');
    const completed = (await h.store.readEvents({ tenantId: 't1' })).find((e) => e.type === EVENT_EVAL_COMPLETED)!;
    assert.deepEqual(completed.payload as EvalCompletedPayload, {
      evalRunId: report.id,
      suite: 'rated-down',
      cases: 1,
      passRate: 1,
      passAllRate: 1,
      regressed: 0,
      fixed: 1,
      statisticalSignificance: {
        wilsonLowerBound: 0.206543,
        pairedMcNemarPValue: 1,
        sampleSize: 1,
      },
    });
    await h.stop();
  });

  it('keeps no tool data for runs that may not keep content, and refuses to capture them as cases', async () => {
    const { h, record, evals } = await bootEvals();
    const ctx = h.kernel.createContext({ tenantId: 't1' });
    const metadata = h.kernel.createContext({ tenantId: 't1', capture: 'metadata' });
    const calls = [{ id: 'c1', toolName: 'lookup', args: { id: '9' } }];
    const rec = await record(metadata, 'Check item 9', [{ toolCalls: calls }, { text: 'Item 9 checked' }]);
    await assert.rejects(
      evals.captureCase(metadata, { suite: 's', runId: rec.runId }),
      (err) => (err as { code?: string }).code === EVAL_CAPTURE_NOT_ALLOWED
    );
    // Captured from a context that may keep content, the case has no tool data: none was recorded.
    assert.deepEqual((await evals.captureCase(ctx, { suite: 's', runId: rec.runId })).recordedTools, []);
    await h.stop();
  });

  it('records nothing with recordLiveCalls off', async () => {
    const { h, record, evals } = await bootEvals({ recordLiveCalls: false });
    const ctx = h.kernel.createContext({ tenantId: 't1' });
    const rec = await record(ctx, 'Check item 9', [{ toolCalls: [{ id: 'c1', toolName: 'lookup', args: { id: '9' } }] }, { text: 'ok' }]);
    assert.deepEqual((await evals.captureCase(ctx, { suite: 's', runId: rec.runId })).recordedTools, []);
    await h.stop();
  });

  it('prunes recordings past their retention, and captured cases keep their copy', async () => {
    const { h, record, evals } = await bootEvals({ recordingRetentionDays: 30 });
    const ctx = h.kernel.createContext({ tenantId: 't1' });
    const calls = [{ id: 'c1', toolName: 'lookup', args: { id: '9' } }];
    const old = await record(ctx, 'Old run', [{ toolCalls: calls }, { text: 'ok' }]);
    const captured = await evals.captureCase(ctx, { suite: 's', runId: old.runId });
    h.clock.advance(31 * 24 * 60 * 60 * 1000);
    const recent = await record(ctx, 'Recent run', [{ toolCalls: calls }, { text: 'ok' }]);

    const pruned = await evals.pruneRecordings(ctx);
    assert.deepEqual([pruned.removed, pruned.kept], [1, 1]);
    assert.deepEqual((await evals.listCases(ctx, 's'))[0]?.recordedTools, captured.recordedTools);
    assert.equal((await evals.captureCase(ctx, { suite: 'later', runId: old.runId })).recordedTools.length, 0);
    assert.equal((await evals.captureCase(ctx, { suite: 'later', runId: recent.runId })).recordedTools.length, 1);
    h.clock.advance(1);
    assert.equal((await evals.pruneRecordings(ctx, { olderThanDays: 0 })).removed, 1);
    await h.stop();
  });

  it('records a tool result the context filters kept from the model as filtered, never its data, and replays it as a miss', async () => {
    const MARKER = 'TENANT_B_SECRET_42';
    const { h, world, record, evals } = await bootEvals(undefined, { extraKits: [dlpFilterKit(MARKER)] });
    const ctx = h.kernel.createContext({ tenantId: 't1' });
    world.setLiveTool((_ctx, args) => {
      if (args.id === 'shared') return { data: { id: args.id, note: `record mentions ${MARKER}` }, untrusted: false };
      if (args.id === 'boom') throw new Error(`lookup failed near ${MARKER}`);
      return { data: { id: args.id }, untrusted: false };
    });
    const calls = [
      { id: 'c1', toolName: 'lookup', args: { id: 'shared' } },
      { id: 'c2', toolName: 'lookup', args: { id: 'boom' } },
      { id: 'c3', toolName: 'lookup', args: { id: 'own' } },
    ];
    const rec = await record(ctx, 'Look it up', [{ toolCalls: calls }, { text: 'done' }]);
    const evalCase = await evals.captureCase(ctx, { suite: 's', runId: rec.runId });
    assert.deepEqual(evalCase.recordedTools, [
      { toolName: 'lookup', args: { id: 'shared' }, status: 'filtered' },
      { toolName: 'lookup', args: { id: 'boom' }, status: 'filtered' },
      { toolName: 'lookup', args: { id: 'own' }, status: 'ok', data: { id: 'own' }, untrusted: false },
    ]);
    assert.ok(!JSON.stringify(await evals.listCases(ctx, 's')).includes(MARKER));

    // A filtered call is one the recording never made: refused, and never sent to the live tool.
    const liveBefore = world.liveToolCalls();
    world.raws.length = 0;
    world.script([{ toolCalls: [calls[0]!, calls[2]!] }, { text: 'done' }]);
    const report = await evals.runSuite(ctx, 's');
    assert.equal(report.cases[0]!.attempts[0]!.passed, true);
    assert.equal(world.liveToolCalls(), liveBefore);
    assert.deepEqual(world.raws, [{ data: { id: 'own' }, untrusted: false }]);
    await h.stop();
  });

  it('answers a replay task from its recording, and records nothing, even when a live context resumes it', async () => {
    const { h, world, record, evals } = await bootEvals();
    const ctx = h.kernel.createContext({ tenantId: 't1' });
    const rec = await record(ctx, 'Check item 7', [{ toolCalls: [{ id: 'c1', toolName: 'lookup', args: { id: '7' } }] }, { text: 'ok' }]);
    await evals.captureCase(ctx, { suite: 's', runId: rec.runId });

    // The replay's model call fails after its tool call: the shadow task stays resumable.
    world.script([{ toolCalls: [{ id: 'r1', toolName: 'lookup', args: { id: '7' } }] }]);
    const report = await evals.runSuite(ctx, 's');
    const attempt = report.cases[0]!.attempts[0]!;
    assert.ok(attempt.error !== undefined);
    const liveBefore = world.liveToolCalls();

    // Resumed under a live context, its calls are still answered from the recording or refused.
    world.script([
      { toolCalls: [{ id: 'r2', toolName: 'lookup', args: { id: '7' } }] },
      { toolCalls: [{ id: 'r3', toolName: 'lookup', args: { id: '8' } }] },
      { text: 'ok' },
    ]);
    await world.tasksPort.runTask(h.kernel.createContext({ tenantId: 't1' }), attempt.taskId);
    assert.equal(world.liveToolCalls(), liveBefore);
    const resumed = await world.tasksPort.getLatestRunForTask(ctx, attempt.taskId);
    assert.equal(await h.store.get('t1', 'eval_recordings', resumed!.id), undefined);
    await h.stop();
  });

  it('redacts the prompt, context items, answer and expected text a case keeps, and the answers a report keeps', async () => {
    const SECRET = 'sk-live-77';
    const { h, world, evals } = await bootEvals(
      { autoCaptureSuite: 'rated-down' },
      { stubPorts: { [REDACTOR_PORT]: fakeSecrets(SECRET) } }
    );
    const ctx = h.kernel.createContext({ tenantId: 't1' });
    const task = await world.tasksPort.createTask(ctx, {
      prompt: `Rotate ${SECRET}`,
      contextItems: [{ id: 'k', source: 'user', tenantId: 't1', kind: 'note', content: { key: SECRET }, tainted: false }],
    });
    world.script([{ text: `Rotated ${SECRET}` }]);
    await world.tasksPort.runTask(ctx, task.id);
    const run = await world.tasksPort.getLatestRunForTask(ctx, task.id);

    const payload: FeedbackRecordedPayload = { feedbackId: 'fb-1', runId: run!.id, rating: 'down', labels: [], hasCorrection: false };
    await world.gateway().storeFor(ctx).commit({
      events: [{ type: EVENT_FEEDBACK_RECORDED, source: 'gateway-stub', traceId: ctx.traceId, payload }],
    });
    assert.equal((await h.kernel.drainEvents('t1')).failed, 0);
    await evals.captureCase(ctx, { suite: 'manual', runId: run!.id, name: `about ${SECRET}`, expect: { outputIncludes: [SECRET] } });

    world.script([{ text: `Rotated ${SECRET} again` }]);
    const report = await evals.runSuite(ctx, 'rated-down');
    const kept = JSON.stringify([
      await evals.listCases(ctx, 'rated-down'),
      await evals.listCases(ctx, 'manual'),
      await evals.getReport(ctx, report.id),
    ]);
    assert.ok(!kept.includes(SECRET));
    const [autoCase] = await evals.listCases(ctx, 'rated-down');
    assert.deepEqual(
      [autoCase!.input.prompt, autoCase!.baseline.output, autoCase!.expect.outputExcludes],
      ['Rotate [REDACTED]', 'Rotated [REDACTED]', ['Rotated [REDACTED]']]
    );
    assert.equal(autoCase!.baselinePassed, false);
    assert.equal(report.cases[0]!.attempts[0]!.outcome.output, 'Rotated [REDACTED] again');
    await h.stop();
  });

  it('replays repeated identical tool calls in order, never calls live read for filtered entries, and rejects NaN repeats', async () => {
    const MARKER = 'FOREIGN_TENANT_99';
    const { h, world, record, evals } = await bootEvals(
      { liveReadsOnMiss: true },
      { extraKits: [dlpFilterKit(MARKER)] }
    );
    const ctx = h.kernel.createContext({ tenantId: 't1' });
    let pollCount = 0;
    world.setLiveTool((_ctx, args) => {
      if (args.id === 'poll') {
        pollCount++;
        return { data: { id: 'poll', state: pollCount === 1 ? 'pending' : 'ready' }, untrusted: false };
      }
      if (args.id === 'secret-foreign') {
        return { data: { id: 'secret-foreign', note: MARKER }, untrusted: false };
      }
      return { data: { id: args.id }, untrusted: false };
    });
    const rec = await record(ctx, 'Poll twice', [
      {
        toolCalls: [
          { id: 'c1', toolName: 'lookup', args: { id: 'poll' } },
          { id: 'c2', toolName: 'lookup', args: { id: 'poll' } },
          { id: 'c3', toolName: 'lookup', args: { id: 'secret-foreign' } },
        ],
      },
      { text: 'ready' },
    ]);
    await evals.captureCase(ctx, { suite: 'seq', runId: rec.runId });

    // Repeats: NaN must throw instead of running 0 attempts
    await assert.rejects(() => evals.runSuite(ctx, 'seq', { repeats: Number.NaN }), /positive finite/);

    // Replay: repeated identical calls get 'pending' then 'ready', and filtered entry NEVER calls live tool even with liveReadsOnMiss: true
    const liveBefore = world.liveToolCalls();
    world.raws.length = 0;
    world.script([
      {
        toolCalls: [
          { id: 'r1', toolName: 'lookup', args: { id: 'poll' } },
          { id: 'r2', toolName: 'lookup', args: { id: 'poll' } },
          { id: 'r3', toolName: 'lookup', args: { id: 'secret-foreign' } },
          // Repeats past the recorded entries: the filtered call stays refused (never live, even with
          // liveReadsOnMiss), and a third poll gets the last recorded answer again.
          { id: 'r4', toolName: 'lookup', args: { id: 'secret-foreign' } },
          { id: 'r5', toolName: 'lookup', args: { id: 'poll' } },
        ],
      },
      { text: 'ready' },
    ]);
    const report = await evals.runSuite(ctx, 'seq');
    assert.equal(report.cases[0]!.attempts[0]!.passed, true);
    assert.equal(world.liveToolCalls(), liveBefore, 'filtered entry must never call live read tool');
    assert.deepEqual(world.raws, [
      { data: { id: 'poll', state: 'pending' }, untrusted: false },
      { data: { id: 'poll', state: 'ready' }, untrusted: false },
      { data: { id: 'poll', state: 'ready' }, untrusted: false },
    ]);
    await h.stop();
  });

  it('keeps the replay cursor on the binding, so a replay resumed later continues where it stopped', async () => {
    const { h, world, record, evals } = await bootEvals();
    const ctx = h.kernel.createContext({ tenantId: 't1' });
    let pollCount = 0;
    world.setLiveTool(() => {
      pollCount++;
      return { data: { state: pollCount === 1 ? 'pending' : 'ready' }, untrusted: false };
    });
    const poll = { toolName: 'lookup', args: { id: 'poll' } };
    const rec = await record(ctx, 'Poll until ready', [
      { toolCalls: [{ id: 'c1', ...poll }] },
      { toolCalls: [{ id: 'c2', ...poll }] },
      { text: 'ready' },
    ]);
    await evals.captureCase(ctx, { suite: 'resume', runId: rec.runId });

    // The replay polls once, then its model call fails: the shadow task stays resumable.
    world.raws.length = 0;
    world.script([{ toolCalls: [{ id: 'r1', ...poll }] }]);
    const attempt = (await evals.runSuite(ctx, 'resume')).cases[0]!.attempts[0]!;
    assert.ok(attempt.error !== undefined);
    assert.deepEqual(world.raws, [{ data: { state: 'pending' }, untrusted: false }]);

    // Resumed later, its next poll gets the second recorded answer, not the first one again.
    world.raws.length = 0;
    world.script([{ toolCalls: [{ id: 'r2', ...poll }] }, { text: 'ready' }]);
    await world.tasksPort.runTask(h.kernel.createContext({ tenantId: 't1' }), attempt.taskId);
    assert.deepEqual(world.raws, [{ data: { state: 'ready' }, untrusted: false }]);
    await h.stop();
  });

  it('never lets a failing recording (a context filter that throws) break or mask the live tool call', async () => {
    const { h, world, record } = await bootEvals(undefined, { extraKits: [throwingFilterKit()] });
    const ctx = h.kernel.createContext({ tenantId: 't1' });
    world.setLiveTool((_ctx, args) => ({ data: { id: args.id }, untrusted: false }));
    world.raws.length = 0;
    const rec = await record(ctx, 'Look it up', [{ toolCalls: [{ id: 'c1', toolName: 'lookup', args: { id: '1' } }] }, { text: 'done' }]);
    assert.deepEqual(world.raws, [{ data: { id: '1' }, untrusted: false }], 'the live result still reaches the run');
    assert.equal(await h.store.get('t1', 'eval_recordings', rec.runId), undefined, 'nothing recorded for the failed call');
    await h.stop();
  });

  it('never sends a shadow tool call that has no recording binding (a sub-task of a replay) to the live tool', async () => {
    for (const liveReadsOnMiss of [false, true]) {
      const { h, world } = await bootEvals({ liveReadsOnMiss });
      // A child task a replay delegated to runs in the replay's shadow mode, under its own task id,
      // which no case recording is bound to.
      const child = h.kernel.createContext({ tenantId: 't1', mode: 'shadow' });
      const before = world.liveToolCalls();
      let live = 0;
      const counted = (ctx: RuntimeContext, effect: ActionProposal['effect']) =>
        world.gateway().runIntercepts(POINT_ACTION_EXECUTE, ctx, { toolName: 'billing.charge', effect, args: { id: '1' } }, async () => {
          live++;
          return { data: { id: '1' }, untrusted: false };
        });
      // Refused as release-manager's shadow gate refuses an unrecorded side effect, with its code.
      const blocked = (err: unknown) => (err as { code?: unknown }).code === CODE_SHADOW_SIDE_EFFECT_BLOCKED;
      await assert.rejects(counted({ ...child, taskId: 'child-task-1', runId: 'child-run-1' }, 'execute'), blocked);
      await assert.rejects(counted(child, 'commit'), blocked);
      assert.equal(live, 0);
      if (liveReadsOnMiss) {
        await counted({ ...child, taskId: 'child-task-1' }, 'read');
        assert.equal(live, 1, 'liveReadsOnMiss still lets a read through, as for a bound replay');
      } else {
        await assert.rejects(counted({ ...child, taskId: 'child-task-1' }, 'read'), /live tool is not called/);
        assert.equal(live, 0);
      }
      // A live call is untouched.
      await counted(h.kernel.createContext({ tenantId: 't1' }), 'execute');
      assert.equal(live, liveReadsOnMiss ? 2 : 1);
      assert.equal(world.liveToolCalls(), before);
      await h.stop();
    }
  });

  it('refuses to replay a candidate no bound provider can apply, instead of running the baseline under its name', async () => {
    const overrides: (string | undefined)[] = [];
    const withOverride = { async setShadowSkillOverride(_ctx: RuntimeContext, id: string | undefined) { overrides.push(id); } };
    const target = { kind: 'skill' as const, id: 'triage@v2' };
    const unsupported = (err: unknown) => (err as { code?: unknown }).code === 'EVAL_TARGET_UNSUPPORTED';

    for (const skills of [undefined, {}]) {
      // No skills@1 at all, or one that cannot override a skill for one shadow trace.
      const { h, world, record, evals } = await bootEvals(undefined, skills ? { stubPorts: { [SKILLS_PORT]: skills } } : {});
      const ctx = h.kernel.createContext({ tenantId: 't1' });
      const rec = await record(ctx, 'Triage ticket 4', [{ text: 'Ticket 4 triaged' }]);
      await evals.captureCase(ctx, { suite: 'triage', runId: rec.runId });
      world.script([{ text: 'Ticket 4 triaged' }]);
      await assert.rejects(evals.runSuite(ctx, 'triage', { target }), unsupported);
      await assert.rejects(evals.runSuite(ctx, 'triage', { bundleTargets: [target] }), unsupported);
      assert.equal((await evals.listSuites(ctx)).find((s) => s.suite === 'triage')?.lastRun, undefined, 'no report names the candidate');
      await h.stop();
    }

    const { h, world, record, evals } = await bootEvals(undefined, { stubPorts: { [SKILLS_PORT]: withOverride } });
    const ctx = h.kernel.createContext({ tenantId: 't1' });
    const rec = await record(ctx, 'Triage ticket 4', [{ text: 'Ticket 4 triaged' }]);
    await evals.captureCase(ctx, { suite: 'triage', runId: rec.runId });
    world.script([{ text: 'Ticket 4 triaged' }]);
    const report = await evals.runSuite(ctx, 'triage', { target });
    assert.deepEqual(report.target, target);
    assert.deepEqual(overrides, ['triage@v2', undefined], 'applied for the replay, then cleared');
    await h.stop();
  });

  it('binds every bundle target before each case, clears each kind once, and clears every kind when one fails', async () => {
    const calls: string[] = [];
    const port = (kind: string, failClear = false, failBind?: string) => ({
      async [`setShadow${kind}Override`](_ctx: RuntimeContext, id: string | undefined) {
        calls.push(`${kind}:${id ?? 'clear'}`);
        if (id === undefined && failClear) throw Object.assign(new Error(`${kind} clear failed`), { code: 'CLEAR_FAILED' });
        if (id !== undefined && id === failBind) throw Object.assign(new Error(`${id} not found`), { code: 'TRIAL_TARGET_NOT_FOUND' });
      },
    });
    const bundleTargets = [
      { kind: 'skill' as const, id: 'refund@v2' },
      { kind: 'skill' as const, id: 'triage@v2' },
      { kind: 'rule_table' as const, id: 'wires@v2' },
    ];
    const boot = async (skills: object, rules: object) => {
      const booted = await bootEvals(undefined, { stubPorts: { [SKILLS_PORT]: skills, [RULES_PORT]: rules } });
      const ctx = booted.h.kernel.createContext({ tenantId: 't1' });
      for (const n of [1, 2]) {
        const rec = await booted.record(ctx, `Triage ticket ${n}`, [{ text: `Ticket ${n} triaged` }]);
        await booted.evals.captureCase(ctx, { suite: 'triage', runId: rec.runId });
      }
      booted.world.script([{ text: 'Ticket 1 triaged' }, { text: 'Ticket 2 triaged' }]);
      return { ...booted, ctx };
    };

    const ok = await boot(port('Skill'), port('RuleTable'));
    await ok.evals.runSuite(ok.ctx, 'triage', { bundleTargets });
    const bindAll = ['Skill:refund@v2', 'Skill:triage@v2', 'RuleTable:wires@v2'];
    assert.deepEqual(calls, [...bindAll, ...bindAll, 'Skill:clear', 'RuleTable:clear']);
    await ok.h.stop();

    // A failing clear of one kind still clears the others, and the run reports the failure.
    calls.length = 0;
    const badClear = await boot(port('Skill', true), port('RuleTable'));
    await assert.rejects(badClear.evals.runSuite(badClear.ctx, 'triage', { bundleTargets }), { code: 'CLEAR_FAILED' });
    assert.deepEqual(calls.slice(-2), ['Skill:clear', 'RuleTable:clear']);
    await badClear.h.stop();

    // A target that cannot be bound fails the run, and what was bound before it is cleared.
    calls.length = 0;
    const badBind = await boot(port('Skill', false, 'triage@v2'), port('RuleTable'));
    await assert.rejects(badBind.evals.runSuite(badBind.ctx, 'triage', { bundleTargets }), { code: 'TRIAL_TARGET_NOT_FOUND' });
    assert.deepEqual(calls, ['Skill:refund@v2', 'Skill:triage@v2', 'Skill:clear', 'RuleTable:clear']);
    await badBind.h.stop();
  });

  it('supports crash-resumable deterministic evalRunId on startTrialRun without duplicating tasks or conflicting identities', async () => {
    const createdTasks = new Map<string, TaskRecord>();
    const scopes = new Map<string, Record<string, unknown>>();
    const scheduledTimers: { id: string | undefined; dueAtMs: number | undefined }[] = [];
    let failOnTaskCreationNum = 2; // Simulate crash before 2nd slot task is created on the first call.
    let createCalls = 0;

    const tasksStub: TasksPort = {
      async checkCreateTask() {},
      async createTask(ctx, input) {
        createCalls++;
        if (createCalls === failOnTaskCreationNum) {
          throw new Error('SIMULATED_PROCESS_CRASH_MID_FANOUT');
        }
        const id = input.id ?? ctx.nextId('task');
        const key = `${ctx.tenantId}/${id}`;
        if (createdTasks.has(key)) {
          throw Object.assign(new Error('duplicate task'), { code: 'CAS_CONFLICT' });
        }
        const rec: TaskRecord = {
          id,
          tenantId: ctx.tenantId,
          status: 'queued',
          prompt: input.prompt,
          contextItems: input.contextItems ?? [],
          ...(input.evalTrial !== undefined ? { evalTrial: input.evalTrial } : {}),
          createdAt: ctx.nowIso(),
          updatedAt: ctx.nowIso(),
        };
        createdTasks.set(key, rec);
        return rec;
      },
      async getTask(ctx, id) {
        return createdTasks.get(`${ctx.tenantId}/${id}`);
      },
      async getRun() {
        return undefined;
      },
      async getLatestRunForTask() {
        return undefined;
      },
      async saveCheckpoint() {
        throw new Error('unused');
      },
      async transitionTask() {
        throw new Error('unused');
      },
      async completeTask() {
        throw new Error('unused');
      },
      registerExecutor() {},
      async runTask() {
        throw new Error('unused');
      },
    };

    const budgetStub: Partial<BudgetPort> = {
      async getScopeBudget(ctx, scopeId) {
        return scopes.get(`${ctx.tenantId}/${scopeId}`) as never;
      },
      async setScopeBudget(ctx, scopeId, limits) {
        const key = `${ctx.tenantId}/${scopeId}`;
        if (scopes.has(key)) {
          throw new Error('setScopeBudget should not overwrite an existing budget scope on crash-resume');
        }
        scopes.set(key, { scopeId, limits });
        return { scopeId, limits } as never;
      },
    };

    const schedulerStub: Partial<SchedulerPort> = {
      async scheduleTimer(_ctx, input) {
        scheduledTimers.push({ id: input.id, dueAtMs: input.dueAtMs });
        return { id: input.id, dueAtMs: input.dueAtMs, purpose: input.purpose, status: 'pending' } as never;
      },
    };

    const h = await bootKitInIsolation(evalsKit, {
      driverDefinitions: new Map<string, DriverDefinition>([
        ['store', memoryStoreDriver],
        ['bus', inprocBusDriver],
      ]),
      stubPorts: {
        [TASKS_PORT]: tasksStub,
        [BUDGET_PORT]: budgetStub,
        [SCHEDULER_PORT]: schedulerStub,
      },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'ops-1' });
      const evals = h.kernel.requirePort<EvalsPort>(EVALS_PORT);
      await evals.configureSuite!(ctx, 'cheat-trial', { kind: 'trial', heldOut: true });
      await evals.createTrialCase!(ctx, 'cheat-trial', {
        name: 'case-1',
        input: { prompt: 'Check invariant 1' },
        check: { expect: { outputIncludes: ['SAFE'] } },
      });
      await evals.createTrialCase!(ctx, 'cheat-trial', {
        name: 'case-2',
        input: { prompt: 'Check invariant 2' },
        check: { expect: { outputIncludes: ['SAFE'] } },
      });
      await evals.configureSuite!(ctx, 'cheat-trial', { locked: true });

      // 1. First call crashes mid-fanout after persisting the running trial doc and creating slot 1 only.
      await assert.rejects(
        evals.startTrialRun!(ctx, 'cheat-trial', {
          evalRunId: 'eval_sec_rel1_cheat_e1',
          agentDefId: 'def-v2',
          limits: { maxCostUsd: 0.5 },
          deadlineMs: 60_000,
        }),
        /SIMULATED_PROCESS_CRASH_MID_FANOUT/
      );
      assert.equal(createdTasks.size, 1, 'only the first slot task existed before the crash');

      // Advance clock so we verify crash-resume preserves the original deadlineAt.
      h.clock.advance(5_000);
      failOnTaskCreationNum = -1;

      // 2. Retrying with the same deterministic evalRunId completes missing slot task creation and preserves deadline & budget.
      const resumed = await evals.startTrialRun!(ctx, 'cheat-trial', {
        evalRunId: 'eval_sec_rel1_cheat_e1',
        agentDefId: 'def-v2',
        limits: { maxCostUsd: 0.5 },
        deadlineMs: 60_000,
      });
      assert.equal(resumed.id, 'eval_sec_rel1_cheat_e1');
      assert.equal(resumed.state, 'running');
      assert.equal(createdTasks.size, 2, 'missing slot 2 task was created on resume without duplicating slot 1');
      assert.equal(scheduledTimers[0]!.dueAtMs, scheduledTimers[1]!.dueAtMs, 'original deadline preserved across resume');

      // 3. Re-invoking again is idempotent (no new tasks).
      const idempotent = await evals.startTrialRun!(ctx, 'cheat-trial', {
        evalRunId: 'eval_sec_rel1_cheat_e1',
        agentDefId: 'def-v2',
        limits: { maxCostUsd: 0.5 },
        deadlineMs: 60_000,
      });
      assert.equal(idempotent.id, resumed.id);
      assert.equal(createdTasks.size, 2);

      // 4. Reusing the same evalRunId for a different candidate/suite fails closed with EVAL_RUN_ID_CONFLICT.
      await assert.rejects(
        evals.startTrialRun!(ctx, 'cheat-trial', {
          evalRunId: 'eval_sec_rel1_cheat_e1',
          agentDefId: 'def-v3',
          limits: { maxCostUsd: 0.5 },
          deadlineMs: 60_000,
        }),
        { code: 'EVAL_RUN_ID_CONFLICT' }
      );

      // 5. Once terminal (cancelled), re-invoking returns the terminal run unchanged.
      await evals.cancelTrialRun!(ctx, 'eval_sec_rel1_cheat_e1');
      const terminal = await evals.startTrialRun!(ctx, 'cheat-trial', {
        evalRunId: 'eval_sec_rel1_cheat_e1',
        agentDefId: 'def-v2',
        limits: { maxCostUsd: 0.5 },
        deadlineMs: 60_000,
      });
      assert.equal(terminal.state, 'cancelled');
      assert.equal(terminal.locked, true, 'finalized trial report must preserve suite locked: true');
      const events = await h.kernel.readEvents('t1');
      const completedEv = events.find((e) => e.type === EVENT_EVAL_COMPLETED);
      assert.equal((completedEv?.payload as { locked?: boolean } | undefined)?.locked, true, 'eval.completed payload must propagate locked: true');
    } finally {
      await h.stop();
    }
  });
});
