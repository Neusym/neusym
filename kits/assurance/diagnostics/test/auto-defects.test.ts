import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DIAGNOSTICS_PORT, EVENT_DEFECT_RECORDED, type DiagnosticsPort } from '@neusym/contract-diagnostics';
import { EVENT_GUARD_REFUSED, KERNEL_EVENT_SOURCE } from '@neusym/contract-events';
import { EVENT_REVIEW_COMPLETED, REVIEW_EVENTS } from '@neusym/contract-review';
import { EVENT_SAGA_COMPENSATION_FAILED, SAGA_EVENTS } from '@neusym/contract-saga';
import { EVENT_TASK_CHANGED, TASKS_EVENTS } from '@neusym/contract-tasks';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import memoryStoreDriver from '@neusym/driver-store-memory';
import {
  EMPTY_CONFIG_SCHEMA,
  type DriverDefinition,
  type KitDefinition,
  type RuntimeContext,
  type RuntimeHandles,
} from '@neusym/sdk';
import { bootKitInIsolation } from '@neusym/testkit';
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
    driverDefinitions: new Map<string, DriverDefinition>([
      ['store', memoryStoreDriver],
      ['bus', inprocBusDriver],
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

describe('@neusym/kit-diagnostics automatic defect rules', () => {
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

  it('tags a run that ends on a configured halt code, by the code, and nothing else', async () => {
    const { h, ctx, emit, startRun, recorded } = await bootAutoDefects({
      haltCodes: ['LOOP_DETECTED', 'MODEL_UNAVAILABLE', 'CUSTOM_STOP'],
    });
    try {
      const halted = async (n: number, status: string, haltCode: string, runCtx?: RuntimeContext) => {
        const c = runCtx ?? (await startRun(n));
        await emit(c, EVENT_TASK_CHANGED, { taskId: `task-${n}`, runId: `run-${n}`, status, haltCode });
      };
      await halted(1, 'halted', 'MODEL_UNAVAILABLE');
      await halted(2, 'failed', 'CUSTOM_STOP');
      await halted(3, 'halted', 'NOT_CONFIGURED');
      // A configured code on a run that did not stop (it was paused, say) is no defect.
      await halted(4, 'waiting', 'LOOP_DETECTED');
      // Nor on a shadow replay: its events never tag the live taxonomy.
      const shadow: RuntimeContext = { ...ctx, mode: 'shadow', runId: 'run-5', taskId: 'task-5' };
      await emit(shadow, EVENT_TASK_CHANGED, { taskId: 'task-5', runId: 'run-5', status: 'running' });
      await halted(5, 'halted', 'LOOP_DETECTED', shadow);

      assert.deepEqual(
        (await recorded()).map((t) => [t.runId, t.defectId, t.severity, t.ownerLayer, t.synthesized]),
        [
          ['run-1', 'auto.model.model_unavailable', 'medium', 'model_route', true],
          ['run-2', 'auto.halt.custom_stop', 'medium', 'loop_check', true],
        ]
      );
    } finally {
      await h.stop();
    }
  });

  it('tags a run once when one guard refusal code reaches the threshold in it', async () => {
    const { h, startRun, recorded } = await bootAutoDefects({ guardRefusalThreshold: 2 });
    try {
      const refuse = async (runCtx: RuntimeContext, code: string) => {
        // Only the kernel publishes refusals: commit them as it does, on the run's envelope.
        await h.store.commit({
          tenantId: 't1',
          events: [
            {
              type: EVENT_GUARD_REFUSED,
              source: KERNEL_EVENT_SOURCE,
              traceId: runCtx.traceId,
              runId: runCtx.runId!,
              taskId: runCtx.taskId!,
              payload: { point: 'action.authorize', decidedBy: 'action-gate', decision: 'deny', code },
            },
          ],
        });
        const report = await h.kernel.drainEvents('t1');
        assert.equal(report.failed, 0, JSON.stringify(report.failures));
      };
      const run1 = await startRun(1);
      await refuse(run1, 'GRANT_REVOKED');
      assert.deepEqual(await recorded(), [], 'below the threshold');
      await refuse(run1, 'SCOPE_DENIED');
      assert.deepEqual(await recorded(), [], 'another code does not add up with it');
      await refuse(run1, 'GRANT_REVOKED');
      await refuse(run1, 'GRANT_REVOKED');
      const run2 = await startRun(2);
      await refuse(run2, 'GRANT_REVOKED');

      assert.deepEqual(
        (await recorded()).map((t) => [t.runId, t.defectId, t.severity, t.ownerLayer]),
        [['run-1', 'auto.guard.grant_revoked', 'medium', 'policy_rule']]
      );
    } finally {
      await h.stop();
    }
  });

  it("tags the reviewed task's run when its review is rejected, never the reviewer's run", async () => {
    const { h, ctx, emit, startRun, recorded } = await bootAutoDefects();
    try {
      await startRun(1); // the producer whose output is under review
      // Reviewers settle the review from their own task's delivery, so the event's envelope names
      // the reviewer's run, not the reviewed one.
      const reviewer = await startRun(9);
      const completed = (reviewId: string, status: string, extra: Record<string, unknown> = {}) => ({
        reviewId,
        subjectKind: 'task',
        subjectId: 'task-1',
        bindingHash: 'b'.repeat(64),
        status,
        reviewerCount: 2,
        resolvedByHuman: false,
        ...extra,
      });
      await emit(reviewer, EVENT_REVIEW_COMPLETED, completed('rev-1', 'approved'));
      assert.deepEqual(await recorded(), [], 'an approved review is no defect');
      await emit(reviewer, EVENT_REVIEW_COMPLETED, completed('rev-2', 'rejected'));

      // An action requested by task 2 (the review.request tool), rejected by a person settling the
      // disagreement outside any run: the defect belongs to the requesting task's run.
      await startRun(2);
      await emit(ctx, EVENT_REVIEW_COMPLETED, {
        ...completed('rev-3', 'rejected', { resolvedByHuman: true }),
        subjectKind: 'action',
        subjectId: 'release.ship',
        parentTaskId: 'task-2',
      });
      // An action review that names no requesting task has no run to blame.
      await emit(reviewer, EVENT_REVIEW_COMPLETED, { ...completed('rev-4', 'rejected'), subjectKind: 'action', subjectId: 'x' });

      assert.deepEqual(
        (await recorded()).map((t) => [t.runId, t.defectId, t.severity, t.ownerLayer]),
        [
          ['run-1', 'auto.review.rejected', 'high', 'harness_memory'],
          ['run-2', 'auto.review.rejected', 'high', 'harness_memory'],
        ]
      );
    } finally {
      await h.stop();
    }
  });

  it('tags the run whose saga compensation failed, unless the rule is off', async () => {
    const failed = { sagaId: 'saga-1', sagaKey: 'order-42', stepKey: 'charge', compensateToolName: 'billing.refund', errorCode: 'REFUND_DECLINED' };
    const on = await bootAutoDefects();
    try {
      const run = await on.startRun(1);
      await on.emit(run, EVENT_SAGA_COMPENSATION_FAILED, failed);
      await on.emit(run, EVENT_SAGA_COMPENSATION_FAILED, failed); // the same failure again: one tag
      assert.deepEqual(
        (await on.recorded()).map((t) => [t.runId, t.defectId, t.severity, t.ownerLayer]),
        [['run-1', 'auto.saga.compensation_failed', 'critical', 'policy_rule']]
      );
    } finally {
      await on.h.stop();
    }
    const off = await bootAutoDefects({ onSagaCompensationFailed: false, onReviewRejected: false });
    try {
      const run = await off.startRun(1);
      await off.emit(run, EVENT_SAGA_COMPENSATION_FAILED, failed);
      await off.emit(run, EVENT_REVIEW_COMPLETED, {
        reviewId: 'rev-1',
        subjectKind: 'task',
        subjectId: 'task-1',
        bindingHash: 'b'.repeat(64),
        status: 'rejected',
        reviewerCount: 1,
        resolvedByHuman: false,
      });
      assert.deepEqual(await off.recorded(), []);
    } finally {
      await off.h.stop();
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
