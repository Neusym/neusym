import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BUDGET_PORT, HALT_KILL_SWITCH_ACTIVE, type BudgetPort } from '@nsym/contract-budget';
import {
  buildDelegationContractCases,
  DELEGATION_DELEGATE_TOOL,
  DELEGATION_PORT,
  DELEGATION_SIGNAL_KIND,
  type DelegationPort,
} from '@nsym/contract-delegation';
import { TASKS_PORT, type TasksPort } from '@nsym/contract-tasks';
import { TOOLS_PORT, type ToolsPort } from '@nsym/contract-tools';
import inprocBusEngine from '@nsym/engine-bus-inproc';
import memoryStoreEngine from '@nsym/engine-store-memory';
import budgetKit from '@nsym/kit-budget';
import tasksKit from '@nsym/kit-tasks';
import toolGatewayKit from '@nsym/kit-tool-gateway';
import type { EngineDefinition } from '@nsym/sdk';
import { bootKitInIsolation } from '@nsym/testkit';
import delegationKit from '../src/index.js';

function engines(): Map<string, EngineDefinition> {
  return new Map<string, EngineDefinition>([
    ['store', memoryStoreEngine],
    ['bus', inprocBusEngine],
  ]);
}

describe('@nsym/kit-delegation (standalone + delegation@1 contract suite)', () => {
  for (const tc of buildDelegationContractCases(async () => {
    const h = await bootKitInIsolation(delegationKit, {
      engineDefinitions: engines(),
      extraKits: [tasksKit, budgetKit, toolGatewayKit],
    });
    return {
      delegation: h.kernel.requirePort<DelegationPort>(DELEGATION_PORT),
      tasks: h.kernel.requirePort<TasksPort>(TASKS_PORT),
      ctx: h.kernel.createContext({ tenantId: 't1', actorId: 'lead-a' }),
      arbiterCtx: h.kernel.createContext({ tenantId: 't1', actorId: 'arbiter-lead' }),
      otherActorCtx: h.kernel.createContext({ tenantId: 't1', actorId: 'agent-b' }),
      otherTenantCtx: h.kernel.createContext({ tenantId: 't2', actorId: 'lead-a' }),
      drainEvents: async (tenantId: string) => {
        await h.kernel.drainEvents(tenantId);
      },
      cleanup: () => h.stop(),
    };
  })) {
    it(`contract: ${tc.name}`, () => tc.run());
  }

  it('denies spawning when parent scope budget is spent or kill switch is enabled, and propagates taint both ways', async () => {
    const h = await bootKitInIsolation(delegationKit, {
      engineDefinitions: engines(),
      extraKits: [tasksKit, budgetKit, toolGatewayKit],
    });
    const delegation = h.kernel.requirePort<DelegationPort>(DELEGATION_PORT);
    const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
    const budget = h.kernel.requirePort<BudgetPort>(BUDGET_PORT);
    const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'lead-a' });

    const parent = await tasks.createTask(ctx, { prompt: 'Parent scope owner' });
    await budget.setScopeBudget(ctx, parent.id, { maxTokens: 100 });
    await budget.recordModelUsage(ctx, parent.id, { inputTokens: 60, outputTokens: 40, costUsd: 0 }, 'u-1');

    const deniedBudget = await delegation.spawn(ctx, { parentTaskId: parent.id, prompt: 'Blocked child' });
    assert.equal(deniedBudget.admitted, false);
    assert.equal(deniedBudget.code, 'BUDGET_EXCEEDED');

    const freshParent = await tasks.createTask(ctx, { prompt: 'Fresh parent' });
    await budget.setKillSwitch(ctx, true, 'freeze');
    const deniedSwitch = await delegation.spawn(ctx, { parentTaskId: freshParent.id, prompt: 'Blocked child' });
    assert.equal(deniedSwitch.admitted, false);
    assert.equal(deniedSwitch.code, HALT_KILL_SWITCH_ACTIVE);
    await budget.setKillSwitch(ctx, false);

    // Tainted parent run marks spawned child context tainted; tainted child run marks DelegationRecord.childTainted
    const taintedParent = await tasks.createTask(ctx, { prompt: 'Tainted parent' });
    let childToRunId = '';
    tasks.registerExecutor(async (runCtx, task, run) => {
      if (task.id === taintedParent.id) {
        await tasks.saveCheckpoint(runCtx, run.id, { step: 1, tainted: true, observations: [] });
        const child = await delegation.spawn(runCtx, { parentTaskId: task.id, prompt: 'Inspect external data' });
        assert.equal(child.admitted, true);
        assert.equal(child.childTask.contextItems.some((c) => c.tainted === true), true);
        childToRunId = child.childTask.id;
        return tasks.transitionTask(runCtx, task.id, 'waiting', {
          waitingFor: { kind: DELEGATION_SIGNAL_KIND, ref: child.delegation.id },
        });
      }
      await tasks.saveCheckpoint(runCtx, run.id, { step: 1, tainted: true, observations: [] });
      const done = await tasks.completeTask(runCtx, task.id, { output: 'tainted child result' });
      assert.equal(done.completed, true);
      return done.task;
    });

    await tasks.runTask(ctx, taintedParent.id);
    await tasks.runTask(ctx, childToRunId);
    await h.kernel.drainEvents('t1');

    const del = await delegation.getByChildTask(ctx, childToRunId);
    assert.equal(del?.status, 'completed');
    assert.equal(del?.childTainted, true);
    await h.stop();
  });

  it('registers delegation.delegate tool when tools@1 is bound: parks once per callId, resumes on completion, and skips in shadow mode', async () => {
    const h = await bootKitInIsolation(delegationKit, {
      engineDefinitions: engines(),
      extraKits: [tasksKit, budgetKit, toolGatewayKit],
    });
    const delegation = h.kernel.requirePort<DelegationPort>(DELEGATION_PORT);
    const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
    const tools = h.kernel.requirePort<ToolsPort>(TOOLS_PORT);
    const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'lead-a' });

    const parent = await tasks.createTask(ctx, { prompt: 'Delegate via tool' });
    const shadowCtx = h.kernel.createContext({ tenantId: 't1', actorId: 'lead-a', mode: 'shadow', taskId: parent.id, runId: 'r0' });
    const shadowRes = await tools.invoke(shadowCtx, {
      toolName: DELEGATION_DELEGATE_TOOL,
      args: { prompt: 'Do not spawn in shadow' },
      callId: 'c-shadow',
    });
    assert.equal(shadowRes.status, 'ok');
    assert.equal(shadowRes.wait, undefined);
    assert.equal(shadowRes.data?.status, 'skipped');
    assert.equal((await delegation.listForParent(ctx, parent.id)).length, 0);

    const runCtx = { ...ctx, taskId: parent.id, runId: 'run-p1' };
    const first = await tools.invoke(runCtx, {
      toolName: DELEGATION_DELEGATE_TOOL,
      args: { prompt: 'Run child check', assignee: 'agent-a' },
      callId: 'c1',
    });
    assert.equal(first.status, 'ok');
    assert.equal(first.data?.status, 'waiting');
    const delId = first.data?.delegationId as string;
    const childTaskId = first.data?.childTaskId as string;
    assert.deepEqual(first.wait, { kind: DELEGATION_SIGNAL_KIND, ref: delId });

    // Re-invoking with same callId while child is still active does not spawn a second child task
    const secondWhileActive = await tools.invoke(runCtx, {
      toolName: DELEGATION_DELEGATE_TOOL,
      args: { prompt: 'Run child check', assignee: 'agent-a' },
      callId: 'c1',
    });
    assert.equal(secondWhileActive.status, 'ok');
    assert.deepEqual(secondWhileActive.wait, { kind: DELEGATION_SIGNAL_KIND, ref: delId });
    assert.equal((await delegation.listForParent(ctx, parent.id)).length, 1);

    // Complete child cleanly
    tasks.registerExecutor(async (childRunCtx, task) => {
      const done = await tasks.completeTask(childRunCtx, task.id, { output: 'clean findings' });
      assert.equal(done.completed, true);
      return done.task;
    });
    await tasks.runTask(ctx, childTaskId);
    await h.kernel.drainEvents('t1');

    // Re-invoking same callId now returns child result with NO wait and untrusted: false
    const resumed = await tools.invoke(runCtx, {
      toolName: DELEGATION_DELEGATE_TOOL,
      args: { prompt: 'Run child check', assignee: 'agent-a' },
      callId: 'c1',
    });
    assert.equal(resumed.status, 'ok');
    assert.equal(resumed.wait, undefined);
    assert.equal(resumed.untrusted, false);
    assert.equal(resumed.data?.status, 'completed');
    assert.equal(resumed.data?.output, 'clean findings');
    await h.stop();
  });
});
