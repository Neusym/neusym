import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DIAGNOSTICS_PORT, EVENT_DEFECT_RECORDED, type DiagnosticsPort } from '@nsym/contract-diagnostics';
import { EVENT_REVIEW_COMPLETED, REVIEW_EVENTS } from '@nsym/contract-review';
import { EVENT_SAGA_COMPENSATION_FAILED, SAGA_EVENTS } from '@nsym/contract-saga';
import { EVENT_TASK_CHANGED, TASKS_EVENTS } from '@nsym/contract-tasks';
import inprocBusEngine from '@nsym/engine-bus-inproc';
import memoryStoreEngine from '@nsym/engine-store-memory';
import {
  EMPTY_CONFIG_SCHEMA,
  type EngineDefinition,
  type KitDefinition,
  type RuntimeContext,
  type RuntimeHandles,
} from '@nsym/sdk';
import { bootKitInIsolation } from '@nsym/testkit';
import diagnosticsKit from '../src/index.js';

/** Publishes the events the automatic defect rules listen to, the way tasks, review and saga would. */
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
      events: { publishes: [EVENT_TASK_CHANGED, EVENT_REVIEW_COMPLETED, EVENT_SAGA_COMPENSATION_FAILED], listens: [] },
      configSchema: EMPTY_CONFIG_SCHEMA,
    },
    contracts: { events: [...TASKS_EVENTS, ...REVIEW_EVENTS, ...SAGA_EVENTS] },
    create(handles) {
      capture(handles);
      return {};
    },
  };
}

async function bootAutoDefects(autoDefectRules: Record<string, unknown> = {}) {
  let emitter!: RuntimeHandles;
  const h = await bootKitInIsolation(diagnosticsKit, {
    engineDefinitions: new Map<string, EngineDefinition>([
      ['store', memoryStoreEngine],
      ['bus', inprocBusEngine],
    ]),
    extraKits: [emitterKit((x) => (emitter = x))],
    kitConfig: { autoDefectRules: { enabled: true, ...autoDefectRules } },
  });
  const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'op-1' });
  const diagnostics = h.kernel.requirePort<DiagnosticsPort>(DIAGNOSTICS_PORT);
  const emit = async (runCtx: RuntimeContext, type: string, payload: Record<string, unknown>): Promise<void> => {
    await emitter.storeFor(runCtx).commit({ events: [{ type, source: 'emitter', traceId: runCtx.traceId, payload }] });
    const report = await h.kernel.drainEvents('t1');
    assert.equal(report.failed, 0, JSON.stringify(report.failures));
  };
  /** A live run that has started, so the rules have a run summary to tag. */
  const startRun = async (n: number): Promise<RuntimeContext> => {
    const runCtx: RuntimeContext = { ...ctx, runId: `run-${n}`, taskId: `task-${n}` };
    await emit(runCtx, EVENT_TASK_CHANGED, { taskId: `task-${n}`, runId: `run-${n}`, status: 'running' });
    return runCtx;
  };
  const recorded = async () =>
    (await h.store.readEvents({ tenantId: 't1', types: [EVENT_DEFECT_RECORDED] })).map(
      (e) => e.payload as { defectId: string; runId: string; severity: string; ownerLayer?: string; synthesized?: boolean }
    );
  return { h, ctx, diagnostics, emit, startRun, recorded };
}

describe('@nsym/kit-diagnostics automatic defect rules', () => {
  it('keeps a defect definition an operator tuned when a rule tags it again', async () => {
    const { h, ctx, diagnostics, emit, startRun, recorded } = await bootAutoDefects();
    try {
      // The first automatic tag defines the defect with the rule's defaults.
      const first = await startRun(1);
      await emit(first, EVENT_TASK_CHANGED, { taskId: 'task-1', runId: 'run-1', status: 'halted', haltCode: 'LOOP_DETECTED' });
      const [def] = (await diagnostics.listDefectDefinitions!(ctx)).filter((d) => d.id === 'auto.loop.detected');
      assert.deepEqual([def?.severity, def?.ownerLayer], ['medium', 'loop_check']);

      // An operator retunes it: severity, owner layer (which routes proposals), a description and target.
      await diagnostics.registerDefectDefinition!(ctx, {
        id: 'auto.loop.detected',
        title: 'Tool loop',
        severity: 'critical',
        ownerLayer: 'harness_tool',
        description: 'Loops on the lookup tool; see runbook 12.',
        remediationTarget: 'skill:lookup',
      });

      // The rule fires again on another run: the operator's definition stands, and the new tag
      // carries its severity and owner layer.
      const second = await startRun(2);
      await emit(second, EVENT_TASK_CHANGED, { taskId: 'task-2', runId: 'run-2', status: 'halted', haltCode: 'LOOP_DETECTED' });
      const [after] = (await diagnostics.listDefectDefinitions!(ctx)).filter((d) => d.id === 'auto.loop.detected');
      assert.deepEqual(
        [after?.title, after?.severity, after?.ownerLayer, after?.description, after?.remediationTarget],
        ['Tool loop', 'critical', 'harness_tool', 'Loops on the lookup tool; see runbook 12.', 'skill:lookup']
      );
      const tags = await recorded();
      assert.deepEqual(
        tags.map((t) => [t.runId, t.severity, t.ownerLayer]),
        [
          ['run-1', 'medium', 'loop_check'],
          ['run-2', 'critical', 'harness_tool'],
        ]
      );
    } finally {
      await h.stop();
    }
  });

  it('stores an automatic tag as synthesized, so readers of the record can tell it from a verifier tag', async () => {
    const { h, ctx, diagnostics, emit, startRun } = await bootAutoDefects();
    try {
      const auto = await startRun(1);
      await emit(auto, EVENT_TASK_CHANGED, { taskId: 'task-1', runId: 'run-1', status: 'halted', haltCode: 'LOOP_DETECTED' });
      await startRun(2);
      await diagnostics.registerDefectDefinition!(ctx, { id: 'wrong-total', title: 'Wrong total', severity: 'high' });
      await diagnostics.tagRunDefect!(ctx, { runId: 'run-2', defectId: 'wrong-total', source: 'verifier' });

      const byRun = new Map((await diagnostics.listRunDefects!(ctx)).map((r) => [r.runId, r]));
      assert.deepEqual([byRun.get('run-1')?.source, byRun.get('run-1')?.synthesized], ['verifier', true]);
      assert.deepEqual([byRun.get('run-2')?.source, byRun.get('run-2')?.synthesized], ['verifier', undefined]);
    } finally {
      await h.stop();
    }
  });
});
