import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { EVENT_TASK_CHANGED, TASKS_EVENTS } from '@nsym/contract-tasks';
import { EVENT_MODEL_CALLED, EXECUTOR_EVENTS } from '@nsym/contract-executor';
import { EVENT_ACTION_COMPLETED, TOOLS_EVENTS } from '@nsym/contract-tools';
import { EVENT_INTAKE_ACCEPTED, EVENT_INTAKE_REJECTED, INTAKE_EVENTS } from '@nsym/contract-intake';
import { buildDiagnosticsContractCases, DIAGNOSTICS_PORT, type DiagnosticsPort, type DiagnosticsTestEvent, EVENT_FEEDBACK_RECORDED, type FeedbackRecordedPayload } from '@nsym/contract-diagnostics';
import { SECRETS_PORT, type SecretsPort } from '@nsym/contract-secrets';
import inprocBusEngine from '@nsym/engine-bus-inproc';
import memoryStoreEngine, { createMemoryStore } from '@nsym/engine-store-memory';
import {
  EMPTY_CONFIG_SCHEMA,
  KERNEL_EVENT_SOURCE,
  KERNEL_EVENT_TYPES,
  type EngineDefinition,
  type KitDefinition,
  type RuntimeContext,
  type RuntimeHandles,
  type StoreSlot,
} from '@nsym/sdk';
import { bootKitInIsolation, FakeClock, SeqIdGenerator } from '@nsym/testkit';
import diagnosticsKit, { classifyRun } from '../src/index.js';

/** Publishes the run events diagnostics listens to, the way tasks, harness and tool-gateway would. */
function emitterKit(capture: (h: RuntimeHandles) => void): KitDefinition {
  return {
    manifest: {
      id: 'emitter',
      version: '0.1.0',
      needs: { minLevel: 'review' },
      provides: [],
      requires: [],
      optional: [],
      owns: [],
      collections: [],
      runs: [],
      contributes: [],
      events: {
        publishes: [EVENT_TASK_CHANGED, EVENT_MODEL_CALLED, EVENT_ACTION_COMPLETED, EVENT_INTAKE_ACCEPTED, EVENT_INTAKE_REJECTED],
        listens: [],
      },
      configSchema: EMPTY_CONFIG_SCHEMA,
    },
    contracts: {
      events: [...TASKS_EVENTS, ...EXECUTOR_EVENTS, ...TOOLS_EVENTS, ...INTAKE_EVENTS],
    },
    create(handles) {
      capture(handles);
      return {};
    },
  };
}

async function bootDiagnostics(options: { store?: StoreSlot; stubPorts?: Record<string, unknown> } = {}) {
  let emitter!: RuntimeHandles;
  const storeDef: EngineDefinition = options.store
    ? { manifest: memoryStoreEngine.manifest, contract: memoryStoreEngine.contract, create: () => options.store! }
    : memoryStoreEngine;
  const h = await bootKitInIsolation(diagnosticsKit, {
    engineDefinitions: new Map<string, EngineDefinition>([
      ['store', storeDef],
      ['bus', inprocBusEngine],
    ]),
    extraKits: [emitterKit((x) => (emitter = x))],
    ...(options.stubPorts ? { stubPorts: options.stubPorts } : {}),
  });
  const publish = async (ctx: RuntimeContext, events: readonly DiagnosticsTestEvent[]): Promise<void> => {
    for (const ev of events) {
      if (KERNEL_EVENT_TYPES.has(ev.type)) {
        // No kit may publish a kernel event: commit it as the kernel does, with the context's run.
        await h.store.commit({
          tenantId: ctx.tenantId,
          events: [
            {
              type: ev.type,
              source: KERNEL_EVENT_SOURCE,
              traceId: ctx.traceId,
              payload: ev.payload,
              ...(ctx.runId !== undefined ? { runId: ctx.runId } : {}),
              ...(ctx.taskId !== undefined ? { taskId: ctx.taskId } : {}),
              mode: ctx.mode,
              ...(ctx.sessionId !== undefined && ctx.capture !== 'none' ? { sessionId: ctx.sessionId } : {}),
              ...(ctx.capture !== undefined && ctx.capture !== 'content' ? { capture: ctx.capture } : {}),
            },
          ],
        });
        continue;
      }
      await emitter.storeFor(ctx).commit({
        events: [{ type: ev.type, source: 'emitter', traceId: ctx.traceId, payload: ev.payload }],
      });
    }
    const report = await h.kernel.drainEvents(ctx.tenantId);
    assert.equal(report.failed, 0, JSON.stringify(report.failures));
  };
  return { h, publish, diagnostics: h.kernel.requirePort<DiagnosticsPort>(DIAGNOSTICS_PORT) };
}

describe('@nsym/kit-diagnostics (standalone + diagnostics@1 contract suite)', () => {
  for (const tc of buildDiagnosticsContractCases(async () => {
    const { h, publish, diagnostics } = await bootDiagnostics();
    return {
      diagnostics,
      ctx: h.kernel.createContext({ tenantId: 't1' }),
      otherTenantCtx: h.kernel.createContext({ tenantId: 't2' }),
      publish,
      cleanup: () => h.stop(),
    };
  })) {
    it(`contract: ${tc.name}`, () => tc.run());
  }

  it('maps every halt code the review loop produces to a category', () => {
    const cases: [string, string | undefined, boolean, string][] = [
      ['completed', undefined, false, 'ok'],
      ['running', undefined, false, 'in_progress'],
      ['running', undefined, true, 'model_error'],
      ['halted', 'LOOP_DETECTED', false, 'loop'],
      ['halted', 'MAX_STEPS_EXCEEDED', false, 'max_steps'],
      ['halted', 'BUDGET_STEPS_EXHAUSTED', false, 'budget'],
      ['halted', 'KILL_SWITCH_ACTIVE', false, 'kill_switch'],
      ['halted', 'RELEASE_INCOMPATIBLE', false, 'step_refused'],
      ['blocked_output', 'SECRET_LEAK', false, 'output_blocked'],
      ['failed', 'MODEL_OUTPUT_TRUNCATED', false, 'model_truncated'],
      ['failed', 'EMPTY_MODEL_OUTPUT', false, 'empty_output'],
      ['failed', 'OUTPUT_SCHEMA_INVALID', false, 'output_schema'],
      ['failed', 'EVIDENCE_NOT_OBSERVED', false, 'completion_refused'],
      ['failed', 'SOMETHING_NEW', false, 'other'],
    ];
    for (const [status, haltCode, interrupted, expected] of cases) {
      assert.equal(classifyRun(status, haltCode, interrupted), expected, `${status}/${haltCode}`);
    }
  });

  it('counts an event delivered twice once, and redacts leased secrets out of feedback text', async () => {
    const clock = new FakeClock();
    const ids = new SeqIdGenerator();
    const base = createMemoryStore({ clock, ids });
    // Stops once between the diagnostics handler's commit and the cursor advance that follows it.
    let failOnce = true;
    const store = new Proxy(base, {
      get(target, prop) {
        if (prop === 'advanceCursor') {
          return async (tenantId: string, consumerId: string, seq: number): Promise<void> => {
            if (consumerId === 'kit:diagnostics' && failOnce) {
              failOnce = false;
              throw new Error('stopped before the cursor advanced');
            }
            return target.advanceCursor(tenantId, consumerId, seq);
          };
        }
        const value: unknown = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as StoreSlot;

    const SECRET = 'sk-feedback-1';
    const fakeSecrets: SecretsPort = {
      async registerRef() {},
      async leaseForTarget() {
        throw new Error('unused');
      },
      redactText: (_ctx, s) => s.split(SECRET).join('[REDACTED]'),
      redactValue: <T>(_ctx: unknown, v: T) => v,
      containsSecret: (_ctx, s) => s.includes(SECRET),
    };
    let emitter!: RuntimeHandles;
    const h = await bootKitInIsolation(diagnosticsKit, {
      engineDefinitions: new Map<string, EngineDefinition>([
        ['store', { manifest: memoryStoreEngine.manifest, contract: memoryStoreEngine.contract, create: () => store }],
        ['bus', inprocBusEngine],
      ]),
      extraKits: [emitterKit((x) => (emitter = x))],
      stubPorts: { [SECRETS_PORT]: fakeSecrets },
      clock,
      ids,
    });
    const diagnostics = h.kernel.requirePort<DiagnosticsPort>(DIAGNOSTICS_PORT);
    const ctx = { ...h.kernel.createContext({ tenantId: 't1' }), runId: 'run-1', taskId: 'task-1' };
    await emitter.storeFor(ctx).commit({
      events: [
        {
          type: EVENT_MODEL_CALLED,
          source: 'emitter',
          traceId: ctx.traceId,
          payload: { modelId: 'm', inputTokens: 10, outputTokens: 5, costUsd: 0.5, status: 'ok' },
        },
      ],
    });

    const first = await h.kernel.drainEvents('t1');
    assert.equal(first.failures?.some((f) => f.consumerId === 'kit:diagnostics'), true);
    await h.kernel.drainEvents('t1');
    const summary = await diagnostics.getRun(ctx, 'run-1');
    assert.deepEqual([summary?.modelCalls, summary?.inputTokens, summary?.costUsd], [1, 10, 0.5]);

    const fb = await diagnostics.recordFeedback(ctx, {
      runId: 'run-1',
      rating: 'down',
      comment: `It pasted ${SECRET} into the answer`,
      correction: `Never show ${SECRET}`,
    });
    assert.equal(fb.comment, 'It pasted [REDACTED] into the answer');
    assert.equal(fb.correction, 'Never show [REDACTED]');
    const recorded = (await base.readEvents({ tenantId: 't1' })).find((e) => e.type === EVENT_FEEDBACK_RECORDED)!;
    assert.equal(recorded.runId, 'run-1');
    assert.deepEqual(recorded.payload as FeedbackRecordedPayload, {
      feedbackId: fb.id,
      runId: 'run-1',
      taskId: 'task-1',
      rating: 'down',
      labels: [],
      hasCorrection: true,
      source: 'person',
    });
    assert.ok(!JSON.stringify(await base.readEvents({ tenantId: 't1' })).includes(SECRET));
    await h.stop();
  });
});
