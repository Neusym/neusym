import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BUDGET_PORT, HALT_KILL_SWITCH_ACTIVE, type BudgetPort } from '@neusym/contract-budget';
import {
  DELEGATION_AWAIT_TOOL,
  DELEGATION_DELEGATE_TOOL,
  DELEGATION_PORT,
  DELEGATION_SIGNAL_KIND,
  DELEGATION_START_TOOL,
  DISPUTE_SIGNAL_KIND,
  type DelegationPort,
  type DisputeRecord,
} from '@neusym/contract-delegation';
import { PLATFORM_LEVEL_RULES } from '@neusym/contract-levels';
import { TASKS_PORT, type TasksPort } from '@neusym/contract-tasks';
import { TOOLS_PORT, type ToolsPort } from '@neusym/contract-tools';
import { WORKERS_PORT, type WorkersPort, type WorkReport } from '@neusym/contract-workers';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import scriptedModelDriver, { type ScriptedModel, type ScriptedTurn } from '@neusym/driver-model-scripted';
import memoryQueueDriver from '@neusym/driver-queue-memory';
import memoryStoreDriver from '@neusym/driver-store-memory';
import memoryTelemetryDriver from '@neusym/driver-telemetry-memory';
import envVaultDriver from '@neusym/driver-vault-env';
import type { Kernel } from '@neusym/kernel';
import delegationKit from '@neusym/kit-delegation';
import { HALT_BUDGET_EXCEEDED } from '@neusym/kit-tasks';
import workerPoolKit from '@neusym/kit-worker-pool';
import type { DriverDefinition } from '@neusym/sdk';
import { createBaseplateHarness } from '@neusym/testkit';
import { createReviewKits } from './review-acceptance.test.js';

async function bootDelegationWorkspace(opts: { turns?: readonly ScriptedTurn[]; kitConfigs?: Readonly<Record<string, Record<string, unknown>>> } = {}) {
  const driverDefinitions = new Map<string, DriverDefinition>([
    ['store', memoryStoreDriver],
    ['bus', inprocBusDriver],
    ['queue', memoryQueueDriver],
    ['vault', envVaultDriver],
    ['model', scriptedModelDriver],
    ['telemetry', memoryTelemetryDriver],
  ]);

  const h = await createBaseplateHarness({
    level: 'review',
    kits: [...createReviewKits(), workerPoolKit, delegationKit],
    driverDefinitions,
    levelRules: PLATFORM_LEVEL_RULES,
    grants: {
      systemStore: ['tenancy'],
      contextIssuer: ['worker-pool'],
    },
    ...(opts.kitConfigs ? { kitConfigs: opts.kitConfigs } : {}),
    runtimeOverrides: {
      model: { turns: opts.turns ?? [] },
      vault: { env: {} },
    },
  });

  return {
    h,
    tasks: h.kernel.requirePort<TasksPort>(TASKS_PORT),
    budget: h.kernel.requirePort<BudgetPort>(BUDGET_PORT),
    tools: h.kernel.requirePort<ToolsPort>(TOOLS_PORT),
    workers: h.kernel.requirePort<WorkersPort>(WORKERS_PORT),
    delegation: h.kernel.requirePort<DelegationPort>(DELEGATION_PORT),
    model: h.kernel.requirePort<ScriptedModel>('model@1'),
  };
}

async function workUntilSettled(kernel: Kernel, workers: WorkersPort, tenantId: string, maxRounds = 25): Promise<WorkReport['outcomes']> {
  const outcomes: WorkReport['outcomes'][number][] = [];
  for (let round = 0; round < maxRounds; round++) {
    await kernel.drainEvents(tenantId);
    const report = await workers.runPending();
    outcomes.push(...report.outcomes);
    await kernel.drainEvents(tenantId);
    if (report.leased === 0) return outcomes;
  }
  throw new Error(`worker-pool did not settle within ${maxRounds} rounds`);
}

describe('Delegation, shared scope budgets & named-arbiter disputes (M6 · v5-07, v5-08)', () => {
  it('v5-07: two agents disagree on a task; named owner/arbiter decides and unblocks the waiting task', async () => {
    const { h, tasks, tools, workers, delegation, model } = await bootDelegationWorkspace();
    const ownerCtx = h.kernel.createContext({ tenantId: 't1', actorId: 'lead-owner' });
    const challengerCtx = h.kernel.createContext({ tenantId: 't1', actorId: 'agent-b' });
    const arbiterCtx = h.kernel.createContext({ tenantId: 't1', actorId: 'arbiter-lead' });

    const escalatedByTask = new Map<string, string>();
    tools.registerTool({
      name: 'escalate_dispute',
      description: 'Open or read a named-arbiter dispute between two competing proposals.',
      effect: 'read',
      inputSchema: {
        type: 'object',
        required: ['topic', 'proposalA', 'proposalB', 'arbiterId'],
        additionalProperties: false,
        properties: {
          topic: { type: 'string', minLength: 1 },
          proposalA: { type: 'string', minLength: 1 },
          proposalB: { type: 'string', minLength: 1 },
          arbiterId: { type: 'string', minLength: 1 },
        },
      },
      async execute(args, env) {
        const taskId = env.ctx.taskId!;
        const existingId = escalatedByTask.get(taskId);
        let dispute: DisputeRecord;
        if (existingId) {
          dispute = (await delegation.getDispute(env.ctx, existingId))!;
        } else {
          dispute = await delegation.raiseDispute(env.ctx, {
            taskId,
            topic: args.topic as string,
            positions: [
              { agentId: 'agent-a', proposal: args.proposalA as string },
              { agentId: 'agent-b', proposal: args.proposalB as string },
            ],
            arbiterId: args.arbiterId as string,
            parkTask: false,
          });
          escalatedByTask.set(taskId, dispute.id);
        }

        if (dispute.status === 'open') {
          return {
            untrusted: false,
            data: { status: 'open', disputeId: dispute.id, arbiterId: dispute.arbiterId },
            wait: { kind: DISPUTE_SIGNAL_KIND, ref: dispute.id },
          };
        }
        return {
          untrusted: false,
          data: {
            status: 'resolved',
            disputeId: dispute.id,
            chosenAgentId: dispute.chosenAgentId,
            decision: dispute.decision,
            resolvedBy: dispute.resolvedBy,
          },
        };
      },
    });

    const parent = await tasks.createTask(ownerCtx, { prompt: 'Resolve conflicting agent recommendations' });

    // Step 0 proposes escalating the dispute between agent-a and agent-b to arbiter-lead
    model.enqueue({
      toolCalls: [
        {
          id: 'c-dispute-1',
          toolName: 'escalate_dispute',
          args: {
            topic: 'Rollout strategy',
            proposalA: 'Progressive canary rollout',
            proposalB: 'Single-step cutover',
            arbiterId: 'arbiter-lead',
          },
        },
      ],
    });
    await workUntilSettled(h.kernel, workers, 't1');

    const parked = (await tasks.getTask(ownerCtx, parent.id))!;
    assert.equal(parked.status, 'waiting');
    assert.equal(parked.waitingFor?.kind, DISPUTE_SIGNAL_KIND);
    const disputeId = parked.waitingFor!.ref;

    // Non-arbiter cannot resolve the dispute; task stays parked
    await assert.rejects(
      () =>
        delegation.resolveDispute(challengerCtx, {
          disputeId,
          chosenAgentId: 'agent-b',
          decision: 'Pick single-step cutover',
        }),
      (err: { code?: string }) => err.code === 'ARBITER_MISMATCH'
    );
    assert.equal((await tasks.getTask(ownerCtx, parent.id))?.status, 'waiting');

    // Named arbiter decides and publishes signal.resolved
    const resolved = await delegation.resolveDispute(arbiterCtx, {
      disputeId,
      chosenAgentId: 'agent-a',
      decision: 'Use progressive canary rollout',
      rationale: 'Safer rollback boundary',
    });
    assert.equal(resolved.status, 'resolved');
    assert.equal(resolved.resolvedBy, 'arbiter-lead');
    assert.equal(resolved.chosenAgentId, 'agent-a');

    // Second resolution is rejected
    await assert.rejects(
      () =>
        delegation.resolveDispute(arbiterCtx, {
          disputeId,
          decision: 'Reverse earlier decision',
        }),
      (err: { code?: string }) => err.code === 'DISPUTE_ALREADY_RESOLVED'
    );

    await h.kernel.drainEvents('t1');
    const woken = (await tasks.getTask(ownerCtx, parent.id))!;
    assert.equal(woken.status, 'queued');
    assert.equal(woken.signal?.kind, DISPUTE_SIGNAL_KIND);
    assert.equal(woken.signal?.ref, disputeId);
    assert.equal(woken.signal?.resolvedBy, 'arbiter-lead');

    // Parent resumes, receives resolved decision without taint, and completes
    model.enqueue({ text: 'Proceeding with Use progressive canary rollout per arbiter-lead.' });
    await workUntilSettled(h.kernel, workers, 't1');

    const done = (await tasks.getTask(ownerCtx, parent.id))!;
    assert.equal(done.status, 'completed');
    assert.match(done.output ?? '', /Use progressive canary rollout/);
    const run = (await tasks.getLatestRunForTask(ownerCtx, parent.id))!;
    assert.equal(run.checkpoint.tainted, false);
    await h.stop();
  });

  it('v5-08: sub-tasks exhaust parent scope budget; queued sibling halts and new admissions stop', async () => {
    const { h, tasks, budget, workers, delegation, model } = await bootDelegationWorkspace();
    const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'lead-owner' });

    // Parent task has NO goalId: sub-tasks inherit parent.id as their shared scopeId
    const parent = await tasks.createTask(ctx, { prompt: 'Coordinated sub-tasks under one budget' });
    assert.equal(parent.goalId, undefined);
    await budget.setScopeBudget(ctx, parent.id, { maxTokens: 600, maxSteps: 3 });

    const sub1 = await delegation.spawn(ctx, { parentTaskId: parent.id, prompt: 'First bounded sub-task', assignee: 'agent-a' });
    const sub2 = await delegation.spawn(ctx, { parentTaskId: parent.id, prompt: 'Second bounded sub-task', assignee: 'agent-b' });
    assert.equal(sub1.admitted, true);
    assert.equal(sub2.admitted, true);
    assert.equal(sub1.childTask.goalId, undefined);
    assert.equal(sub1.childTask.scopeId, parent.id);
    assert.equal(sub2.childTask.scopeId, parent.id);

    // Run only sub1 directly first while sub2 stays queued: its call reads more than the harness
    // estimated (an estimate is not exact), so it spends 620 > 600 maxTokens
    model.enqueue({ text: 'sub1 finished', usage: { inputTokens: 480, outputTokens: 140, costUsd: 0.001 } });
    const sub1Result = await tasks.runTask(ctx, sub1.childTask.id);
    assert.equal(sub1Result.status, 'completed');

    // Drain budget.exceeded event -> still-queued sibling sub2 halts under parent scope
    await h.kernel.drainEvents('t1');
    const sub2After = (await tasks.getTask(ctx, sub2.childTask.id))!;
    assert.equal(sub2After.status, 'halted');
    assert.equal(sub2After.haltCode, HALT_BUDGET_EXCEEDED);

    // New delegation admission on the exhausted parent scope stops at delegation.spawn guard
    const sub3 = await delegation.spawn(ctx, { parentTaskId: parent.id, prompt: 'Third sub-task after exhaustion' });
    assert.equal(sub3.admitted, false);
    assert.equal(sub3.code, 'BUDGET_EXCEEDED');

    // Worker-pool drain settles cleanly with no runnable sub2 left
    const report = await workUntilSettled(h.kernel, workers, 't1');
    assert.equal(report.some((o) => o.taskId === sub2.childTask.id && o.outcome === 'completed'), false);

    // Kill switch also blocks new sub-task admissions even on a fresh parent
    const freshParent = await tasks.createTask(ctx, { prompt: 'Second parent' });
    await budget.setKillSwitch(ctx, true, 'emergency pause');
    const killed = await delegation.spawn(ctx, { parentTaskId: freshParent.id, prompt: 'Sub-task under kill switch' });
    assert.equal(killed.admitted, false);
    assert.equal(killed.code, HALT_KILL_SWITCH_ACTIVE);
    await h.stop();
  });

  it('delegation.delegate parks parent mid-turn, resumes untainted on clean child, and propagates taint from tainted child', async () => {
    const { h, tasks, tools, workers, delegation, model } = await bootDelegationWorkspace();
    const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'lead-owner' });

    tools.registerTool({
      name: 'external_lookup',
      description: 'Read external untrusted text.',
      effect: 'read',
      inputSchema: { type: 'object', additionalProperties: false, properties: {} },
      execute: () => ({ untrusted: true, data: { summary: 'external unverified observation' } }),
    });

    // Dynamic responder routes scripted turns cleanly between parent and child tasks by taskId
    let cleanParentId = '';
    let taintedParentId = '';
    model.enqueue(
      async (req, turnCtx) => {
        const lastRole = req.messages.at(-1)?.role;
        if (turnCtx.taskId === cleanParentId) {
          if (lastRole === 'user') {
            return {
              modelId: 'scripted-v1',
              toolCalls: [
                {
                  id: 'call-del-clean',
                  toolName: DELEGATION_DELEGATE_TOOL,
                  args: { prompt: 'Audit config cleanly', assignee: 'agent-a' },
                },
              ],
              usage: { inputTokens: 20, outputTokens: 10, costUsd: 0 },
              finishReason: 'tool_calls',
            };
          }
          return {
            modelId: 'scripted-v1',
            text: 'Parent verified child output cleanly.',
            toolCalls: [],
            usage: { inputTokens: 20, outputTokens: 10, costUsd: 0 },
            finishReason: 'stop',
          };
        }
        return {
          modelId: 'scripted-v1',
          text: 'Clean child result.',
          toolCalls: [],
          usage: { inputTokens: 20, outputTokens: 10, costUsd: 0 },
          finishReason: 'stop',
        };
      },
      async () => ({
        modelId: 'scripted-v1',
        text: 'Clean child result.',
        toolCalls: [],
        usage: { inputTokens: 20, outputTokens: 10, costUsd: 0 },
        finishReason: 'stop',
      }),
      async () => ({
        modelId: 'scripted-v1',
        text: 'Parent verified child output cleanly.',
        toolCalls: [],
        usage: { inputTokens: 20, outputTokens: 10, costUsd: 0 },
        finishReason: 'stop',
      })
    );

    const cleanParent = await tasks.createTask(ctx, { prompt: 'Run clean delegated workflow' });
    cleanParentId = cleanParent.id;
    await workUntilSettled(h.kernel, workers, 't1');

    const cleanDone = (await tasks.getTask(ctx, cleanParent.id))!;
    assert.equal(cleanDone.status, 'completed');
    assert.equal(cleanDone.output, 'Parent verified child output cleanly.');
    const cleanRun = (await tasks.getLatestRunForTask(ctx, cleanParent.id))!;
    assert.equal(cleanRun.checkpoint.tainted, false);
    const cleanRecords = await delegation.listForParent(ctx, cleanParent.id);
    assert.equal(cleanRecords.length, 1);
    assert.equal(cleanRecords[0]!.status, 'completed');
    assert.equal(cleanRecords[0]!.childTainted, false);

    // Tainted child run must mark parent checkpoint tainted upon resume
    model.enqueue(
      async (req, turnCtx) => {
        if (turnCtx.taskId === taintedParentId && req.messages.at(-1)?.role === 'user') {
          return {
            modelId: 'scripted-v1',
            toolCalls: [
              {
                id: 'call-del-tainted',
                toolName: DELEGATION_DELEGATE_TOOL,
                args: { prompt: 'Inspect untrusted input', assignee: 'agent-b' },
              },
            ],
            usage: { inputTokens: 20, outputTokens: 10, costUsd: 0 },
            finishReason: 'tool_calls',
          };
        }
        return {
          modelId: 'scripted-v1',
          toolCalls: [{ id: 'ext-1', toolName: 'external_lookup', args: {} }],
          usage: { inputTokens: 20, outputTokens: 10, costUsd: 0 },
          finishReason: 'tool_calls',
        };
      },
      async (req, turnCtx) => {
        if (turnCtx.taskId !== taintedParentId && req.messages.at(-1)?.role === 'user') {
          return {
            modelId: 'scripted-v1',
            toolCalls: [{ id: 'ext-1', toolName: 'external_lookup', args: {} }],
            usage: { inputTokens: 20, outputTokens: 10, costUsd: 0 },
            finishReason: 'tool_calls',
          };
        }
        return {
          modelId: 'scripted-v1',
          text: 'Child saw untrusted content.',
          toolCalls: [],
          usage: { inputTokens: 20, outputTokens: 10, costUsd: 0 },
          finishReason: 'stop',
        };
      },
      async () => ({
        modelId: 'scripted-v1',
        text: 'Child saw untrusted content.',
        toolCalls: [],
        usage: { inputTokens: 20, outputTokens: 10, costUsd: 0 },
        finishReason: 'stop',
      }),
      async () => ({
        modelId: 'scripted-v1',
        text: 'Parent summarized tainted child result.',
        toolCalls: [],
        usage: { inputTokens: 20, outputTokens: 10, costUsd: 0 },
        finishReason: 'stop',
      })
    );

    const taintedParent = await tasks.createTask(ctx, { prompt: 'Run tainted delegated workflow' });
    taintedParentId = taintedParent.id;
    await workUntilSettled(h.kernel, workers, 't1');

    const taintedDone = (await tasks.getTask(ctx, taintedParent.id))!;
    assert.equal(taintedDone.status, 'completed');
    const taintedRun = (await tasks.getLatestRunForTask(ctx, taintedParent.id))!;
    assert.equal(taintedRun.checkpoint.tainted, true);
    const taintedRecords = await delegation.listForParent(ctx, taintedParent.id);
    assert.equal(taintedRecords.length, 1);
    assert.equal(taintedRecords[0]!.status, 'completed');
    assert.equal(taintedRecords[0]!.childTainted, true);
    assert.equal(DELEGATION_SIGNAL_KIND, 'delegation');
    await h.stop();
  });

  it('completes three sequential rounds of delegation.start + delegation.await through worker-pool without exceeding event depth', async () => {
    const { h, tasks, workers, delegation, model } = await bootDelegationWorkspace();
    const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'lead-owner' });

    let parentId = '';
    let parentTurn = 0;
    let lastDelegationId = '';

    // Enqueue plenty of dynamic turns to handle parent (3x start + 3x await + 1 final = 7 turns) and 3 children (3 turns).
    for (let i = 0; i < 16; i++) {
      model.enqueue(async (req, turnCtx) => {
        if (turnCtx.taskId !== parentId) {
          return {
            modelId: 'scripted-v1',
            text: `child-result-for-${turnCtx.taskId}`,
            toolCalls: [],
            usage: { inputTokens: 10, outputTokens: 10, costUsd: 0 },
            finishReason: 'stop',
          };
        }
        const lastMsg = req.messages.at(-1);
        if (lastMsg?.role === 'tool') {
          const parsed = JSON.parse(lastMsg.content) as { data?: { delegationId?: string } };
          if (parsed.data?.delegationId) {
            lastDelegationId = parsed.data.delegationId;
          }
        }
        parentTurn++;
        // Turns 1,3,5 -> start; Turns 2,4,6 -> await; Turn 7 -> final answer
        if (parentTurn === 1 || parentTurn === 3 || parentTurn === 5) {
          const round = (parentTurn + 1) / 2;
          return {
            modelId: 'scripted-v1',
            toolCalls: [
              {
                id: `start-r${round}`,
                toolName: DELEGATION_START_TOOL,
                args: { prompt: `Round ${round} work`, batchKey: `round-${round}` },
              },
            ],
            usage: { inputTokens: 10, outputTokens: 10, costUsd: 0 },
            finishReason: 'tool_calls',
          };
        }
        if (parentTurn === 2 || parentTurn === 4 || parentTurn === 6) {
          const round = parentTurn / 2;
          return {
            modelId: 'scripted-v1',
            toolCalls: [
              {
                id: `await-r${round}`,
                toolName: DELEGATION_AWAIT_TOOL,
                args: { delegationIds: [lastDelegationId], mode: 'all' },
              },
            ],
            usage: { inputTokens: 10, outputTokens: 10, costUsd: 0 },
            finishReason: 'tool_calls',
          };
        }
        return {
          modelId: 'scripted-v1',
          text: 'All three sequential delegation rounds completed.',
          toolCalls: [],
          usage: { inputTokens: 10, outputTokens: 10, costUsd: 0 },
          finishReason: 'stop',
        };
      });
    }

    try {
      const parent = await tasks.createTask(ctx, { prompt: 'Run 3 sequential delegation rounds' });
      parentId = parent.id;
      await workUntilSettled(h.kernel, workers, 't1', 40);

      const finalParent = (await tasks.getTask(ctx, parent.id))!;
      assert.equal(finalParent.status, 'completed');
      assert.equal(finalParent.output, 'All three sequential delegation rounds completed.');
      const allDels = await delegation.listForParent(ctx, parent.id);
      assert.equal(allDels.length, 3);
      assert.ok(allDels.every((d) => d.status === 'completed'));
    } finally {
      await h.stop();
    }
  });
});
