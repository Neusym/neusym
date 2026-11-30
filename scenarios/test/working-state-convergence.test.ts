import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  CONVERGENCE_FEEDBACK_CONTEXT_KIND,
  CONVERGENCE_PORT,
  HALT_SAME_SAW_REPEATED,
  type ConvergencePort,
} from '@neusym/contract-convergence';
import { GOALS_PORT, type GoalsPort } from '@neusym/contract-goals';
import { POINT_TASK_COMPLETE, TASKS_POINTS, TASKS_PORT, type TasksPort } from '@neusym/contract-tasks';
import {
  WORKING_STATE_CONTEXT_KIND,
  WORKING_STATE_PORT,
  type WorkingStatePort,
} from '@neusym/contract-working-state';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import scriptedModelDriver, { type ScriptedTurn } from '@neusym/driver-model-scripted';
import memoryStoreDriver from '@neusym/driver-store-memory';
import convergenceKit from '@neusym/kit-convergence';
import goalsKit from '@neusym/kit-goals';
import harnessKit from '@neusym/kit-harness';
import tasksKit from '@neusym/kit-tasks';
import toolGatewayKit from '@neusym/kit-tool-gateway';
import workingStateKit from '@neusym/kit-working-state';
import { EMPTY_CONFIG_SCHEMA, type DriverDefinition, type KitDefinition } from '@neusym/sdk';
import { createBaseplateHarness } from '@neusym/testkit';

const allowCompleteKit: KitDefinition = {
  manifest: {
    id: 'test-wsc-allow-complete',
    version: '0.1.0',
    needs: { minLevel: 'review' },
    provides: [],
    requires: [],
    optional: [],
    owns: [],
    collections: [],
    runs: [],
    contributes: [{ point: POINT_TASK_COMPLETE, kind: 'guard', stage: 'allow-all', phase: 'authority' }],
    events: { publishes: [], listens: [] },
    authorityFor: [POINT_TASK_COMPLETE],
    configSchema: EMPTY_CONFIG_SCHEMA,
  },
  contracts: { points: [...TASKS_POINTS] },
  create() {
    return { guards: { 'allow-all': () => ({ decision: 'allow' }) } };
  },
};

describe('Working-State + Convergence cross-kit scenario (OSS)', () => {
  it('injects EXPECTED/SAW/FENCE/DEAD ENDS + working state into harness and halts on repeated SAW until reset', async () => {
    const seenPrompts: string[] = [];
    const turns: ScriptedTurn[] = [
      (req) => {
        seenPrompts.push(req.messages.map((m) => String(m.content)).join('\n'));
        return {
          text: 'Attempted fix with feedback context',
          toolCalls: [],
          usage: { inputTokens: 15, outputTokens: 10, costUsd: 0 },
          modelId: 'm1',
          finishReason: 'stop',
        };
      },
      (req) => {
        seenPrompts.push(req.messages.map((m) => String(m.content)).join('\n'));
        return {
          text: 'Completed after reset',
          toolCalls: [],
          usage: { inputTokens: 15, outputTokens: 10, costUsd: 0 },
          modelId: 'm1',
          finishReason: 'stop',
        };
      },
    ];

    const h = await createBaseplateHarness({
      level: 'draft',
      levelRules: [],
      kits: [tasksKit, goalsKit, toolGatewayKit, harnessKit, workingStateKit, convergenceKit, allowCompleteKit],
      driverDefinitions: new Map<string, DriverDefinition>([
        ['store', memoryStoreDriver],
        ['bus', inprocBusDriver],
        ['model', scriptedModelDriver],
      ]),
      runtimeOverrides: { model: { turns } },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'op-1' });
      const goals = h.kernel.requirePort<GoalsPort>(GOALS_PORT);
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const ws = h.kernel.requirePort<WorkingStatePort>(WORKING_STATE_PORT);
      const conv = h.kernel.requirePort<ConvergencePort>(CONVERGENCE_PORT);

      const goal = await goals.createGoal(ctx, { title: 'Converge fix', requireEvidence: false });
      await ws.setFrame(ctx, { scopeId: goal.id, goalId: goal.id, goalSummary: 'Fix check cleanly', fence: ['src/'] });
      await conv.recordAttempt(ctx, {
        scopeId: goal.id,
        attemptKey: 'a1',
        expected: 'All checks green',
        fence: ['src/'],
        stageReached: 'compile',
        failureSignatures: ['TYPE_ERR_1'],
        saw: 'Type error in module A',
      });

      // Stage 1 failed once -> still active, harness sees BOTH working_state and convergence_feedback!
      const t1 = await tasks.createTask(ctx, { prompt: 'Try fix 2', goalId: goal.id });
      const r1 = await tasks.runTask(ctx, t1.id);
      assert.equal(r1.status, 'completed');
      assert.equal(seenPrompts.length, 1);
      assert.match(seenPrompts[0]!, new RegExp(CONVERGENCE_FEEDBACK_CONTEXT_KIND));
      assert.match(seenPrompts[0]!, new RegExp(WORKING_STATE_CONTEXT_KIND));
      assert.match(seenPrompts[0]!, /Type error in module A/);

      // Identical SAW repeated -> stalls scope -> next harness task halts BEFORE calling model!
      await conv.recordAttempt(ctx, {
        scopeId: goal.id,
        attemptKey: 'a2',
        stageReached: 'compile',
        failureSignatures: ['TYPE_ERR_1'],
        saw: 'Exact same type error in module A',
      });
      const t2 = await tasks.createTask(ctx, { prompt: 'Try fix 3 while stalled', goalId: goal.id });
      const r2 = await tasks.runTask(ctx, t2.id);
      assert.equal(r2.status, 'halted');
      assert.equal(r2.haltCode, HALT_SAME_SAW_REPEATED);
      assert.equal(seenPrompts.length, 1);

      // Operator resets convergence scope -> task 3 proceeds cleanly!
      await conv.resetScope(ctx, goal.id);
      const t3 = await tasks.createTask(ctx, { prompt: 'Try fix 4 after reset', goalId: goal.id });
      const r3 = await tasks.runTask(ctx, t3.id);
      assert.equal(r3.status, 'completed');
      assert.equal(seenPrompts.length, 2);
    } finally {
      await h.stop();
    }
  });
});
