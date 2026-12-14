import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { EXECUTOR_PORT, type ExecutorPort } from '@neusym/contract-executor';
import { GOALS_PORT, type GoalsPort } from '@neusym/contract-goals';
import { PLANNER_PORT, type PlannerPort } from '@neusym/contract-planner';
import { TASKS_PORT, type TasksPort } from '@neusym/contract-tasks';
import memoryBlobsDriver from '@neusym/driver-blobs-memory';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import scriptedModelDriver from '@neusym/driver-model-scripted';
import memoryStoreDriver from '@neusym/driver-store-memory';
import envVaultDriver from '@neusym/driver-vault-env';
import artifactsKit from '@neusym/kit-artifacts';
import budgetKit from '@neusym/kit-budget';
import completionGateKit from '@neusym/kit-completion-gate';
import goalsKit from '@neusym/kit-goals';
import harnessKit from '@neusym/kit-harness';
import injectionGuardKit from '@neusym/kit-injection-guard';
import plannerKit from '@neusym/kit-planner';
import schedulerKit from '@neusym/kit-scheduler';
import secretsKit from '@neusym/kit-secrets';
import tasksKit from '@neusym/kit-tasks';
import tenancyKit from '@neusym/kit-tenancy';
import toolGatewayKit from '@neusym/kit-tool-gateway';
import validatorsKit from '@neusym/kit-validators';
import memoryQueueDriver from '@neusym/driver-queue-memory';
import type { DriverDefinition } from '@neusym/sdk';
import { createBaseplateHarness } from '@neusym/testkit';

// A workspace with several agents (a writer and a checker) names them by name: each task runs the
// version of its name that is active when its run starts, so promoting a new version reaches the
// next task without a new name for it, and a run that started keeps what it pinned.

const TENANT = 't1';

async function boot(turns: readonly { readonly text: string }[]) {
  const h = await createBaseplateHarness({
    level: 'draft',
    kits: [
      tenancyKit,
      secretsKit,
      injectionGuardKit,
      budgetKit,
      toolGatewayKit,
      tasksKit,
      goalsKit,
      artifactsKit,
      validatorsKit,
      completionGateKit,
      schedulerKit,
      plannerKit,
      harnessKit,
    ],
    driverDefinitions: new Map<string, DriverDefinition>([
      ['store', memoryStoreDriver],
      ['bus', inprocBusDriver],
      ['queue', memoryQueueDriver],
      ['blobs', memoryBlobsDriver],
      ['vault', envVaultDriver],
      ['model', scriptedModelDriver],
    ]),
    grants: { systemStore: ['tenancy'], contextIssuer: ['scheduler'] },
    kitConfigs: { 'completion-gate': { requireEvidenceArtifacts: false } },
    runtimeOverrides: { vault: { env: {} }, model: { turns: [...turns] } },
  });
  const ctx = h.kernel.createContext({ tenantId: TENANT, actorId: 'operator' });
  const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
  const exec = h.kernel.requirePort<ExecutorPort>(EXECUTOR_PORT);
  /** The agent definition the task's latest run pinned. */
  const pinnedBy = async (taskId: string) => (await tasks.getLatestRunForTask(ctx, taskId))?.checkpoint.agentDefId;
  return { h, ctx, tasks, exec, pinnedBy };
}

describe('Agents named by name: a task runs the version of its name active when its run starts', () => {
  it('runs each task on the version active at its start, records it on the run, and fails a name with no active version', async () => {
    const { h, ctx, tasks, exec, pinnedBy } = await boot([{ text: 'done' }, { text: 'done' }, { text: 'done' }]);
    try {
      const writer1 = await exec.registerAgentDef!(ctx, { name: 'writer', instructions: 'Write it, first version.' });
      const checker1 = await exec.registerAgentDef!(ctx, { name: 'checker', instructions: 'Check it.' });
      await exec.setActiveAgentDef!(ctx, { agentDefId: writer1.id, setAsDefault: false });
      await exec.setActiveAgentDef!(ctx, { agentDefId: checker1.id, setAsDefault: false });
      // Work under a goal that asks no evidence: the answer is the output.
      const goalId = (await h.kernel.requirePort<GoalsPort>(GOALS_PORT).createGoal(ctx, { title: 'Write', requireEvidence: false })).id;

      const first = await tasks.createTask(ctx, { prompt: 'write the first', agentDefName: 'writer', goalId });
      const firstDone = await tasks.runTask(ctx, first.id);
      assert.equal(firstDone.status, 'completed', `${firstDone.haltCode}: ${firstDone.haltReason}`);
      assert.equal(await pinnedBy(first.id), writer1.id);

      // A promotion between two tasks: the second runs the new version, the first keeps what it ran.
      const writer2 = await exec.registerAgentDef!(ctx, { name: 'writer', instructions: 'Write it, second version.' });
      await exec.setActiveAgentDef!(ctx, { agentDefId: writer2.id, setAsDefault: false });
      const second = await tasks.createTask(ctx, { prompt: 'write the second', agentDefName: 'writer', goalId });
      assert.equal((await tasks.runTask(ctx, second.id)).status, 'completed');
      assert.deepEqual([await pinnedBy(first.id), await pinnedBy(second.id)], [writer1.id, writer2.id]);

      // The other name is not touched by the writer's promotion.
      const check = await tasks.createTask(ctx, { prompt: 'check it', agentDefName: 'checker', goalId });
      assert.equal((await tasks.runTask(ctx, check.id)).status, 'completed');
      assert.equal(await pinnedBy(check.id), checker1.id);

      // A name with no active version has no agent to run.
      const unknown = await tasks.createTask(ctx, { prompt: 'who', agentDefName: 'nobody', goalId });
      const failed = await tasks.runTask(ctx, unknown.id);
      assert.deepEqual([failed.status, failed.haltCode], ['failed', 'AGENT_DEF_NOT_FOUND']);
      assert.match(failed.haltReason ?? '', /nobody/);

      // A task names its agent one way only.
      await assert.rejects(
        () => tasks.createTask(ctx, { prompt: 'both', agentDefName: 'writer', agentDefId: writer1.id }),
        (e: { code?: string }) => e.code === 'INVALID_TASK_INPUT'
      );
    } finally {
      await h.stop();
    }
  });

  it('reruns a plan step as a new task that resolves its name again', async () => {
    // The first attempt's model gives no answer; the rerun's answers.
    const { h, ctx, tasks, exec, pinnedBy } = await boot([{ text: '' }, { text: 'done' }]);
    try {
      const writer1 = await exec.registerAgentDef!(ctx, { name: 'writer', instructions: 'v1' });
      await exec.setActiveAgentDef!(ctx, { agentDefId: writer1.id, setAsDefault: false });
      const goals = h.kernel.requirePort<GoalsPort>(GOALS_PORT);
      const planner = h.kernel.requirePort<PlannerPort>(PLANNER_PORT);
      const goal = await goals.createGoal(ctx, { title: 'Write', kind: 'finite', requireEvidence: false });
      const plan = await planner.createPlan(ctx, {
        goalId: goal.id,
        steps: [{ id: 'write', title: 'Write', prompt: 'write', agentDefName: 'writer', retry: { maxAttempts: 2 } }],
      });
      const stepTask = async () => (await planner.getPlan(ctx, plan.id))!.steps[0]!.taskId!;

      // The first attempt fails (its model gave no answer); a new version is promoted meanwhile.
      const firstTask = await stepTask();
      const firstRun = await tasks.runTask(ctx, firstTask);
      assert.equal(firstRun.status, 'failed');
      assert.equal(await pinnedBy(firstTask), writer1.id);
      const writer2 = await exec.registerAgentDef!(ctx, { name: 'writer', instructions: 'v2' });
      await exec.setActiveAgentDef!(ctx, { agentDefId: writer2.id, setAsDefault: false });
      await h.kernel.drainEvents(TENANT);

      // The rerun is a new task: it resolves the name again and runs the promoted version.
      const rerun = await stepTask();
      assert.notEqual(rerun, firstTask);
      assert.equal((await tasks.getTask(ctx, rerun))?.agentDefName, 'writer');
      assert.equal((await tasks.runTask(ctx, rerun)).status, 'completed');
      assert.equal(await pinnedBy(rerun), writer2.id);
    } finally {
      await h.stop();
    }
  });
});
