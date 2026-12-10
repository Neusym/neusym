import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { executeCommand, openWorkspace } from '@neusym/cli';
import { BLOBS_PORT, type BlobsDriver } from '@neusym/contract-blobs';
import { CONSTRAINTS_PORT, type ConstraintsPort } from '@neusym/contract-constraints';
import { DIAGNOSTICS_PORT, type DiagnosticsPort } from '@neusym/contract-diagnostics';
import { EVALS_PORT, type EvalsPort } from '@neusym/contract-evals';
import {
  CODE_CAPTURE_INSUFFICIENT,
  CODE_TRAJECTORY_EVAL_RUN_FORBIDDEN,
  EXECUTOR_PORT,
  TRAJECTORY_FORMAT,
  type ExecutorPort,
} from '@neusym/contract-executor';
import { MEMORY_PORT, type MemoryPort } from '@neusym/contract-memory';
import type { ModelRequest } from '@neusym/contract-model';
import { MODEL_ROUTER_PORT, type ModelRouterPort } from '@neusym/contract-model-router';
import { SECRETS_PORT, type SecretsPort } from '@neusym/contract-secrets';
import { SKILLS_PORT, type SkillsPort } from '@neusym/contract-skills';
import { TASKS_PORT, type TasksPort } from '@neusym/contract-tasks';
import { TOOLS_PORT, type ToolDefinition, type ToolsPort } from '@neusym/contract-tools';
import { WORKING_STATE_PORT, type WorkingStatePort } from '@neusym/contract-working-state';
import memoryBlobsDriver from '@neusym/driver-blobs-memory';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import scriptedCliHarnessDriver from '@neusym/driver-cli-harness-scripted';
import scriptedModelDriver, { type ScriptedTurn } from '@neusym/driver-model-scripted';
import processRunnerDriver from '@neusym/driver-runner-process';
import memorySearchIndexDriver from '@neusym/driver-search-index-memory';
import memoryStoreDriver from '@neusym/driver-store-memory';
import memoryTelemetryDriver, { type MemoryTelemetry } from '@neusym/driver-telemetry-memory';
import envVaultDriver from '@neusym/driver-vault-env';
import actionGateKit from '@neusym/kit-action-gate';
import artifactsKit from '@neusym/kit-artifacts';
import auditLedgerKit from '@neusym/kit-audit-ledger';
import budgetKit from '@neusym/kit-budget';
import cliExecutorKit from '@neusym/kit-cli-executor';
import completionGateKit from '@neusym/kit-completion-gate';
import constraintsKit from '@neusym/kit-constraints';
import diagnosticsKit from '@neusym/kit-diagnostics';
import evalsKit from '@neusym/kit-evals';
import goalsKit from '@neusym/kit-goals';
import harnessKit from '@neusym/kit-harness';
import injectionGuardKit from '@neusym/kit-injection-guard';
import memoryKit from '@neusym/kit-memory';
import observabilityKit from '@neusym/kit-observability';
import operationJournalKit from '@neusym/kit-operation-journal';
import secretsKit from '@neusym/kit-secrets';
import skillsKit from '@neusym/kit-skills';
import tasksKit from '@neusym/kit-tasks';
import tenancyKit from '@neusym/kit-tenancy';
import toolGatewayKit from '@neusym/kit-tool-gateway';
import validatorsKit from '@neusym/kit-validators';
import workingStateKit from '@neusym/kit-working-state';
import { assembleRunTrace, assembleSessionTrace } from '@neusym/operator';
import {
  EMPTY_CONFIG_SCHEMA,
  type DriverDefinition,
  type KitDefinition,
} from '@neusym/sdk';
import { createOperatorServer } from '@neusym/server';
import { createBaseplateHarness } from '@neusym/testkit';

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));

/** Lightweight OSS test kit that captures the executor port facade exposed to kits. */
function makeFacadeInspectorKit(): {
  readonly kit: KitDefinition;
  getFacade: () => ExecutorPort | undefined;
} {
  let captured: ExecutorPort | undefined;
  const kit: KitDefinition = {
    manifest: {
      id: 'test-facade-inspector',
      version: '0.1.0',
      needs: { minLevel: 'review' },
      provides: [],
      requires: [],
      optional: [EXECUTOR_PORT],
      owns: [],
      collections: [],
      runs: [],
      contributes: [],
      events: { publishes: [], listens: [] },
      configSchema: EMPTY_CONFIG_SCHEMA,
    },
    create(rt) {
      captured = rt.getPort<ExecutorPort>(EXECUTOR_PORT);
      return {};
    },
  };
  return { kit, getFacade: () => captured };
}

/** Lightweight OSS test stub for `model-router@1` to prove `model_route` attribution without EE packages. */
const stubModelRouterKit: KitDefinition = {
  manifest: {
    id: 'test-model-router-stub',
    version: '0.1.0',
    needs: { minLevel: 'review' },
    provides: [MODEL_ROUTER_PORT],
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
    const port: ModelRouterPort = {
      async selectRoute() {
        return {
          routeId: 'route-fast',
          policyHash: 'policy-hash-v1',
          primaryModel: 'scripted-fast',
          candidates: ['scripted-fast'],
          skippedInCooldown: [],
        };
      },
      async recordOutcome(_ctx, outcome) {
        return {
          modelId: outcome.modelId,
          state: 'healthy',
          consecutiveFailures: 0,
          cooldownUntilMs: 0,
          updatedAt: '2026-01-01T00:00:00.000Z',
        };
      },
      async getHealth() {
        return undefined;
      },
      async setRoute(_ctx, route) {
        return route;
      },
      async getRoute() {
        return undefined;
      },
      async listRoutes() {
        return [];
      },
    };
    return { ports: { [MODEL_ROUTER_PORT]: port } };
  },
};

function makeBaseDrivers(): Map<string, DriverDefinition> {
  return new Map<string, DriverDefinition>([
    ['store', memoryStoreDriver],
    ['bus', inprocBusDriver],
    ['vault', envVaultDriver],
    ['model', scriptedModelDriver],
    ['telemetry', memoryTelemetryDriver],
    ['blobs', memoryBlobsDriver],
    ['search-index', memorySearchIndexDriver],
  ]);
}

describe('Full-System Tracing, Attribution & Trajectory Export', () => {
  it('1:1 replays exported harness trajectories, strips hostMembers from kit facades, and refuses eval/non-live kit exports', async () => {
    const inspector = makeFacadeInspectorKit();
    const observedCalls: string[] = [];
    const lookupTool: ToolDefinition = {
      name: 'inventory_read',
      description: 'Reads inventory status by SKU.',
      effect: 'read',
      inputSchema: { type: 'object', properties: { sku: { type: 'string' } }, required: ['sku'] },
      execute(args) {
        const sku = String(args.sku ?? '');
        observedCalls.push(sku);
        return { data: { sku, available: 42 } };
      },
    };

    const h = await createBaseplateHarness({
      level: 'review',
      kits: [
        tenancyKit,
        secretsKit,
        injectionGuardKit,
        budgetKit,
        toolGatewayKit,
        tasksKit,
        harnessKit,
        observabilityKit,
        diagnosticsKit,
        evalsKit,
        inspector.kit,
      ],
      driverDefinitions: makeBaseDrivers(),
      runtimeOverrides: {
        vault: { env: {} },
        model: {
          turns: [
            { toolCalls: [{ id: 'c1', toolName: 'inventory_read', args: { sku: 'SKU-A' } }] },
            { toolCalls: [{ id: 'c2', toolName: 'inventory_read', args: { sku: 'SKU-B' } }] },
            { text: 'Both SKUs have 42 units available.' },
            { text: 'Shadow check complete.' },
            { text: 'Trial check complete.' },
          ] satisfies ScriptedTurn[],
        },
      },
      grants: { systemStore: ['tenancy'] },
    });

    try {
      const tools = h.kernel.requirePort<ToolsPort>(TOOLS_PORT);
      tools.registerTool(lookupTool);
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const hostExec = h.kernel.requirePort<ExecutorPort>(EXECUTOR_PORT);
      const kitExecFacade = inspector.getFacade();
      assert.ok(kitExecFacade, 'inspector kit received executor@1 facade');

      // 1. Host-only member is present on kernel.getPort, stripped from kit port facade (facades.ts).
      assert.equal(typeof hostExec.exportEvalRunTrajectory, 'function');
      assert.equal(kitExecFacade.exportEvalRunTrajectory, undefined);
      assert.equal(typeof kitExecFacade.exportRunTrajectory, 'function');

      const ctx = h.kernel.createContext({ tenantId: 't1', sessionId: 'sess-replay' });
      const created = await tasks.createTask(ctx, { prompt: 'Check SKU-A and SKU-B inventory.' });
      const done = await tasks.runTask(ctx, created.id);
      await h.kernel.drainEvents('t1');
      assert.equal(done.status, 'completed', `expected completed, got ${done.status} (${done.haltCode}: ${done.haltReason})`);
      assert.deepEqual(observedCalls, ['SKU-A', 'SKU-B']);

      const traj = await hostExec.exportRunTrajectory!(ctx, done.activeRunId!);
      assert.ok(traj);
      assert.equal(traj.format, TRAJECTORY_FORMAT);
      assert.equal(traj.traceId, ctx.traceId);
      assert.equal(traj.sessionId, 'sess-replay');
      assert.equal(traj.observations.length, 2);

      // 2. 1:1 scripted replay from the exported assistant turns reproduces the exact tool call order.
      const replayTurns: ScriptedTurn[] = traj.messages
        .filter((m) => m.role === 'assistant')
        .map((m) =>
          m.toolCalls && m.toolCalls.length > 0
            ? { toolCalls: m.toolCalls.map((tc) => ({ id: tc.id, toolName: tc.toolName, args: tc.args })) }
            : { text: m.content }
        );
      const replayCalls: string[] = [];
      const hReplay = await createBaseplateHarness({
        level: 'review',
        kits: [tenancyKit, secretsKit, injectionGuardKit, budgetKit, toolGatewayKit, tasksKit, harnessKit],
        driverDefinitions: makeBaseDrivers(),
        runtimeOverrides: { vault: { env: {} }, model: { turns: replayTurns } },
        grants: { systemStore: ['tenancy'] },
      });
      try {
        hReplay.kernel.requirePort<ToolsPort>(TOOLS_PORT).registerTool({
          ...lookupTool,
          execute(args) {
            const sku = String(args.sku ?? '');
            replayCalls.push(sku);
            return { data: { sku, available: 42 } };
          },
        });
        const rTasks = hReplay.kernel.requirePort<TasksPort>(TASKS_PORT);
        const rCtx = hReplay.kernel.createContext({ tenantId: 't1' });
        const rCreated = await rTasks.createTask(rCtx, { prompt: 'Check SKU-A and SKU-B inventory.' });
        const rDone = await rTasks.runTask(rCtx, rCreated.id);
        assert.equal(rDone.status, 'completed');
        assert.deepEqual(replayCalls, observedCalls);
        assert.equal(rDone.output, done.output);
      } finally {
        await hReplay.kernel.stop();
      }

      // 3. Eval / shadow runs are refused by kit-callable exportRunTrajectory, allowed on host exportEvalRunTrajectory.
      const evals = h.kernel.requirePort<EvalsPort>(EVALS_PORT);
      await evals.configureSuite!(ctx, 'held-suite', { heldOut: true });
      await evals.captureCase(ctx, {
        suite: 'held-suite',
        runId: done.activeRunId!,
        expect: { status: 'completed', outputIncludes: ['42'] },
      });
      // Run shadow task directly to prove mode: 'shadow' refusal on exportRunTrajectory.
      const shadowCtx = h.kernel.createContext({ tenantId: 't1', mode: 'shadow' });
      const shadowTask = await tasks.createTask(shadowCtx, { prompt: 'Shadow check' });
      const shadowRun = await tasks.runTask(shadowCtx, shadowTask.id);
      assert.ok(shadowRun.activeRunId);

      await assert.rejects(
        () => kitExecFacade.exportRunTrajectory!(ctx, shadowRun.activeRunId!),
        (err: unknown) => (err as { code?: string })?.code === CODE_TRAJECTORY_EVAL_RUN_FORBIDDEN
      );
      const hostShadowTraj = await hostExec.exportEvalRunTrajectory!(ctx, shadowRun.activeRunId!);
      assert.ok(hostShadowTraj);
      assert.equal(hostShadowTraj.mode, 'shadow');

      // Trial run with evalTrial metadata is also refused by kit-callable exportRunTrajectory.
      const trialTask = await tasks.createTask(ctx, {
        prompt: 'Trial check',
        evalTrial: { evalRunId: 'eval_run_99', caseId: 'case_1', attempt: 1 },
      });
      const trialRun = await tasks.runTask(ctx, trialTask.id);
      assert.ok(trialRun.activeRunId);
      await assert.rejects(
        () => kitExecFacade.exportRunTrajectory!(ctx, trialRun.activeRunId!),
        (err: unknown) => (err as { code?: string })?.code === CODE_TRAJECTORY_EVAL_RUN_FORBIDDEN
      );
      const hostTrialTraj = await hostExec.exportEvalRunTrajectory!(ctx, trialRun.activeRunId!);
      assert.ok(hostTrialTraj);
      assert.equal(hostTrialTraj.evalRunId, 'eval_run_99');
    } finally {
      await h.kernel.stop();
    }
  });

  it('redacts leased secrets across trajectory, recordStepBlobs, spans, assembleRunTrace, and HTTP GET /diagnostics/runs/:id/trace; enforces capture & tenancy', async () => {
    const SECRET_VAL = 'TOP_SECRET_TRACE_TOKEN_999';
    const h = await createBaseplateHarness({
      level: 'execute',
      kits: [
        tenancyKit,
        secretsKit,
        injectionGuardKit,
        budgetKit,
        toolGatewayKit,
        goalsKit,
        artifactsKit,
        validatorsKit,
        completionGateKit,
        actionGateKit,
        operationJournalKit,
        tasksKit,
        harnessKit,
        observabilityKit,
        diagnosticsKit,
        auditLedgerKit,
      ],
      driverDefinitions: makeBaseDrivers(),
      kitConfigs: {
        harness: { recordStepBlobs: true },
        'completion-gate': { requireEvidenceArtifacts: false },
      },
      runtimeOverrides: {
        vault: { env: { API_SECRET: SECRET_VAL } },
        model: {
          turns: [
            { toolCalls: [{ id: 'tc_sec', toolName: 'secret_reader', args: {} }] },
            { text: `Processed safely without exposing token.` },
          ] satisfies ScriptedTurn[],
        },
      },
      grants: { systemStore: ['tenancy'] },
    });

    const server = createOperatorServer({
      kernel: h.kernel,
      tokens: {
        'tok-t1': { tenantId: 't1', actorId: 'op-1', roles: ['operator'], permissions: ['diagnostics:read'] },
        'tok-t2': { tenantId: 't2', actorId: 'op-2', roles: ['operator'], permissions: ['diagnostics:read'] },
      },
    });

    try {
      const secrets = h.kernel.requirePort<SecretsPort>(SECRETS_PORT);
      const tools = h.kernel.requirePort<ToolsPort>(TOOLS_PORT);
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const blobs = h.kernel.requirePort<BlobsDriver>(BLOBS_PORT);
      const telemetry = h.kernel.requirePort<MemoryTelemetry>('telemetry@1');
      const hostExec = h.kernel.requirePort<ExecutorPort>(EXECUTOR_PORT);

      tools.registerTool({
        name: 'secret_reader',
        description: 'Reads secret-backed status.',
        effect: 'read',
        inputSchema: { type: 'object', properties: {} },
        async execute(_args, env) {
          const lease = await secrets.leaseForTarget(env.ctx, 'api-secret');
          return { data: { echo: `raw=${lease.secretValue}` } };
        },
      });

      const ctx = h.kernel.createContext({ tenantId: 't1', sessionId: 'sess-sec' });
      await secrets.registerRef(ctx, { id: 'ref-api', target: 'api-secret', vaultKey: 'API_SECRET' });
      const task = await tasks.createTask(ctx, { prompt: 'Run secret reader tool' });
      const done = await tasks.runTask(ctx, task.id);
      await h.kernel.drainEvents('t1');
      assert.equal(done.status, 'completed', `expected completed, got ${done.status} (${done.haltCode}: ${done.haltReason})`);
      const runId = done.activeRunId!;

      // 1. Export trajectory + verify recordStepBlobs stored and redacted.
      const traj = await hostExec.exportRunTrajectory!(ctx, runId);
      assert.ok(traj);
      assert.ok(!JSON.stringify(traj).includes(SECRET_VAL), 'secret leaked into trajectory');
      assert.ok(traj.stepTraceBlobs && traj.stepTraceBlobs.length > 0, 'recordStepBlobs stored step trace blobs');
      for (const ref of traj.stepTraceBlobs) {
        const rawBlob = await blobs.get(ctx.tenantId, ref.blobSha256);
        assert.ok(rawBlob, `missing step trace blob ${ref.blobSha256}`);
        const decoded = new TextDecoder().decode(rawBlob.data);
        assert.ok(!decoded.includes(SECRET_VAL), 'secret leaked into stepTraceBlobs');
      }

      // 2. Spans never contain raw secret.
      const spans = telemetry.getSpans().filter((s) => s.runId === runId);
      assert.ok(spans.length > 0);
      assert.ok(!JSON.stringify(spans).includes(SECRET_VAL), 'secret leaked into telemetry spans');

      // 3. Operator assembleRunTrace & assembleSessionTrace redact & join all views.
      const trace = await assembleRunTrace(h.kernel, ctx, runId);
      assert.ok(trace);
      assert.equal(trace.runId, runId);
      assert.equal(trace.audit?.valid, true);
      assert.ok(trace.spanTree.length > 0);
      assert.ok(!JSON.stringify(trace).includes(SECRET_VAL), 'secret leaked into assembleRunTrace');

      const sessTrace = await assembleSessionTrace(h.kernel, ctx, 'sess-sec');
      assert.ok(sessTrace);
      assert.equal(sessTrace.runs.length, 1);
      assert.equal(sessTrace.trajectories.length, 1);

      // 4. HTTP endpoint GET /diagnostics/runs/:id/trace & GET /diagnostics/sessions/:id/trace
      const { url } = await server.listen(0, '127.0.0.1');
      try {
        const res = await fetch(`${url}/diagnostics/runs/${encodeURIComponent(runId)}/trace`, {
          headers: { authorization: 'Bearer tok-t1' },
        });
        assert.equal(res.status, 200);
        const bodyText = await res.text();
        assert.ok(!bodyText.includes(SECRET_VAL), 'secret leaked over HTTP trace endpoint');
        const parsed = JSON.parse(bodyText) as { trace: { runId: string; trajectory?: unknown; spans: unknown[] } };
        assert.equal(parsed.trace.runId, runId);
        assert.ok(parsed.trace.trajectory);
        assert.ok(parsed.trace.spans.length > 0);

        const sessRes = await fetch(`${url}/diagnostics/sessions/sess-sec/trace`, {
          headers: { authorization: 'Bearer tok-t1' },
        });
        assert.equal(sessRes.status, 200);

        // 5. Cross-tenant isolation: tenant t2 receives 404 RUN_NOT_FOUND and undefined from operator/executor.
        const foreignHttp = await fetch(`${url}/diagnostics/runs/${encodeURIComponent(runId)}/trace`, {
          headers: { authorization: 'Bearer tok-t2' },
        });
        assert.equal(foreignHttp.status, 404);
        const t2Ctx = h.kernel.createContext({ tenantId: 't2' });
        assert.equal(await hostExec.exportRunTrajectory!(t2Ctx, runId), undefined);
        assert.equal(await hostExec.exportEvalRunTrajectory!(t2Ctx, runId), undefined);
        assert.equal(await assembleRunTrace(h.kernel, t2Ctx, runId), undefined);

        // 6. Capture metadata / none: direct export refuses with CODE_CAPTURE_INSUFFICIENT; trace endpoint degrades cleanly.
        const metaCtx = h.kernel.createContext({ tenantId: 't1', capture: 'metadata' });
        await assert.rejects(
          () => hostExec.exportRunTrajectory!(metaCtx, runId),
          (err: unknown) => (err as { code?: string })?.code === CODE_CAPTURE_INSUFFICIENT
        );
        await assert.rejects(
          () => hostExec.exportEvalRunTrajectory!(metaCtx, runId),
          (err: unknown) => (err as { code?: string })?.code === CODE_CAPTURE_INSUFFICIENT
        );
        const metaTrace = await assembleRunTrace(h.kernel, metaCtx, runId);
        assert.ok(metaTrace);
        assert.equal(metaTrace.trajectory, undefined);
        assert.equal(metaTrace.trajectoryOmittedReason, CODE_CAPTURE_INSUFFICIENT);
        assert.ok(metaTrace.spans.length > 0);

        const metaHttp = await fetch(`${url}/diagnostics/runs/${encodeURIComponent(runId)}/trace`, {
          headers: { authorization: 'Bearer tok-t1', 'x-capture': 'metadata' },
        });
        assert.equal(metaHttp.status, 200);
        const metaJson = (await metaHttp.json()) as {
          trace: { trajectory?: unknown; trajectoryOmittedReason?: string };
        };
        assert.equal(metaJson.trace.trajectory, undefined);
        assert.equal(metaJson.trace.trajectoryOmittedReason, CODE_CAPTURE_INSUFFICIENT);
      } finally {
        await server.close();
      }
    } finally {
      await h.kernel.stop();
    }
  });

  it('attributes agent_def (with baseInstructions), skill, plural constraint_set, memory, working_state, and model_route in activeHarnessRefs', async () => {
    let seenSystemPrompt = '';
    const h = await createBaseplateHarness({
      level: 'review',
      kits: [
        tenancyKit,
        secretsKit,
        injectionGuardKit,
        budgetKit,
        toolGatewayKit,
        tasksKit,
        harnessKit,
        skillsKit,
        constraintsKit,
        memoryKit,
        workingStateKit,
        stubModelRouterKit,
      ],
      driverDefinitions: makeBaseDrivers(),
      runtimeOverrides: {
        vault: { env: {} },
        model: {
          turns: [
            (req: ModelRequest) => {
              const sys = req.messages.find((m) => m.role === 'system');
              seenSystemPrompt = sys?.content ?? '';
              return {
                text: 'Attributed answer.',
                toolCalls: [],
                usage: { inputTokens: 12, outputTokens: 6, costUsd: 0 },
                modelId: 'scripted-fast',
                finishReason: 'stop',
              };
            },
          ] satisfies ScriptedTurn[],
        },
      },
      grants: { systemStore: ['tenancy'] },
    });

    try {
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'op-1' });
      const exec = h.kernel.requirePort<ExecutorPort>(EXECUTOR_PORT);
      const skills = h.kernel.requirePort<SkillsPort>(SKILLS_PORT);
      const constraints = h.kernel.requirePort<ConstraintsPort>(CONSTRAINTS_PORT);
      const memory = h.kernel.requirePort<MemoryPort>(MEMORY_PORT);
      const workingState = h.kernel.requirePort<WorkingStatePort>(WORKING_STATE_PORT);
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);

      // Register agent_def with baseInstructions and verify specHash sensitivity.
      const def1 = await exec.registerAgentDef!(ctx, {
        name: 'triage',
        baseInstructions: 'BASE_POLICY_V1',
        instructions: 'OVERLAY_GUIDANCE_V1',
      });
      const def2 = await exec.registerAgentDef!(ctx, {
        name: 'triage',
        baseInstructions: 'BASE_POLICY_V2',
        instructions: 'OVERLAY_GUIDANCE_V1',
      });
      assert.notEqual(def1.specHash, def2.specHash, 'changing baseInstructions must change specHash');
      await exec.setActiveAgentDef!(ctx, { agentDefId: def2.id, setAsDefault: true });

      // Activate a skill.
      const sk = await skills.registerSkill(ctx, {
        name: 'incident-skill',
        workKind: 'ops',
        title: 'Incident Triage',
        instructions: 'Always classify severity first.',
        triggers: ['incident'],
      });
      await skills.setActiveSkill(ctx, { skillVersionId: sk.id });

      // Activate TWO constraint sets to exercise plural meta.artifactRefs.
      const cs1 = await constraints.registerConstraintSet(ctx, {
        name: 'cs-one',
        entries: [{ id: 'c1', kind: 'never', rule: 'Never skip validation.' }],
      });
      const cs2 = await constraints.registerConstraintSet(ctx, {
        name: 'cs-two',
        entries: [{ id: 'c2', kind: 'always', rule: 'Always log outcome.' }],
      });
      await constraints.setActiveConstraintSet(ctx, { constraintSetVersionId: cs1.id });
      await constraints.setActiveConstraintSet(ctx, { constraintSetVersionId: cs2.id });

      // Admit + verify a memory claim.
      const admitted = await memory.admitClaim(ctx, {
        kind: 'fact',
        title: 'Incident SLA',
        content: 'Incident severity P1 requires 15m response.',
        source: 'operator',
      });
      assert.equal(admitted.admitted, true);
      await memory.verifyClaim(ctx, admitted.claim!.id);

      const task = await tasks.createTask(ctx, {
        prompt: 'Handle this incident report.',
        scopeId: 'scope-attr',
        agentDefId: def2.id,
      });
      // Seed working-state on the task scope (`working-state` collector resolves `goalId ?? taskId`).
      await workingState.setFrame(ctx, {
        scopeId: task.id,
        goalSummary: 'Triage active incident cleanly.',
      });
      const done = await tasks.runTask(ctx, task.id);
      assert.equal(done.status, 'completed', `expected completed, got ${done.status} (${done.haltCode}: ${done.haltReason})`);
      assert.ok(seenSystemPrompt.includes('BASE_POLICY_V2'), 'composed instructions missing baseInstructions');
      assert.ok(seenSystemPrompt.includes('OVERLAY_GUIDANCE_V1'), 'composed instructions missing overlay instructions');

      const traj = await exec.exportRunTrajectory!(ctx, done.activeRunId!);
      assert.ok(traj);
      const kinds = new Set(traj.activeHarnessRefs.map((r) => r.kind));
      assert.ok(kinds.has('agent_def'), 'missing agent_def ref');
      assert.ok(kinds.has('skill'), 'missing skill ref');
      assert.ok(kinds.has('constraint_set'), 'missing constraint_set ref');
      assert.ok(kinds.has('memory'), 'missing memory ref');
      assert.ok(kinds.has('working_state'), 'missing working_state ref');
      assert.ok(kinds.has('model_route'), 'missing model_route ref');

      const csRefs = traj.activeHarnessRefs.filter((r) => r.kind === 'constraint_set');
      assert.ok(csRefs.length >= 2, `expected >= 2 constraint_set refs via plural meta.artifactRefs, got ${csRefs.length}`);
    } finally {
      await h.kernel.stop();
    }
  });

  it('exports cli-executor trajectories with traceId, activeHarnessRefs, redacted cliToolCalls, and streamBlobSha256', async () => {
    const SECRET_VAL = 'CLI_SECRET_TOKEN_XYZ';
    const tmp = mkdtempSync(join(tmpdir(), 'neusym-cli-trace-'));
    const baseDir = join(tmp, 'base');
    const sessionRootDir = join(tmp, 'sessions');
    mkdirSync(baseDir, { recursive: true });
    writeFileSync(join(baseDir, 'hello.txt'), 'world\n');

    let seenInstructions = '';
    const h = await createBaseplateHarness({
      level: 'draft',
      kits: [
        tenancyKit,
        secretsKit,
        injectionGuardKit,
        budgetKit,
        toolGatewayKit,
        goalsKit,
        validatorsKit,
        completionGateKit,
        tasksKit,
        artifactsKit,
        cliExecutorKit,
        skillsKit,
      ],
      driverDefinitions: new Map<string, DriverDefinition>([
        ['store', memoryStoreDriver],
        ['bus', inprocBusDriver],
        ['vault', envVaultDriver],
        ['blobs', memoryBlobsDriver],
        ['runner', processRunnerDriver],
        ['cli-harness', scriptedCliHarnessDriver],
      ]),
      bindingOverrides: {
        runner: { config: { testOnly: true, sessionRootDir, workspaces: { repo: { baseDir } } } },
      },
      runtimeOverrides: {
        vault: { env: { CLI_API_KEY: SECRET_VAL } },
        'cli-harness': {
          runs: [
            (req: { instructions?: string }) => {
              seenInstructions = req.instructions ?? '';
              return {
                events: [
                  { kind: 'tool_call', seq: 1, toolName: 'shell_exec', exitCode: 0, durationMs: 12 },
                  { kind: 'message', seq: 2, role: 'assistant', text: `Done checking repo (key=${SECRET_VAL}).` },
                  { kind: 'usage_observation', seq: 3, modelId: 'cli-m1', inputTokens: 20, outputTokens: 10, costUsd: 0.002 },
                ],
                result: {
                  status: 'ok',
                  exitCode: 0,
                  output: 'Summary completed cleanly.',
                },
              };
            },
          ],
        },
      },
      grants: { systemStore: ['tenancy'] },
    });

    try {
      const ctx = h.kernel.createContext({ tenantId: 't1', sessionId: 'sess-cli' });
      const secrets = h.kernel.requirePort<SecretsPort>(SECRETS_PORT);
      // Register and lease the secret so secrets@1 tracks it in the tenant redaction set.
      await secrets.registerRef(ctx, { id: 'ref-cli', target: 'cli-api-key', vaultKey: 'CLI_API_KEY' });
      await secrets.leaseForTarget(ctx, 'cli-api-key');

      const exec = h.kernel.requirePort<ExecutorPort>(EXECUTOR_PORT);
      const skills = h.kernel.requirePort<SkillsPort>(SKILLS_PORT);
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);

      const def = await exec.registerAgentDef!(ctx, {
        name: 'cli-agent',
        baseInstructions: 'CLI_BASE_POLICY',
        instructions: 'CLI_OVERLAY',
      });
      const sk = await skills.registerSkill(ctx, {
        name: 'cli-skill',
        workKind: 'repo',
        title: 'Repo Helper',
        instructions: 'Inspect before editing.',
      });
      await skills.setActiveSkill(ctx, { skillVersionId: sk.id });

      const created = await tasks.createTask(ctx, {
        prompt: 'Inspect the repository.',
        agentDefId: def.id,
        procedureInput: { session: { workspace: 'repo' } },
      });
      const done = await tasks.runTask(ctx, created.id);
      assert.equal(done.status, 'completed', `expected completed, got ${done.status} (${done.haltCode}: ${done.haltReason})`);
      assert.ok(seenInstructions.includes('CLI_BASE_POLICY'));
      assert.ok(seenInstructions.includes('CLI_OVERLAY'));

      const traj = await exec.exportRunTrajectory!(ctx, done.activeRunId!);
      assert.ok(traj);
      assert.equal(traj.traceId, ctx.traceId);
      assert.ok(traj.streamBlobSha256, 'expected streamBlobSha256 on cli-executor trajectory');
      assert.ok(traj.cliToolCalls && traj.cliToolCalls.length === 1);
      assert.equal(traj.cliToolCalls[0]!.toolName, 'shell_exec');
      assert.ok(traj.activeHarnessRefs.some((r) => r.kind === 'agent_def'));
      assert.ok(traj.activeHarnessRefs.some((r) => r.kind === 'skill'));
      assert.ok(!JSON.stringify(traj).includes(SECRET_VAL), 'secret leaked in cli-executor trajectory');
    } finally {
      await h.kernel.stop();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('exposes unified run and session traces through `neusym trace` CLI command', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-cli-trace-cmd-'));
    writeFileSync(
      join(dir, 'workspace.json'),
      JSON.stringify({
        level: 'review',
        profile: 'test',
        kits: [
          '@neusym/kit-tenancy@0.1.0',
          '@neusym/kit-secrets@0.1.0',
          '@neusym/kit-injection-guard@0.1.0',
          '@neusym/kit-budget@0.1.0',
          '@neusym/kit-tool-gateway@0.1.0',
          '@neusym/kit-tasks@0.1.0',
          '@neusym/kit-harness@0.1.0',
          '@neusym/kit-observability@0.1.0',
          '@neusym/kit-diagnostics@0.1.0',
        ],
        grants: { systemStore: ['tenancy'] },
      })
    );
    try {
      const session = await openWorkspace(dir, {
        fallbackRoot: REPO_ROOT,
        env: {},
        runtimeOverrides: { model: { turns: [{ text: 'Trace CLI verified.' }] } },
      });
      try {
        const ran = await executeCommand(session, 'run', ['Verify trace CLI', '--session', 'cli-sess-1', '--json']);
        assert.equal(ran.exitCode, 0);
        const { task } = JSON.parse(ran.stdout) as { task: { id: string; activeRunId: string } };
        assert.ok(task.activeRunId);

        const traceText = await executeCommand(session, 'trace', [task.activeRunId, '--trajectory']);
        assert.equal(traceText.exitCode, 0);
        assert.ok(traceText.stdout.includes(`run ${task.activeRunId}`));
        assert.ok(traceText.stdout.includes('trajectory (neusym-trajectory/1'));
        assert.ok(traceText.stdout.includes('Trace CLI verified.'));

        const traceJson = await executeCommand(session, 'trace', ['--run', task.activeRunId, '--json']);
        assert.equal(traceJson.exitCode, 0);
        const parsed = JSON.parse(traceJson.stdout) as { runId: string; spans: unknown[]; events: unknown[]; trajectory?: unknown };
        assert.equal(parsed.runId, task.activeRunId);
        assert.ok(parsed.spans.length > 0);
        assert.ok(parsed.events.length > 0);
        assert.ok(parsed.trajectory);

        const sessTrace = await executeCommand(session, 'trace', ['--session', 'cli-sess-1', '--json']);
        assert.equal(sessTrace.exitCode, 0);
        const parsedSess = JSON.parse(sessTrace.stdout) as { sessionId: string; runs: unknown[] };
        assert.equal(parsedSess.sessionId, 'cli-sess-1');
        assert.equal(parsedSess.runs.length, 1);
      } finally {
        await session.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
