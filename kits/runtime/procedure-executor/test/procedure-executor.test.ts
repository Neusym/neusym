import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { APPROVALS_PORT, type ApprovalsPort } from '@neusym/contract-approvals';
import { ARTIFACT_METADATA_PRODUCED_BY_TOOL, ARTIFACTS_PORT, type ArtifactsPort } from '@neusym/contract-artifacts';
import { BUDGET_PORT, type BudgetPort } from '@neusym/contract-budget';
import {
  buildExecutorContractCases,
  EXECUTOR_PORT,
  GUARD_COMMIT_CONFLICT,
  POINT_HARNESS_STEP,
  type ExecutorPort,
} from '@neusym/contract-executor';
import { GOALS_PORT, type GoalsPort } from '@neusym/contract-goals';
import { GRANTS_PORT, type GrantsPort } from '@neusym/contract-grants';
import { operationParamsHash, OPERATIONS_PORT, type OperationsPort } from '@neusym/contract-operations';
import { CODE_RUNNER_UNAVAILABLE } from '@neusym/contract-runner';
import {
  TASKS_PORT,
  type CompleteTaskPayload,
  type CreateTaskInput,
  type RunCheckpoint,
  type RunRecord,
  type TaskRecord,
  type TasksPort,
} from '@neusym/contract-tasks';
import { businessOpKey, TOOLS_PORT, type ToolsPort } from '@neusym/contract-tools';
import memoryBlobsDriver from '@neusym/driver-blobs-memory';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import cliNotifierDriver from '@neusym/driver-notifier-cli';
import memoryStoreDriver from '@neusym/driver-store-memory';
import envVaultDriver from '@neusym/driver-vault-env';
import actionGateKit from '@neusym/kit-action-gate';
import approvalsKit from '@neusym/kit-approvals';
import artifactsKit from '@neusym/kit-artifacts';
import auditLedgerKit from '@neusym/kit-audit-ledger';
import budgetKit from '@neusym/kit-budget';
import completionGateKit from '@neusym/kit-completion-gate';
import goalsKit from '@neusym/kit-goals';
import injectionGuardKit from '@neusym/kit-injection-guard';
import operationJournalKit from '@neusym/kit-operation-journal';
import secretsKit from '@neusym/kit-secrets';
import tasksKit from '@neusym/kit-tasks';
import tenancyKit from '@neusym/kit-tenancy';
import toolGatewayKit from '@neusym/kit-tool-gateway';
import validatorsKit from '@neusym/kit-validators';
import { EMPTY_CONFIG_SCHEMA, type DriverDefinition, type KitDefinition, type WorkspaceLevel } from '@neusym/sdk';
import { createBaseplateHarness, FakeClock } from '@neusym/testkit';
import procedureExecutorKit, { CODE_PROCEDURE_NOT_CONFIGURED, RUNNER_UNAVAILABLE_CODE } from '../src/index.js';

/** Note: ZERO model driver bound in any of these tests. */
function makeNoModelDrivers(): Map<string, DriverDefinition> {
  return new Map<string, DriverDefinition>([
    ['store', memoryStoreDriver],
    ['bus', inprocBusDriver],
    ['blobs', memoryBlobsDriver],
    ['vault', envVaultDriver],
    ['notifier', cliNotifierDriver],
  ]);
}

function makeFullCommitKits(level: WorkspaceLevel): KitDefinition[] {
  const base: KitDefinition[] = [
    tasksKit,
    toolGatewayKit,
    secretsKit,
    tenancyKit,
    injectionGuardKit,
    budgetKit,
    procedureExecutorKit,
  ];
  if (level === 'review') return base;
  base.push(goalsKit, artifactsKit, validatorsKit, completionGateKit);
  if (level === 'draft') return base;
  base.push(actionGateKit, operationJournalKit, auditLedgerKit);
  if (level === 'execute') return base;
  base.push(approvalsKit);
  return base;
}

describe('@neusym/kit-procedure-executor (executor@1 contract suite + model-free execution)', () => {
  for (const tc of buildExecutorContractCases(async () => {
    let refuseCode: string | undefined;
    let shouldFail = false;
    const taskMap = new Map<string, TaskRecord>();
    const runMap = new Map<string, RunRecord>();

    const stubTasksPort: TasksPort = {
      registerExecutor() {},
      async checkCreateTask() {},
      async createTask(c, input: CreateTaskInput) {
        const id = input.id ?? c.nextId('task');
        const t: TaskRecord = {
          id,
          tenantId: c.tenantId,
          status: 'queued',
          prompt: input.prompt,
          contextItems: input.contextItems ?? [],
          ...(input.procedureInput !== undefined ? { procedureInput: input.procedureInput } : {}),
          ...(input.workerRole !== undefined ? { workerRole: input.workerRole } : {}),
          createdAt: c.nowIso(),
          updatedAt: c.nowIso(),
        };
        taskMap.set(id, t);
        return t;
      },
      async getTask(_c, taskId) {
        return taskMap.get(taskId);
      },
      async runTask() {
        throw new Error('unused');
      },
      async saveCheckpoint(_c, runId, checkpoint: RunCheckpoint) {
        const r = runMap.get(runId)!;
        const updated = { ...r, checkpoint };
        runMap.set(runId, updated);
        return updated;
      },
      async transitionTask(c, taskId, status, patch = {}) {
        const t = taskMap.get(taskId)!;
        const updated: TaskRecord = { ...t, ...patch, status, updatedAt: c.nowIso() };
        taskMap.set(taskId, updated);
        return updated;
      },
      async completeTask(c, taskId, payload: CompleteTaskPayload) {
        const t = taskMap.get(taskId)!;
        const updated: TaskRecord = {
          ...t,
          status: 'completed',
          output: payload.output,
          structuredOutput: payload.structuredOutput,
          updatedAt: c.nowIso(),
        };
        taskMap.set(taskId, updated);
        if (t.activeRunId && payload.finalCheckpoint) {
          const r = runMap.get(t.activeRunId)!;
          runMap.set(t.activeRunId, { ...r, status: 'completed', checkpoint: payload.finalCheckpoint });
        }
        return { completed: true, task: updated };
      },
      async getRun(_c, runId) {
        return runMap.get(runId);
      },
      async getLatestRunForTask(_c, taskId) {
        return [...runMap.values()].filter((r) => r.taskId === taskId).at(-1);
      },
    };
    const stubTasksKit: KitDefinition = {
      manifest: {
        id: 'stub-tasks-proc',
        version: '0.1.0',
        needs: { minLevel: 'review' },
        provides: [TASKS_PORT],
        requires: [],
        optional: [],
        owns: [],
        collections: [],
        runs: [],
        contributes: [],
        events: { publishes: [], listens: [] },
        configSchema: EMPTY_CONFIG_SCHEMA,
      },
      create() {
        return { ports: { [TASKS_PORT]: stubTasksPort } };
      },
    };
    const stepGuardKit: KitDefinition = {
      manifest: {
        id: 'test-step-guard-proc',
        version: '0.1.0',
        needs: { minLevel: 'review' },
        provides: [],
        requires: [],
        optional: [],
        owns: [],
        collections: [],
        runs: [],
        contributes: [{ point: POINT_HARNESS_STEP, kind: 'guard', stage: 'test-refuse', phase: 'budget' }],
        events: { publishes: [], listens: [] },
        configSchema: EMPTY_CONFIG_SCHEMA,
      },
      create() {
        return {
          guards: {
            'test-refuse': () =>
              refuseCode
                ? { decision: 'deny' as const, code: refuseCode, reason: `refused:${refuseCode}` }
                : { decision: 'allow' as const },
          },
        };
      },
    };

    const h = await createBaseplateHarness({
      level: 'review',
      levelRules: [],
      driverDefinitions: makeNoModelDrivers(),
      kits: [stubTasksKit, toolGatewayKit, procedureExecutorKit, stepGuardKit],
      kitConfigs: { 'procedure-executor': { defaultTool: 'proc.check' } },
    });
    const tools = h.kernel.requirePort<ToolsPort>(TOOLS_PORT);
    tools.registerTool({
      name: 'proc.check',
      description: 'Deterministic check tool',
      effect: 'read',
      inputSchema: { type: 'object', properties: {} },
      async execute() {
        if (shouldFail) throw Object.assign(new Error('boom'), { code: 'CHECK_FAILED' });
        return { data: { ok: true }, untrusted: false };
      },
    });

    const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'u1' });
    const otherTenantCtx = h.kernel.createContext({ tenantId: 't2', actorId: 'u2' });
    const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
    const executor = h.kernel.requirePort<ExecutorPort>(EXECUTOR_PORT);

    return {
      executor,
      ctx,
      otherTenantCtx,
      usesModelDriver: false,
      failWork() {
        shouldFail = true;
      },
      async prepare(opts) {
        const task = await tasks.createTask(ctx, { prompt: 'Run procedure' });
        const runId = ctx.nextId('run');
        const now = ctx.nowIso();
        const run: RunRecord = {
          id: runId,
          taskId: task.id,
          tenantId: ctx.tenantId,
          status: 'running',
          claimEpoch: 1,
          checkpoint: opts?.checkpoint ?? { step: 0, tainted: false, observations: [] },
          createdAt: now,
          updatedAt: now,
        };
        const updatedTask: TaskRecord = { ...task, status: 'running', activeRunId: runId };
        taskMap.set(task.id, updatedTask);
        runMap.set(runId, run);
        return { task: updatedTask, run };
      },
      async getTask(taskId) {
        return tasks.getTask(ctx, taskId);
      },
      refuseSteps(code) {
        refuseCode = code;
      },
      failModel() {
        shouldFail = true;
      },
      modelCallCount() {
        return 0;
      },
      async modelCalledEvents() {
        return [];
      },
      cleanup: () => h.stop(),
    };
  })) {
    it(`contract: ${tc.name}`, () => tc.run());
  }

  it('plans and boots a full execute-level workspace with goals and no harness or model driver', async () => {
    const h = await createBaseplateHarness({
      level: 'execute',
      driverDefinitions: makeNoModelDrivers(),
      kits: makeFullCommitKits('execute'),
      grants: { systemStore: ['tenancy'] },
      kitConfigs: {
        'procedure-executor': { defaultTool: 'verify.draft' },
      },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'u1' });
      const goals = h.kernel.requirePort<GoalsPort>(GOALS_PORT);
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const tools = h.kernel.requirePort<ToolsPort>(TOOLS_PORT);
      const artifacts = h.kernel.requirePort<ArtifactsPort>(ARTIFACTS_PORT);

      tools.registerTool({
        name: 'verify.draft',
        description: 'Draft verification tool',
        effect: 'draft',
        inputSchema: { type: 'object', properties: { subject: { type: 'string' } } },
        async execute(args) {
          return { data: { claim: { verdict: 'pass', goalRevision: 1 }, subject: args.subject }, untrusted: false };
        },
      });

      const goal = await goals.createGoal(ctx, {
        title: 'Verify draft with structured evidence',
        acceptanceCriteria: [
          {
            id: 'c1',
            description: 'Must produce trusted pass verdict at current revision',
            requiredEvidenceFields: [{ path: 'claim.verdict', equals: 'pass' }],
            evidenceGoalRevisionPath: 'claim.goalRevision',
          },
        ],
      });

      const task = await tasks.createTask(ctx, {
        prompt: 'Verify draft',
        goalId: goal.id,
        procedureInput: { subject: 'doc-42' },
      });
      const done = await tasks.runTask(ctx, task.id);
      assert.equal(done.status, 'completed');

      const run = (await tasks.getLatestRunForTask(ctx, task.id))!;
      const art = await artifacts.getLatestByKey(ctx, `procedure/${run.id}`);
      assert.ok(art);
      assert.equal(art.kind, 'evidence');
      assert.equal(art.trusted, true);
    } finally {
      await h.stop();
    }
  });

  it('a tool call refused by GUARD_COMMIT_CONFLICT is retried, then requeued with its checkpoint put back; the tool runs once', async () => {
    let conflicts = 0;
    const conflictKit: KitDefinition = {
      manifest: {
        id: 'test-conflicting-authorize',
        version: '0.1.0',
        needs: { minLevel: 'review' },
        provides: [],
        requires: [],
        optional: [],
        owns: [],
        collections: [],
        runs: [],
        contributes: [{ point: 'action.authorize', kind: 'guard', stage: 'conflict', phase: 'budget' }],
        events: { publishes: [], listens: [] },
        configSchema: EMPTY_CONFIG_SCHEMA,
      },
      create: () => ({
        guards: {
          conflict: () =>
            conflicts-- > 0
              ? { decision: 'deny', code: GUARD_COMMIT_CONFLICT, reason: 'lost a compare-and-set race' }
              : { decision: 'allow' },
        },
      }),
    };
    const h = await createBaseplateHarness({
      level: 'draft',
      driverDefinitions: makeNoModelDrivers(),
      kits: [...makeFullCommitKits('draft'), conflictKit],
      grants: { systemStore: ['tenancy'] },
      kitConfigs: { 'procedure-executor': { defaultTool: 'tool.once' } },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'u1' });
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      let runs = 0;
      h.kernel.requirePort<ToolsPort>(TOOLS_PORT).registerTool({
        name: 'tool.once',
        description: 'Counts its runs',
        effect: 'draft',
        inputSchema: { type: 'object', properties: {} },
        async execute() {
          runs++;
          return { data: { passed: true }, untrusted: false };
        },
      });

      // Two losses: retried in place, completes.
      conflicts = 2;
      const quick = await tasks.runTask(ctx, (await tasks.createTask(ctx, { prompt: 'p' })).id);
      assert.equal(quick.status, 'completed');
      assert.equal(runs, 1);

      // Losing every try: requeued (not halted), the tool never ran, the checkpoint is as before.
      conflicts = 1_000;
      const task = await tasks.createTask(ctx, { prompt: 'p2' });
      const requeued = await tasks.runTask(ctx, task.id);
      assert.equal(requeued.status, 'queued');
      assert.equal(requeued.haltCode, GUARD_COMMIT_CONFLICT);
      assert.equal(requeued.requeues, 1);
      assert.equal(runs, 1, 'a refused call never ran the tool');
      const run = (await tasks.getLatestRunForTask(ctx, task.id))!;
      assert.deepEqual(
        run.checkpoint.executorState,
        { format: 'procedure/1', phase: 'requeued', requeues: 1 },
        'no "invoked" state is left behind; the count stays on the run'
      );

      // Once the race clears, the requeued task runs its tool once and completes.
      conflicts = 0;
      const done = await tasks.runTask(ctx, task.id);
      assert.equal(done.status, 'completed');
      assert.equal(runs, 2);

      // Losing for good: the requeues in a row are counted on the run, so the task halts at the
      // limit (the task's own `requeues` is cleared each time its run resumes).
      conflicts = 1_000;
      const stuck = await tasks.createTask(ctx, { prompt: 'p3' });
      let last = await tasks.runTask(ctx, stuck.id);
      for (let i = 0; i < 20 && last.status === 'queued'; i++) last = await tasks.runTask(ctx, stuck.id);
      assert.equal(last.status, 'halted');
      assert.equal(last.haltCode, 'REQUEUE_LIMIT_EXCEEDED');
      assert.match(last.haltReason ?? '', /11 times in a row \(limit 10\)/);
      assert.equal(runs, 2, 'the refused calls never ran the tool');
    } finally {
      await h.stop();
    }
  });

  it("a tool whose runner was unavailable requeues its step with a growing pause, records nothing, and halts past the limit", async () => {
    const h = await createBaseplateHarness({
      level: 'draft',
      driverDefinitions: makeNoModelDrivers(),
      kits: makeFullCommitKits('draft'),
      grants: { systemStore: ['tenancy'] },
      kitConfigs: { 'procedure-executor': { defaultTool: 'tool.verify' } },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'u1' });
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const artifacts = h.kernel.requirePort<ArtifactsPort>(ARTIFACTS_PORT);
      let daemonUp = false;
      h.kernel.requirePort<ToolsPort>(TOOLS_PORT).registerTool({
        name: 'tool.verify',
        description: 'Runs the tests in a container',
        effect: 'read',
        inputSchema: { type: 'object', properties: {} },
        async execute() {
          if (!daemonUp) throw Object.assign(new Error('The Docker daemon is not reachable'), { code: CODE_RUNNER_UNAVAILABLE });
          return { data: { passed: true }, untrusted: false };
        },
      });

      assert.equal(RUNNER_UNAVAILABLE_CODE, CODE_RUNNER_UNAVAILABLE, 'the text this kit matches is the runner contract code');
      const task = await tasks.createTask(ctx, { prompt: 'verify' });
      const first = await tasks.runTask(ctx, task.id);
      assert.equal(first.status, 'queued', 'not failed: nothing ran');
      assert.equal(first.haltCode, 'RUNNER_UNAVAILABLE');
      assert.equal(first.requeues, 1);
      assert.equal(Date.parse(first.notBefore!) - ctx.nowMs(), 30_000);
      h.clock.advance(30_000);
      const second = await tasks.runTask(ctx, task.id);
      assert.equal(Date.parse(second.notBefore!) - ctx.nowMs(), 60_000, 'the pause doubles');
      const run = (await tasks.getLatestRunForTask(ctx, task.id))!;
      assert.equal(await artifacts.getLatestByKey(ctx, `procedure/${run.id}`), undefined, 'no evidence was recorded');

      daemonUp = true;
      h.clock.advance(60_000);
      assert.equal((await tasks.runTask(ctx, task.id)).status, 'completed');

      // A runner that stays down: halted once the requeues run out.
      daemonUp = false;
      const stuck = await tasks.createTask(ctx, { prompt: 'verify again' });
      let last = await tasks.runTask(ctx, stuck.id);
      for (let i = 0; i < 20 && last.status === 'queued'; i++) {
        h.clock.advance(10 * 60_000);
        last = await tasks.runTask(ctx, stuck.id);
      }
      assert.equal(last.status, 'halted');
      assert.equal(last.haltCode, 'REQUEUE_LIMIT_EXCEEDED');
    } finally {
      await h.stop();
    }
  });

  it('marks artifact trusted only when tool returns untrusted: false, and fails on unconfigured role', async () => {
    const h = await createBaseplateHarness({
      level: 'draft',
      driverDefinitions: makeNoModelDrivers(),
      kits: makeFullCommitKits('draft'),
      grants: { systemStore: ['tenancy'] },
      kitConfigs: {
        tasks: { allowedCreateRoles: ['*'] },
        'procedure-executor': {
          tools: { trusted_role: 'tool.trusted', untrusted_role: 'tool.untrusted' },
          defaultTool: 'tool.trusted',
        },
      },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'u1' });
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const tools = h.kernel.requirePort<ToolsPort>(TOOLS_PORT);
      const artifacts = h.kernel.requirePort<ArtifactsPort>(ARTIFACTS_PORT);

      tools.registerTool({
        name: 'tool.trusted',
        description: 'Trusted draft tool',
        effect: 'draft',
        inputSchema: { type: 'object', properties: {} },
        async execute() {
          return { data: { verdict: 'ok' }, untrusted: false };
        },
      });
      tools.registerTool({
        name: 'tool.untrusted',
        description: 'Untrusted draft tool',
        effect: 'draft',
        inputSchema: { type: 'object', properties: {} },
        async execute() {
          return { data: { verdict: 'maybe' }, untrusted: true };
        },
      });

      // Trusted tool -> artifact has trusted: true
      const tTrusted = await tasks.createTask(ctx, { prompt: 'Run trusted', workerRole: 'trusted_role' });
      const doneTrusted = await tasks.runTask(ctx, tTrusted.id);
      assert.equal(doneTrusted.status, 'completed');
      const runTrusted = (await tasks.getLatestRunForTask(ctx, tTrusted.id))!;
      const artTrusted = await artifacts.getLatestByKey(ctx, `procedure/${runTrusted.id}`);
      assert.equal(artTrusted?.trusted, true);

      // Untrusted tool -> artifact has NO trusted flag
      const tUntrusted = await tasks.createTask(ctx, { prompt: 'Run untrusted', workerRole: 'untrusted_role' });
      const doneUntrusted = await tasks.runTask(ctx, tUntrusted.id);
      assert.equal(doneUntrusted.status, 'completed');
      const runUntrusted = (await tasks.getLatestRunForTask(ctx, tUntrusted.id))!;
      const artUntrusted = await artifacts.getLatestByKey(ctx, `procedure/${runUntrusted.id}`);
      assert.equal(artUntrusted?.trusted, undefined);

      // Role missing from config.tools -> fails PROCEDURE_NOT_CONFIGURED (never falls back to defaultTool!)
      const tUnknownRole = await tasks.createTask(ctx, { prompt: 'Unknown role', workerRole: 'other_role' });
      const resUnknown = await tasks.runTask(ctx, tUnknownRole.id);
      assert.equal(resUnknown.status, 'failed');
      assert.equal(resUnknown.haltCode, CODE_PROCEDURE_NOT_CONFIGURED);
    } finally {
      await h.stop();
    }
  });

  it('carries input taint into the tool call: a task written from tainted context cannot run an execute tool', async () => {
    const h = await createBaseplateHarness({
      level: 'execute',
      driverDefinitions: makeNoModelDrivers(),
      kits: makeFullCommitKits('execute'),
      grants: { systemStore: ['tenancy'] },
      kitConfigs: {
        tasks: { allowedCreateRoles: ['*'] },
        'procedure-executor': { tools: { apply: 'ext.apply', check: 'ext.check' } },
      },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'u1' });
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const tools = h.kernel.requirePort<ToolsPort>(TOOLS_PORT);
      let applied = 0;
      const checkEnvs: { tainted?: boolean; modelFree?: boolean }[] = [];
      tools.registerTool({
        name: 'ext.apply',
        description: 'Writes to an external system',
        effect: 'execute',
        inputSchema: { type: 'object', properties: { target: { type: 'string' } } },
        async execute() {
          applied++;
          return { data: { applied: true }, untrusted: false };
        },
      });
      tools.registerTool({
        name: 'ext.check',
        description: 'Reads an external system',
        effect: 'read',
        inputSchema: { type: 'object', properties: { target: { type: 'string' } } },
        async execute(args, env) {
          checkEnvs.push({ ...(env.tainted !== undefined ? { tainted: env.tainted } : {}), ...(env.modelFree !== undefined ? { modelFree: env.modelFree } : {}) });
          return { data: { seen: args.target }, untrusted: false };
        },
      });

      const grants = h.kernel.requirePort<GrantsPort>(GRANTS_PORT);
      await grants.issueGrant(ctx, { actorId: 'u1', tools: ['ext.apply'], effects: ['execute'] });

      // A child task a tainted parent delegated carries the marker item (tainted: true).
      const marked = await tasks.createTask(ctx, {
        prompt: 'Apply',
        workerRole: 'apply',
        procedureInput: { target: 'prod' },
        contextItems: [
          {
            id: 'delegation-taint:parent-1',
            source: 'delegation:parent',
            tenantId: 't1',
            kind: 'delegation_taint',
            content: 'Parent task context was tainted.',
            tainted: true,
          },
        ],
      });
      const blocked = await tasks.runTask(ctx, marked.id);
      assert.equal(blocked.status, 'halted');
      assert.equal(blocked.haltCode, 'TAINTED_WRITE_BLOCKED');
      assert.equal(applied, 0);
      const blockedRun = (await tasks.getLatestRunForTask(ctx, marked.id))!;
      assert.equal(blockedRun.checkpoint.tainted, true);

      // The plan's marker for a procedureInput copied from a tainted step blocks the same way.
      const fromTaintedStep = await tasks.createTask(ctx, {
        prompt: 'Apply',
        workerRole: 'apply',
        procedureInput: { target: 'prod' },
        contextItems: [
          { id: 'plan-input-taint:s1', source: 'planner', tenantId: 't1', kind: 'input_taint', content: {}, tainted: true },
        ],
      });
      const blockedToo = await tasks.runTask(ctx, fromTaintedStep.id);
      assert.equal(blockedToo.status, 'halted');
      assert.equal(blockedToo.haltCode, 'TAINTED_WRITE_BLOCKED');
      assert.equal(applied, 0);

      // Reads still run on tainted input, and the run's checkpoint stays tainted.
      const read = await tasks.createTask(ctx, {
        prompt: 'Check',
        workerRole: 'check',
        procedureInput: { target: 'prod' },
        contextItems: [
          { id: 'plan-input-taint:s2', source: 'planner', tenantId: 't1', kind: 'input_taint', content: {}, tainted: true },
        ],
      });
      const readDone = await tasks.runTask(ctx, read.id);
      assert.equal(readDone.status, 'completed');
      const readRun = (await tasks.getLatestRunForTask(ctx, read.id))!;
      assert.equal(readRun.checkpoint.tainted, true);
      // The tool learns both: the call came from tainted data, and no model chose it (a procedure step).
      assert.deepEqual(checkEnvs.at(-1), { tainted: true, modelFree: true });

      // Tainted context no model reads here (a retry's failure details) does not touch the
      // procedureInput, so it does not taint the call.
      const withDiagnostics = await tasks.createTask(ctx, {
        prompt: 'Apply',
        workerRole: 'apply',
        procedureInput: { target: 'prod' },
        contextItems: [{ id: 'retry-1', source: 'planner', tenantId: 't1', kind: 'plan.retry', content: 'exit 1', tainted: true }],
      });
      assert.equal((await tasks.runTask(ctx, withDiagnostics.id)).status, 'completed');
      assert.equal(applied, 1);

      // Clean context still writes.
      const clean = await tasks.createTask(ctx, {
        prompt: 'Apply',
        workerRole: 'apply',
        procedureInput: { target: 'prod' },
        contextItems: [{ id: 'sys-1', source: 'system', tenantId: 't1', kind: 'note', content: 'release window' }],
      });
      const cleanDone = await tasks.runTask(ctx, clean.id);
      assert.equal(cleanDone.status, 'completed');
      assert.equal(applied, 2);
    } finally {
      await h.stop();
    }
  });

  it('reconciles execute tools after unknown outcome (CONFIRMED and REJECTED) without running the tool twice', async () => {
    const h = await createBaseplateHarness({
      level: 'execute',
      driverDefinitions: makeNoModelDrivers(),
      kits: makeFullCommitKits('execute'),
      grants: { systemStore: ['tenancy'] },
      kitConfigs: {
        'procedure-executor': { defaultTool: 'ext.apply' },
      },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'u1' });
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const tools = h.kernel.requirePort<ToolsPort>(TOOLS_PORT);
      const grants = h.kernel.requirePort<GrantsPort>(GRANTS_PORT);
      const operations = h.kernel.requirePort<OperationsPort>(OPERATIONS_PORT);

      let invocations = 0;
      tools.registerTool({
        name: 'ext.apply',
        description: 'External execute tool that times out ambiguously',
        effect: 'execute',
        inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
        async execute() {
          invocations++;
          throw Object.assign(new Error('network timeout after send'), { code: 'ETIMEDOUT' });
        },
      });
      await grants.issueGrant(ctx, {
        actorId: 'u1',
        tools: ['ext.apply'],
        effects: ['execute'],
      });

      // Case A: reconciled CONFIRMED -> task wakes, resumes, completes with stored result, tool ran ONCE.
      const t1 = await tasks.createTask(ctx, { prompt: 'Apply 1', procedureInput: { id: '1' } });
      const after1 = await tasks.runTask(ctx, t1.id);
      assert.equal(after1.status, 'reconciling');
      assert.equal(invocations, 1);

      const run1 = (await tasks.getLatestRunForTask(ctx, t1.id))!;
      await operations.reconcileOperation(ctx, `proc:${run1.id}`, {
        status: 'CONFIRMED',
        result: { receiptId: 'rcpt-100' },
        note: 'Verified upstream',
      });
      await h.kernel.drainEvents('t1');
      assert.equal((await tasks.getTask(ctx, t1.id))?.status, 'queued');

      const completed1 = await tasks.runTask(ctx, t1.id);
      assert.equal(completed1.status, 'completed');
      assert.deepEqual(completed1.structuredOutput, { receiptId: 'rcpt-100' });
      assert.equal(invocations, 1);

      // Case B: reconciled REJECTED -> task wakes, resumes, transitions to failed, tool ran ONCE.
      const t2 = await tasks.createTask(ctx, { prompt: 'Apply 2', procedureInput: { id: '2' } });
      const after2 = await tasks.runTask(ctx, t2.id);
      assert.equal(after2.status, 'reconciling');
      assert.equal(invocations, 2);

      const run2 = (await tasks.getLatestRunForTask(ctx, t2.id))!;
      await operations.reconcileOperation(ctx, `proc:${run2.id}`, {
        status: 'REJECTED',
        errorCode: 'UPSTREAM_DECLINED',
        errorMessage: 'Declined by remote service',
      });
      await h.kernel.drainEvents('t1');
      const failed2 = await tasks.runTask(ctx, t2.id);
      assert.equal(failed2.status, 'failed');
      assert.equal(failed2.haltCode, 'UPSTREAM_DECLINED');
      assert.equal(invocations, 2);
    } finally {
      await h.stop();
    }
  });

  it('a result settled through reconcile never becomes trusted evidence, even when it claims untrusted: false', async () => {
    const h = await createBaseplateHarness({
      level: 'execute',
      driverDefinitions: makeNoModelDrivers(),
      kits: makeFullCommitKits('execute'),
      grants: { systemStore: ['tenancy'] },
      kitConfigs: { 'procedure-executor': { defaultTool: 'ext.verify' } },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'u1' });
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const tools = h.kernel.requirePort<ToolsPort>(TOOLS_PORT);
      const grants = h.kernel.requirePort<GrantsPort>(GRANTS_PORT);
      const goals = h.kernel.requirePort<GoalsPort>(GOALS_PORT);
      const artifacts = h.kernel.requirePort<ArtifactsPort>(ARTIFACTS_PORT);
      const operations = h.kernel.requirePort<OperationsPort>(OPERATIONS_PORT);

      tools.registerTool({
        name: 'ext.verify',
        description: 'External check whose outcome is lost in transit',
        effect: 'execute',
        inputSchema: { type: 'object', properties: {} },
        async execute() {
          throw Object.assign(new Error('network timeout after send'), { code: 'ETIMEDOUT' });
        },
      });
      await grants.issueGrant(ctx, { actorId: 'u1', tools: ['ext.verify'], effects: ['execute'] });
      const goal = await goals.createGoal(ctx, {
        title: 'Needs a trusted pass verdict',
        acceptanceCriteria: [
          { id: 'c1', description: 'Trusted verdict', requiredEvidenceFields: [{ path: 'verdict', equals: 'pass' }] },
        ],
      });

      const task = await tasks.createTask(ctx, { prompt: 'Verify', goalId: goal.id });
      assert.equal((await tasks.runTask(ctx, task.id)).status, 'reconciling');
      const run = (await tasks.getLatestRunForTask(ctx, task.id))!;

      // A person settles the operation and claims the result is trusted.
      await operations.reconcileOperation(ctx, `proc:${run.id}`, {
        status: 'CONFIRMED',
        result: { data: { verdict: 'pass' }, untrusted: false },
      });
      await h.kernel.drainEvents('t1');

      const after = await tasks.runTask(ctx, task.id);
      assert.equal(after.status, 'failed');
      assert.equal(after.haltCode, 'GOAL_CRITERIA_UNMET');
      const art = await artifacts.getLatestByKey(ctx, `procedure/${run.id}`);
      assert.ok(art);
      assert.equal(art.trusted, undefined);
    } finally {
      await h.stop();
    }
  });

  it('treats a reconciled operation record as untrusted even when its stored result says otherwise', async () => {
    // An operations@1 record settled by a person before the journal marked such results untrusted:
    // the executor must not take the stored `untrusted: false` at its word.
    const legacyRecord = (opKey: string, tenantId: string) =>
      ({
        id: `op_${opKey}`,
        opKey,
        tenantId,
        toolName: 'ext.legacy',
        effect: 'execute',
        // The record of this very call (the executor refuses one made with other arguments).
        paramsHash: operationParamsHash('ext.legacy', {}),
        status: 'CONFIRMED',
        result: { data: { verdict: 'pass' }, untrusted: false },
        reconciledBy: 'person-1',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      }) as const;
    const stubOperations: OperationsPort = {
      async getByOpKey(c, opKey) {
        return legacyRecord(opKey, c.tenantId);
      },
      async listOperations() {
        return [];
      },
      async reconcileOperation() {
        throw new Error('unused');
      },
    };
    const stubOperationsKit: KitDefinition = {
      manifest: {
        id: 'stub-operations-legacy',
        version: '0.1.0',
        needs: { minLevel: 'review' },
        provides: [OPERATIONS_PORT],
        requires: [],
        optional: [],
        owns: [],
        collections: [],
        runs: [],
        contributes: [],
        events: { publishes: [], listens: [] },
        configSchema: EMPTY_CONFIG_SCHEMA,
      },
      create() {
        return { ports: { [OPERATIONS_PORT]: stubOperations } };
      },
    };

    const h = await createBaseplateHarness({
      level: 'draft',
      driverDefinitions: makeNoModelDrivers(),
      kits: [...makeFullCommitKits('draft'), stubOperationsKit],
      grants: { systemStore: ['tenancy'] },
      kitConfigs: { 'procedure-executor': { defaultTool: 'ext.legacy' } },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'u1' });
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const tools = h.kernel.requirePort<ToolsPort>(TOOLS_PORT);
      const goals = h.kernel.requirePort<GoalsPort>(GOALS_PORT);
      const artifacts = h.kernel.requirePort<ArtifactsPort>(ARTIFACTS_PORT);

      let invocations = 0;
      tools.registerTool({
        name: 'ext.legacy',
        description: 'Journaled tool whose operation was already settled',
        effect: 'execute',
        inputSchema: { type: 'object', properties: {} },
        async execute() {
          invocations++;
          return { data: { verdict: 'pass' }, untrusted: false };
        },
      });
      const goal = await goals.createGoal(ctx, {
        title: 'Needs a trusted pass verdict',
        acceptanceCriteria: [
          { id: 'c1', description: 'Trusted verdict', requiredEvidenceFields: [{ path: 'verdict', equals: 'pass' }] },
        ],
      });

      const task = await tasks.createTask(ctx, { prompt: 'Verify', goalId: goal.id });
      const after = await tasks.runTask(ctx, task.id);
      assert.equal(invocations, 0, 'the journal lookup settles the call before any invoke');
      assert.equal(after.status, 'failed');
      assert.equal(after.haltCode, 'GOAL_CRITERIA_UNMET');
      const run = (await tasks.getLatestRunForTask(ctx, task.id))!;
      const art = await artifacts.getLatestByKey(ctx, `procedure/${run.id}`);
      assert.ok(art);
      assert.equal(art.trusted, undefined);
    } finally {
      await h.stop();
    }
  });

  it('parks commit tools on approval without holding a budget reservation, executes once when approved, and halts when rejected', async () => {
    const clock = new FakeClock(1_767_225_600_000);
    const h = await createBaseplateHarness({
      level: 'commit',
      clock,
      driverDefinitions: makeNoModelDrivers(),
      kits: makeFullCommitKits('commit'),
      grants: { systemStore: ['tenancy'] },
      kitConfigs: {
        'procedure-executor': { defaultTool: 'ledger.commit' },
      },
    });
    try {
      const requesterCtx = h.kernel.createContext({ tenantId: 't1', actorId: 'agent-a' });
      const approverCtx = h.kernel.createContext({ tenantId: 't1', actorId: 'human-approver' });
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const tools = h.kernel.requirePort<ToolsPort>(TOOLS_PORT);
      const approvals = h.kernel.requirePort<ApprovalsPort>(APPROVALS_PORT);
      const budget = h.kernel.requirePort<BudgetPort>(BUDGET_PORT);

      await budget.setScopeBudget(requesterCtx, 'scope-commit', { maxSteps: 10, maxTokens: 1000, maxCostUsd: 1.0 });

      let commitCalls = 0;
      tools.registerTool({
        name: 'ledger.commit',
        description: 'Commit ledger transfer',
        effect: 'commit',
        inputSchema: { type: 'object', required: ['amount'], properties: { amount: { type: 'number' } } },
        async execute(args) {
          commitCalls++;
          return { data: { committedAmount: args.amount }, untrusted: false };
        },
      });

      // Approved flow: parks on approval, holds NO budget reservation even after advancing past reservation TTL.
      const tApprove = await tasks.createTask(requesterCtx, {
        prompt: 'Commit 50',
        scopeId: 'scope-commit',
        procedureInput: { amount: 50 },
      });
      const parked = await tasks.runTask(requesterCtx, tApprove.id);
      assert.equal(parked.status, 'waiting');
      assert.equal(commitCalls, 0);

      clock.advance(60 * 60 * 1000); // 1 hour > reservation lifetime
      const ledgerWhileParked = await budget.getScopeBudget(requesterCtx, 'scope-commit');
      assert.equal(ledgerWhileParked?.reservations, undefined);
      assert.equal(ledgerWhileParked?.usedSteps, 1);

      const pending = await approvals.listApprovals(approverCtx, { status: 'pending', taskId: tApprove.id });
      assert.equal(pending.length, 1);
      await approvals.decideApproval(approverCtx, pending[0]!.id, { decision: 'approved', reason: 'looks good' });
      await h.kernel.drainEvents('t1');

      const woken = await tasks.getTask(requesterCtx, tApprove.id);
      assert.equal(woken?.status, 'queued');

      const done = await tasks.runTask(requesterCtx, tApprove.id);
      assert.equal(done.status, 'completed');
      assert.deepEqual(done.structuredOutput, { committedAmount: 50 });
      assert.equal(commitCalls, 1);
      // Resuming the parked call did NOT re-charge another step on the budget.
      assert.equal((await budget.getScopeBudget(requesterCtx, 'scope-commit'))?.usedSteps, 1);

      // Rejected flow: halts with APPROVAL_REJECTED and never executes the tool.
      const tReject = await tasks.createTask(requesterCtx, {
        prompt: 'Commit 999',
        scopeId: 'scope-commit',
        procedureInput: { amount: 999 },
      });
      const parked2 = await tasks.runTask(requesterCtx, tReject.id);
      assert.equal(parked2.status, 'waiting');
      const pending2 = await approvals.listApprovals(approverCtx, { status: 'pending', taskId: tReject.id });
      assert.equal(pending2.length, 1);
      await approvals.decideApproval(approverCtx, pending2[0]!.id, { decision: 'rejected', reason: 'too large' });
      await h.kernel.drainEvents('t1');

      const halted = await tasks.runTask(requesterCtx, tReject.id);
      assert.equal(halted.status, 'halted');
      assert.equal(halted.haltCode, 'APPROVAL_REJECTED');
      assert.equal(commitCalls, 1);
    } finally {
      await h.stop();
    }
  });

  it('recovers from a crash between tool execution and post-tool checkpoint without running the execute tool again', async () => {
    let crashNextRunCheckpoint = false;
    let toolCalls = 0;

    // Hook store.commit to simulate a process crash right when the post-tool checkpoint (step: 1) is written.
    const crashingStoreDef: DriverDefinition = {
      ...memoryStoreDriver,
      async create(env, cfg) {
        const inner = (await memoryStoreDriver.create(env, cfg)) as import('@neusym/sdk').StoreSlot;
        return new Proxy(inner, {
          get(target, prop, receiver) {
            const val = Reflect.get(target, prop, receiver) as unknown;
            if (typeof val !== 'function') return val;
            const bound = (val as (...a: unknown[]) => unknown).bind(target);
            if (prop !== 'commit') return bound;
            return async (batch: Parameters<import('@neusym/sdk').StoreSlot['commit']>[0]) => {
              if (
                crashNextRunCheckpoint &&
                batch.writes?.some(
                  (w) =>
                    w.kind === 'put' &&
                    w.collection === 'runs' &&
                    (w.data.checkpoint as { step?: number } | undefined)?.step === 1
                )
              ) {
                crashNextRunCheckpoint = false;
                throw new Error('SIMULATED_PROCESS_CRASH_AFTER_TOOL');
              }
              return target.commit(batch);
            };
          },
        });
      },
    };

    const drivers = makeNoModelDrivers();
    drivers.set('store', crashingStoreDef);

    const h = await createBaseplateHarness({
      level: 'execute',
      driverDefinitions: drivers,
      kits: makeFullCommitKits('execute'),
      grants: { systemStore: ['tenancy'] },
      kitConfigs: { 'procedure-executor': { defaultTool: 'ext.once' } },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'u1' });
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const tools = h.kernel.requirePort<ToolsPort>(TOOLS_PORT);
      const grants = h.kernel.requirePort<GrantsPort>(GRANTS_PORT);

      tools.registerTool({
        name: 'ext.once',
        description: 'Execute once tool',
        effect: 'execute',
        inputSchema: { type: 'object', properties: { tag: { type: 'string' } } },
        async execute(args) {
          toolCalls++;
          return { data: { executedTag: args.tag }, untrusted: false };
        },
      });
      await grants.issueGrant(ctx, { actorId: 'u1', tools: ['ext.once'], effects: ['execute'] });

      const task = await tasks.createTask(ctx, { prompt: 'Run once', procedureInput: { tag: 'abc' } });
      crashNextRunCheckpoint = true;
      await assert.rejects(tasks.runTask(ctx, task.id), /SIMULATED_PROCESS_CRASH_AFTER_TOOL/);
      assert.equal(toolCalls, 1);

      // Resume: journal already holds CONFIRMED -> completes with stored result and NEVER calls tool again!
      const resumed = await tasks.runTask(ctx, task.id);
      assert.equal(resumed.status, 'completed');
      assert.deepEqual(resumed.structuredOutput, { executedTag: 'abc' });
      assert.equal(toolCalls, 1);
      // The journal confirmed the tool's own result, so its `untrusted: false` still counts.
      const run = (await tasks.getLatestRunForTask(ctx, task.id))!;
      const art = await h.kernel.requirePort<ArtifactsPort>(ARTIFACTS_PORT).getLatestByKey(ctx, `procedure/${run.id}`);
      assert.equal(art?.trusted, true);
    } finally {
      await h.stop();
    }
  });

  it('keys a tool with opKeyFields on its business fields: a second task of the same operation replays it, other arguments or a missing field never run', async () => {
    const h = await createBaseplateHarness({
      level: 'execute',
      driverDefinitions: makeNoModelDrivers(),
      kits: makeFullCommitKits('execute'),
      grants: { systemStore: ['tenancy'] },
      kitConfigs: {
        'procedure-executor': { defaultTool: 'ext.publish' },
      },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'u1' });
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const tools = h.kernel.requirePort<ToolsPort>(TOOLS_PORT);
      const grants = h.kernel.requirePort<GrantsPort>(GRANTS_PORT);
      const operations = h.kernel.requirePort<OperationsPort>(OPERATIONS_PORT);
      const artifacts = h.kernel.requirePort<ArtifactsPort>(ARTIFACTS_PORT);

      let invocations = 0;
      tools.registerTool({
        name: 'ext.publish',
        description: 'External write keyed on the record it publishes',
        effect: 'execute',
        opKeyFields: ['recordId'],
        dataContract: { evidenceFields: ['recordId', 'status'] },
        inputSchema: { type: 'object', properties: { recordId: { type: 'string' }, note: { type: 'string' } } },
        async execute(args) {
          invocations++;
          return { data: { recordId: args.recordId, status: 'published', receipt: `rcpt-${invocations}` }, untrusted: false };
        },
      });
      await grants.issueGrant(ctx, { actorId: 'u1', tools: ['ext.publish'], effects: ['execute'] });

      // First task runs the tool, under the business key the gateway would derive.
      const first = await tasks.runTask(ctx, (await tasks.createTask(ctx, { prompt: 'Publish', procedureInput: { recordId: 'r1', note: 'x' } })).id);
      assert.equal(first.status, 'completed');
      assert.equal(invocations, 1);
      const key = businessOpKey(tools.getTool('ext.publish')!, { recordId: 'r1' });
      assert.ok(key !== undefined && 'opKey' in key);
      assert.equal((await operations.getByOpKey(ctx, key.opKey))?.status, 'CONFIRMED');

      // Its evidence names the tool, and its observation carries the declared evidence fields.
      const firstRun = (await tasks.getLatestRunForTask(ctx, first.id))!;
      const evidence = await artifacts.getLatestByKey(ctx, `procedure/${firstRun.id}`);
      assert.equal(evidence?.trusted, true);
      assert.equal(evidence?.metadata?.[ARTIFACT_METADATA_PRODUCED_BY_TOOL], 'ext.publish');
      const obs = firstRun.checkpoint.observations?.find((o) => o.toolName === 'ext.publish');
      assert.equal(obs?.effect, 'execute');
      assert.deepEqual(obs?.evidence, { recordId: 'r1', status: 'published' });

      // A second task of the same operation (a plan retry) gets the journaled result; the tool does not run.
      const second = await tasks.runTask(ctx, (await tasks.createTask(ctx, { prompt: 'Publish again', procedureInput: { recordId: 'r1', note: 'x' } })).id);
      assert.equal(second.status, 'completed');
      assert.deepEqual(second.structuredOutput, first.structuredOutput);
      assert.equal(invocations, 1);

      // The same business key with other arguments is another call: never replayed as this one, never run.
      const other = await tasks.runTask(ctx, (await tasks.createTask(ctx, { prompt: 'Publish other', procedureInput: { recordId: 'r1', note: 'y' } })).id);
      assert.equal(other.status, 'failed');
      assert.equal(other.haltCode, 'OPERATION_PARAMS_MISMATCH');
      assert.equal(invocations, 1);

      // A task without the key field fails before anything runs.
      const unkeyed = await tasks.runTask(ctx, (await tasks.createTask(ctx, { prompt: 'Publish unkeyed', procedureInput: { note: 'z' } })).id);
      assert.equal(unkeyed.status, 'failed');
      assert.equal(unkeyed.haltCode, 'OP_KEY_FIELD_MISSING');
      assert.equal(invocations, 1);

      // A different record is a different operation.
      const next = await tasks.runTask(ctx, (await tasks.createTask(ctx, { prompt: 'Publish r2', procedureInput: { recordId: 'r2' } })).id);
      assert.equal(next.status, 'completed');
      assert.equal(invocations, 2);
    } finally {
      await h.stop();
    }
  });

  // A tool that only reads outside state (CI checks) may wait too; it need not claim `draft`.
  for (const effect of ['read', 'draft'] as const) {
    it(`a step parked on an external signal calls its ${effect} tool again when the host resolves it, and reads the new state`, async () => {
      const h = await createBaseplateHarness({
        level: 'draft',
        driverDefinitions: makeNoModelDrivers(),
        kits: makeFullCommitKits('draft'),
        grants: { systemStore: ['tenancy'] },
        kitConfigs: { 'procedure-executor': { defaultTool: 'checks.await' } },
      });
      try {
        const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'u1' });
        const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
        const tools = h.kernel.requirePort<ToolsPort>(TOOLS_PORT);

        // The outside state the tool reads: still running at first, then finished.
        let state: 'running' | 'passed' = 'running';
        let reads = 0;
        tools.registerTool({
          name: 'checks.await',
          description: 'Reads the state of a check that runs elsewhere; waits while it runs',
          effect,
          inputSchema: { type: 'object', properties: { ref: { type: 'string' } } },
          async execute(args) {
            reads++;
            if (state === 'running') return { data: {}, untrusted: false, wait: { kind: 'external.checks', ref: String(args.ref) } };
            return { data: { checks: state }, untrusted: false };
          },
        });

        const task = await tasks.createTask(ctx, { prompt: 'Await checks', procedureInput: { ref: 'repo@sha-1' } });
        const parked = await tasks.runTask(ctx, task.id);
        assert.equal(parked.status, 'waiting');
        assert.deepEqual(parked.waitingFor, { kind: 'external.checks', ref: 'repo@sha-1' });
        assert.equal(reads, 1);

        // The outside world changes; the host wakes the task. The signal says nothing about the state.
        state = 'passed';
        const operator = h.kernel.createContext({ tenantId: 't1', actorId: 'operator-1' });
        await tasks.resolveExternalSignal!(operator, { kind: 'external.checks', ref: 'repo@sha-1', resolutionId: 'delivery-1' });
        await h.kernel.drainEvents('t1');
        assert.equal((await tasks.getTask(ctx, task.id))?.status, 'queued');

        const done = await tasks.runTask(ctx, task.id);
        assert.equal(done.status, 'completed');
        assert.deepEqual(done.structuredOutput, { checks: 'passed' });
        assert.equal(reads, 2, 'the woken step called its tool again');
      } finally {
        await h.stop();
      }
    });
  }
});
