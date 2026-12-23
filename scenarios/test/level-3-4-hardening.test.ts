import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { APPROVALS_PORT, type ApprovalsPort } from '@neusym/contract-approvals';
import { ARTIFACTS_PORT, type ArtifactsPort } from '@neusym/contract-artifacts';
import { BUDGET_PORT, HALT_BUDGET_DURATION_EXCEEDED, type BudgetPort } from '@neusym/contract-budget';
import { DELEGATION_AWAIT_TOOL, DELEGATION_PORT, type DelegationPort } from '@neusym/contract-delegation';
import { HALT_MAX_STEPS_EXCEEDED } from '@neusym/contract-executor';
import { GOALS_PORT, type GoalsPort } from '@neusym/contract-goals';
import { GRANTS_PORT, type GrantsPort } from '@neusym/contract-grants';
import {
  CODE_PLAN_MANDATORY_STEP_DROPPED,
  PLANNER_PORT,
  PLAN_STEP_CONTEXT_KIND,
  type PlannerPort,
} from '@neusym/contract-planner';
import { RULES_PORT, type RulesPort } from '@neusym/contract-rules';
import { POINT_TASK_COMPLETE, TASKS_POINTS, TASKS_PORT, type TasksPort } from '@neusym/contract-tasks';
import { TOOLS_PORT, type ToolsPort } from '@neusym/contract-tools';
import memoryBlobsDriver from '@neusym/driver-blobs-memory';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import scriptedModelDriver, { type ScriptedTurn } from '@neusym/driver-model-scripted';
import memoryQueueDriver from '@neusym/driver-queue-memory';
import memoryStoreDriver from '@neusym/driver-store-memory';
import actionGateKit from '@neusym/kit-action-gate';
import approvalsKit from '@neusym/kit-approvals';
import artifactsKit from '@neusym/kit-artifacts';
import budgetKit from '@neusym/kit-budget';
import completionGateKit from '@neusym/kit-completion-gate';
import delegationKit from '@neusym/kit-delegation';
import goalsKit from '@neusym/kit-goals';
import harnessKit from '@neusym/kit-harness';
import injectionGuardKit from '@neusym/kit-injection-guard';
import plannerKit from '@neusym/kit-planner';
import rulesKit from '@neusym/kit-rules';
import schedulerKit from '@neusym/kit-scheduler';
import tasksKit from '@neusym/kit-tasks';
import toolGatewayKit from '@neusym/kit-tool-gateway';
import { EMPTY_CONFIG_SCHEMA, type DriverDefinition, type KitDefinition, type RuntimeContext } from '@neusym/sdk';
import { createBaseplateHarness } from '@neusym/testkit';

const allowCompleteKit: KitDefinition = {
  manifest: {
    id: 'test-allow-complete',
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
    return {
      guards: {
        'allow-all': () => ({ decision: 'allow' }),
      },
    };
  },
};

describe('Cross-kit hardening (pure OSS)', () => {
  it('harness completion retries recover from TASK_CRITERIA_UNMET and synthesizeOnMaxSteps refuses unmet criteria', async () => {
    let modelTurn = 0;
    const turns: ScriptedTurn[] = [
      async () => {
        modelTurn++;
        return {
          text: 'Done without running verifier',
          toolCalls: [],
          usage: { inputTokens: 10, outputTokens: 5, costUsd: 0 },
          modelId: 'm1',
          finishReason: 'stop',
        };
      },
      async (req) => {
        modelTurn++;
        const lastUser = [...req.messages].reverse().find((m) => m.role === 'user');
        assert.match(String(lastUser?.content), /TASK_CRITERIA_UNMET/);
        return {
          text: '',
          toolCalls: [{ id: 'tc-v1', toolName: 'check.verify', args: {} }],
          usage: { inputTokens: 10, outputTokens: 5, costUsd: 0 },
          modelId: 'm1',
          finishReason: 'tool_calls',
        };
      },
      async () => {
        modelTurn++;
        return {
          text: 'Verified and complete',
          toolCalls: [],
          usage: { inputTokens: 10, outputTokens: 5, costUsd: 0 },
          modelId: 'm1',
          finishReason: 'stop',
        };
      },
    ];

    const h = await createBaseplateHarness({
      level: 'execute',
      levelRules: [],
      kits: [tasksKit, goalsKit, artifactsKit, completionGateKit, toolGatewayKit, actionGateKit, harnessKit],
      kitConfigs: {
        'completion-gate': { requireEvidenceArtifacts: false, requireTrustedEvidence: true },
        harness: { maxSteps: 5, synthesizeOnMaxSteps: true },
      },
      driverDefinitions: new Map<string, DriverDefinition>([
        ['store', memoryStoreDriver],
        ['bus', inprocBusDriver],
        ['blobs', memoryBlobsDriver],
        ['model', scriptedModelDriver],
      ]),
      runtimeOverrides: { model: { turns } },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'op-1' });
      const tools = h.kernel.requirePort<ToolsPort>(TOOLS_PORT);
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const goals = h.kernel.requirePort<GoalsPort>(GOALS_PORT);

      tools.registerTool({
        name: 'check.verify',
        description: 'Trusted verifier',
        effect: 'draft',
        inputSchema: { type: 'object', additionalProperties: false, properties: {} },
        async execute() {
          return { untrusted: false, data: { passed: true } };
        },
      });

      const goal = await goals.createGoal(ctx, { title: 'Verify with retry', requireEvidence: false });
      const t1 = await tasks.createTask(ctx, {
        prompt: 'Complete after running check.verify',
        goalId: goal.id,
        acceptanceCriteria: [
          {
            id: 'must-verify',
            description: 'Must observe trusted check.verify',
            requiredToolObservations: [{ toolName: 'check.verify', trustedOnly: true }],
          },
        ],
      });
      const finished = await tasks.runTask(ctx, t1.id);
      assert.equal(finished.status, 'completed');
      assert.equal(modelTurn, 3);
      assert.equal(finished.output, 'Verified and complete');
      assert.equal(finished.refusedAnswer, undefined, 'the answer refused on the way is gone once the task completes');
    } finally {
      await h.stop();
    }

    // synthesizeOnMaxSteps does NOT bypass unmet acceptanceCriteria
    let synthCall = 0;
    const h2 = await createBaseplateHarness({
      level: 'execute',
      levelRules: [],
      kits: [tasksKit, toolGatewayKit, actionGateKit, harnessKit, allowCompleteKit],
      kitConfigs: { harness: { maxSteps: 2, loopRepeatThreshold: 10, synthesizeOnMaxSteps: true } },
      driverDefinitions: new Map<string, DriverDefinition>([
        ['store', memoryStoreDriver],
        ['bus', inprocBusDriver],
        ['model', scriptedModelDriver],
      ]),
      runtimeOverrides: {
        model: {
          turns: [
            () => ({
              text: '',
              toolCalls: [{ id: `tc-r-${++synthCall}`, toolName: 'check.noop', args: { n: synthCall } }],
              usage: { inputTokens: 10, outputTokens: 5, costUsd: 0 },
              modelId: 'm1',
              finishReason: 'tool_calls',
            }),
            () => ({
              text: '',
              toolCalls: [{ id: `tc-r-${++synthCall}`, toolName: 'check.noop', args: { n: synthCall } }],
              usage: { inputTokens: 10, outputTokens: 5, costUsd: 0 },
              modelId: 'm1',
              finishReason: 'tool_calls',
            }),
            () => ({
              text: 'Should never synthesize',
              toolCalls: [],
              usage: { inputTokens: 10, outputTokens: 5, costUsd: 0 },
              modelId: 'm1',
              finishReason: 'stop',
            }),
          ],
        },
      },
    });
    try {
      const ctx2 = h2.kernel.createContext({ tenantId: 't1', actorId: 'op-1' });
      const tools2 = h2.kernel.requirePort<ToolsPort>(TOOLS_PORT);
      const tasks2 = h2.kernel.requirePort<TasksPort>(TASKS_PORT);
      tools2.registerTool({
        name: 'check.noop',
        description: 'No-op read',
        effect: 'read',
        inputSchema: { type: 'object', additionalProperties: false, properties: { n: { type: 'integer' } } },
        async execute() {
          return { untrusted: false, data: { ok: true } };
        },
      });
      const t2 = await tasks2.createTask(ctx2, {
        prompt: 'Cannot finish without verify',
        acceptanceCriteria: [
          {
            id: 'must-verify',
            description: 'Need check.verify',
            requiredToolObservations: [{ toolName: 'check.verify', trustedOnly: true }],
          },
        ],
      });
      const halted = await tasks2.runTask(ctx2, t2.id);
      assert.equal(halted.status, 'halted');
      assert.equal(halted.haltCode, HALT_MAX_STEPS_EXCEEDED);
    } finally {
      await h2.stop();
    }
  });

  it('a run that ends on a refused completion keeps what the agent said, and a dead goal gets no second try', async () => {
    const asked: string[] = [];
    let turn = 0;
    const h = await createBaseplateHarness({
      level: 'execute',
      levelRules: [],
      kits: [tasksKit, goalsKit, artifactsKit, completionGateKit, toolGatewayKit, actionGateKit, harnessKit],
      driverDefinitions: new Map<string, DriverDefinition>([
        ['store', memoryStoreDriver],
        ['bus', inprocBusDriver],
        ['blobs', memoryBlobsDriver],
        ['model', scriptedModelDriver],
      ]),
      runtimeOverrides: {
        model: {
          turns: Array.from({ length: 6 }, (): ScriptedTurn => (req) => {
            asked.push(String([...req.messages].reverse().find((m) => m.role === 'user')?.content));
            return {
              text: `The tests cannot run here (${++turn}).`,
              toolCalls: [],
              usage: { inputTokens: 10, outputTokens: 5, costUsd: 0 },
              modelId: 'm1',
              finishReason: 'stop',
            };
          }),
        },
      },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'op-1' });
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const goals = h.kernel.requirePort<GoalsPort>(GOALS_PORT);
      const goal = await goals.createGoal(ctx, { title: 'Say the tests pass' });

      const failed = await tasks.runTask(ctx, (await tasks.createTask(ctx, { prompt: 'Say they pass', goalId: goal.id })).id);
      assert.equal(failed.status, 'failed');
      assert.equal(failed.haltCode, 'MISSING_COMPUTED_EVIDENCE');
      assert.equal(turn, 2, 'refused again for the same reason with no tool call in between: not asked a third time');
      assert.match(asked[1]!, /MISSING_COMPUTED_EVIDENCE/);
      assert.match(asked[1]!, /what is missing and why/, 'the agent is offered an honest way out');
      // Never the task's result, but not lost either.
      assert.equal(failed.output, undefined);
      assert.equal(failed.refusedAnswer?.output, 'The tests cannot run here (2).');
      assert.equal(failed.refusedAnswer?.code, 'MISSING_COMPUTED_EVIDENCE');

      const late = await tasks.createTask(ctx, { prompt: 'Too late', goalId: goal.id });
      await goals.setGoalStatus(ctx, goal.id, 'cancelled');
      const dead = await tasks.runTask(ctx, late.id);
      assert.equal(dead.haltCode, 'GOAL_NOT_ACTIVE');
      assert.equal(turn, 3, 'nothing the agent does brings the goal back');
    } finally {
      await h.stop();
    }
  });

  it('maxDurationMs halts scope once wall-clock duration elapses from firstActivityAtMs', async () => {
    let stepCalls = 0;
    let advanceClock!: (ms: number) => void;
    const h = await createBaseplateHarness({
      level: 'execute',
      levelRules: [],
      kits: [tasksKit, budgetKit, toolGatewayKit, actionGateKit, harnessKit, allowCompleteKit],
      driverDefinitions: new Map<string, DriverDefinition>([
        ['store', memoryStoreDriver],
        ['bus', inprocBusDriver],
        ['model', scriptedModelDriver],
      ]),
      runtimeOverrides: {
        model: {
          turns: [
            () => {
              stepCalls++;
              advanceClock(60_000);
              return {
                text: '',
                toolCalls: [{ id: 'tc-1', toolName: 'read.ping', args: {} }],
                usage: { inputTokens: 10, outputTokens: 5, costUsd: 0 },
                modelId: 'm1',
                finishReason: 'tool_calls',
              };
            },
            () => {
              stepCalls++;
              return {
                text: 'Should not reach step 2',
                toolCalls: [],
                usage: { inputTokens: 10, outputTokens: 5, costUsd: 0 },
                modelId: 'm1',
                finishReason: 'stop',
              };
            },
          ],
        },
      },
    });
    advanceClock = (ms: number) => h.clock.advance(ms);
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'op-1' });
      const budget = h.kernel.requirePort<BudgetPort>(BUDGET_PORT);
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const tools = h.kernel.requirePort<ToolsPort>(TOOLS_PORT);
      tools.registerTool({
        name: 'read.ping',
        description: 'Ping',
        effect: 'read',
        inputSchema: { type: 'object', additionalProperties: false, properties: {} },
        async execute() {
          return { untrusted: false, data: { pong: true } };
        },
      });
      await budget.setScopeBudget(ctx, 'scope-dur-1', { maxDurationMs: 30_000 });
      const task = await tasks.createTask(ctx, { prompt: 'Run until duration cap', scopeId: 'scope-dur-1' });
      const res = await tasks.runTask(ctx, task.id);
      assert.equal(res.status, 'halted');
      assert.equal(res.haltCode, HALT_BUDGET_DURATION_EXCEEDED);
      assert.equal(stepCalls, 1);
    } finally {
      await h.stop();
    }
  });

  it('clean delegation.await keeps parent untainted while tainted child taints parent', async () => {
    const h = await createBaseplateHarness({
      level: 'execute',
      levelRules: [],
      kits: [tasksKit, budgetKit, delegationKit, toolGatewayKit, actionGateKit, injectionGuardKit, allowCompleteKit],
      driverDefinitions: new Map<string, DriverDefinition>([
        ['store', memoryStoreDriver],
        ['bus', inprocBusDriver],
      ]),
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'lead-1' });
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const delegation = h.kernel.requirePort<DelegationPort>(DELEGATION_PORT);
      const tools = h.kernel.requirePort<ToolsPort>(TOOLS_PORT);

      tasks.registerExecutor(async (runCtx: RuntimeContext, task) => {
        const isTaintedChild = task.prompt.includes('dirty');
        const completed = await tasks.completeTask(runCtx, task.id, {
          output: isTaintedChild ? 'dirty output' : 'clean output',
          finalCheckpoint: { step: 1, tainted: isTaintedChild },
        });
        return completed.task;
      });

      const parent = await tasks.createTask(ctx, { prompt: 'parent' });
      const parentCtx = h.kernel.createContext({ tenantId: 't1', actorId: 'lead-1', taskId: parent.id });

      const cleanSpawn = await delegation.spawn(parentCtx, {
        parentTaskId: parent.id,
        prompt: 'clean child work',
      });
      assert.equal(cleanSpawn.admitted, true);
      if (!cleanSpawn.admitted) throw new Error('expected admitted');
      await tasks.runTask(ctx, cleanSpawn.delegation.childTaskId);
      await h.kernel.drainEvents('t1');

      const cleanAwait = await tools.invoke(parentCtx, {
        toolName: DELEGATION_AWAIT_TOOL,
        args: { delegationIds: [cleanSpawn.delegation.id] },
      });
      assert.equal(cleanAwait.status, 'ok');
      assert.equal(cleanAwait.untrusted, false);

      const dirtySpawn = await delegation.spawn(parentCtx, {
        parentTaskId: parent.id,
        prompt: 'dirty child work',
      });
      assert.equal(dirtySpawn.admitted, true);
      if (!dirtySpawn.admitted) throw new Error('expected admitted');
      await tasks.runTask(ctx, dirtySpawn.delegation.childTaskId);
      await h.kernel.drainEvents('t1');

      const dirtyAwait = await tools.invoke(parentCtx, {
        toolName: DELEGATION_AWAIT_TOOL,
        args: { delegationIds: [dirtySpawn.delegation.id] },
      });
      assert.equal(dirtyAwait.status, 'ok');
      assert.equal(dirtyAwait.untrusted, true);
    } finally {
      await h.stop();
    }
  });

  it('planner causal retry.rerun, frozen/mandatory revisePlan, conditional when, structuredField, and retryVisible:false', async () => {
    const h = await createBaseplateHarness({
      level: 'draft',
      levelRules: [],
      kits: [tasksKit, goalsKit, artifactsKit, budgetKit, schedulerKit, plannerKit, toolGatewayKit, allowCompleteKit],
      grants: { contextIssuer: ['scheduler'] },
      driverDefinitions: new Map<string, DriverDefinition>([
        ['store', memoryStoreDriver],
        ['bus', inprocBusDriver],
        ['blobs', memoryBlobsDriver],
        ['queue', memoryQueueDriver],
      ]),
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'lead-1' });
      const goals = h.kernel.requirePort<GoalsPort>(GOALS_PORT);
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const artifacts = h.kernel.requirePort<ArtifactsPort>(ARTIFACTS_PORT);
      const planner = h.kernel.requirePort<PlannerPort>(PLANNER_PORT);

      let stepCCalls = 0;
      const seenTasks: Array<{ id: string; procedureInput?: unknown; contextItems: unknown[] }> = [];
      tasks.registerExecutor(async (runCtx, task) => {
        seenTasks.push({ id: task.id, procedureInput: task.procedureInput, contextItems: [...task.contextItems] });
        if (task.id.includes('-s-c-')) {
          stepCCalls++;
          if (stepCCalls === 1) {
            await artifacts.saveArtifact(runCtx, {
              key: 'hidden-log',
              kind: 'data',
              content: 'SECRET_HELDOUT_ASSERTION',
              contentType: 'text/plain',
              taskId: task.id,
              metadata: { retryVisible: false },
            });
            await artifacts.saveArtifact(runCtx, {
              key: 'public-err',
              kind: 'data',
              content: JSON.stringify({ error: 'mismatch', code: 42 }),
              contentType: 'application/json',
              taskId: task.id,
              metadata: { retryVisible: true },
            });
            return tasks.transitionTask(runCtx, task.id, 'failed', { haltCode: 'CHECK_FAILED', haltReason: 'verify failed' });
          }
        }
        const structuredOutput = task.id.includes('-s-a-')
          ? { branch: 'skip_d', tokenVal: 'alpha-42' }
          : { ok: true };
        const res = await tasks.completeTask(runCtx, task.id, {
          output: `done:${task.id}`,
          structuredOutput,
        });
        return res.task;
      });

      const goal = await goals.createGoal(ctx, { title: 'Causal DAG', kind: 'finite', requireEvidence: false });
      const plan = await planner.createPlan(ctx, {
        goalId: goal.id,
        steps: [
          { id: 'a', title: 'Step A', prompt: 'produce A', mandatory: true, dependsOn: [] },
          {
            id: 'b',
            title: 'Step B',
            prompt: 'build B',
            dependsOn: ['a'],
            procedureInput: { inherited: { $fromStep: 'a', select: 'structuredField', path: 'tokenVal' } },
            contextFromSteps: [{ $fromStep: 'a', select: 'structuredField', path: 'tokenVal', label: 'token' }],
          },
          { id: 'c', title: 'Step C', prompt: 'verify C', dependsOn: ['b'], retry: { maxAttempts: 2, rerun: ['a'] } },
          { id: 'd', title: 'Conditional D', prompt: 'only if run_d', dependsOn: ['c'], when: { $fromStep: 'a', path: 'branch', equals: 'run_d' } },
        ],
      });

      for (let i = 0; i < 10; i++) {
        const cur = (await planner.getPlan(ctx, plan.id))!;
        if (cur.status !== 'active' || !cur.activeTaskId) break;
        await tasks.runTask(ctx, cur.activeTaskId);
        await h.kernel.drainEvents('t1');
      }

      const finalPlan = (await planner.getPlan(ctx, plan.id))!;
      assert.equal(finalPlan.status, 'completed');
      assert.equal(seenTasks.filter((t) => t.id.includes('-s-a-')).length, 2);
      assert.equal(seenTasks.filter((t) => t.id.includes('-s-b-')).length, 2);
      assert.equal(seenTasks.filter((t) => t.id.includes('-s-c-')).length, 2);
      assert.equal(finalPlan.steps.find((s) => s.id === 'd')?.status, 'skipped');
      assert.equal(seenTasks.filter((t) => t.id.includes('-s-d-')).length, 0);

      const secondA = seenTasks.filter((t) => t.id.includes('-s-a-'))[1]!;
      const retryCtxJson = JSON.stringify(secondA.contextItems);
      assert.doesNotMatch(retryCtxJson, /SECRET_HELDOUT_ASSERTION/);
      assert.match(retryCtxJson, /mismatch/);

      const firstB = seenTasks.filter((t) => t.id.includes('-s-b-'))[0]!;
      assert.deepEqual(firstB.procedureInput, { inherited: 'alpha-42' });
      assert.ok((firstB.contextItems as Array<{ kind?: string }>).some((c) => c.kind === PLAN_STEP_CONTEXT_KIND));

      // Frozen + mandatory protection on revisePlan
      const goal2 = await goals.createGoal(ctx, { title: 'Frozen test', kind: 'finite', requireEvidence: false });
      const plan2 = await planner.createPlan(ctx, {
        goalId: goal2.id,
        steps: [
          { id: 's1', title: 'S1', prompt: 'run s1', mandatory: true, dependsOn: [] },
          { id: 's2', title: 'S2', prompt: 'run s2', dependsOn: ['s1'] },
        ],
      });
      await tasks.runTask(ctx, plan2.activeTaskId!);
      await h.kernel.drainEvents('t1');

      await assert.rejects(
        () => planner.revisePlan(ctx, plan2.id, { steps: [{ id: 's2', title: 'S2', prompt: 'only s2' }] }),
        (err: { code?: string }) => err.code === CODE_PLAN_MANDATORY_STEP_DROPPED
      );

      const revised = await planner.revisePlan(ctx, plan2.id, {
        steps: [
          { id: 's1', title: 'S1', prompt: 'run s1', mandatory: true, dependsOn: [] },
          { id: 's2', title: 'S2 updated', prompt: 'run s2 updated', dependsOn: ['s1'] },
        ],
      });
      assert.equal(revised.steps[0]!.status, 'completed');
      assert.equal(revised.steps[0]!.frozen, true);
      assert.equal(revised.steps[1]!.status, 'running');
    } finally {
      await h.stop();
    }
  });

  it('rules-escalated execute tool opens wakeable approval, wakes on approve, and consumes single-use grant', async () => {
    let executedCount = 0;
    const h = await createBaseplateHarness({
      level: 'commit',
      levelRules: [],
      kits: [tasksKit, goalsKit, toolGatewayKit, actionGateKit, approvalsKit, rulesKit, allowCompleteKit],
      kitConfigs: { 'action-gate': { standingSealMode: 'enforce' } },
      driverDefinitions: new Map<string, DriverDefinition>([
        ['store', memoryStoreDriver],
        ['bus', inprocBusDriver],
      ]),
    });
    try {
      const opCtx = h.kernel.createContext({ tenantId: 't1', actorId: 'agent-1' });
      const approverCtx = h.kernel.createContext({ tenantId: 't1', actorId: 'human-approver' });
      const tools = h.kernel.requirePort<ToolsPort>(TOOLS_PORT);
      const grants = h.kernel.requirePort<GrantsPort>(GRANTS_PORT);
      const rules = h.kernel.requirePort<RulesPort>(RULES_PORT);
      const approvals = h.kernel.requirePort<ApprovalsPort>(APPROVALS_PORT);

      tools.registerTool({
        name: 'deploy.canary',
        description: 'Execute-effect deployment tool',
        effect: 'execute',
        inputSchema: {
          type: 'object',
          required: ['env'],
          additionalProperties: false,
          properties: { env: { type: 'string' } },
        },
        async execute() {
          executedCount++;
          return { untrusted: false, data: { deployed: true } };
        },
      });

      await grants.issueStandingSeal(opCtx, {
        id: 'seal-deploy',
        workKind: 'deploy',
        tools: ['deploy.canary'],
        effects: ['execute'],
      });
      const rt = await rules.registerRuleTable(opCtx, {
        name: 'prod-escalate',
        domain: 'deploy',
        rules: [
          {
            id: 'r-prod',
            point: 'action.authorize',
            when: { toolName: 'deploy.canary', argEquals: { env: 'prod' } },
            decision: 'require_approval',
            code: 'PROD_APPROVAL_REQUIRED',
            reason: 'Prod deploy requires human approval',
          },
        ],
      });
      await rules.setActiveRuleTable(opCtx, { ruleTableVersionId: rt.id });

      // Non-escalated call succeeds immediately
      const staging = await tools.invoke(opCtx, { toolName: 'deploy.canary', args: { env: 'staging' } });
      assert.equal(staging.status, 'ok');
      assert.equal(executedCount, 1);

      // Escalated execute call returns require_approval WITH wakeable approval wait
      const prod1 = await tools.invoke(opCtx, { toolName: 'deploy.canary', args: { env: 'prod' } });
      assert.equal(prod1.status, 'require_approval');
      assert.equal(prod1.wait?.kind, 'approval');
      assert.ok(prod1.wait?.ref);
      assert.equal(executedCount, 1);

      const decided = await approvals.decideApproval(approverCtx, prod1.wait!.ref, { decision: 'approved' });
      assert.equal(decided.status, 'approved');
      assert.equal(decided.effect, 'execute');

      const prod2 = await tools.invoke(opCtx, { toolName: 'deploy.canary', args: { env: 'prod' } });
      assert.equal(prod2.status, 'ok');
      assert.equal(executedCount, 2);

      // Single-use approval consumed: third identical call requires fresh approval
      const prod3 = await tools.invoke(opCtx, { toolName: 'deploy.canary', args: { env: 'prod' } });
      assert.equal(prod3.status, 'require_approval');
      assert.notEqual(prod3.wait?.ref, prod1.wait?.ref);
      assert.equal(executedCount, 2);
    } finally {
      await h.stop();
    }
  });
});
