import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AUDIT_PORT, type AuditPort } from '@neusym/contract-audit';
import { DIAGNOSTICS_PORT, type DiagnosticsPort, type RunSummary, type SessionSummary } from '@neusym/contract-diagnostics';
import {
  CODE_CAPTURE_INSUFFICIENT,
  CODE_REDACTOR_UNAVAILABLE,
  EXECUTOR_PORT,
  TRAJECTORY_FORMAT,
  type ExecutorPort,
  type RunTrajectoryRecord,
} from '@neusym/contract-executor';
import { TASKS_PORT, type TasksPort } from '@neusym/contract-tasks';
import { TELEMETRY_PORT, type TelemetryDriver, type TelemetrySpan } from '@neusym/contract-telemetry';
import type { RuntimeContext, StoredEvent } from '@neusym/sdk';
import { assembleRunTrace, assembleSessionTrace, buildSpanTree, type TraceKernel } from '../src/index.js';

function makeCtx(over: Partial<RuntimeContext> = {}): RuntimeContext {
  return {
    tenantId: 't1',
    traceId: 'tr_1',
    mode: 'live',
    level: 'review',
    capture: 'content',
    nowMs: () => 1_767_225_600_000,
    nowIso: () => '2026-01-01T00:00:00.000Z',
    nextId: (p = 'id') => `${p}_1`,
    ...over,
  };
}

function makeSpan(over: Partial<TelemetrySpan> & { spanId: string; name: string }): TelemetrySpan {
  return {
    tenantId: 't1',
    traceId: 'tr_1',
    runId: 'run_1',
    taskId: 'task_1',
    sessionId: 'sess_1',
    startedAt: '2026-01-01T00:00:00.000Z',
    endedAt: '2026-01-01T00:00:00.010Z',
    durationMs: 10,
    status: 'ok',
    ...over,
  };
}

describe('@neusym/operator trace assembly', () => {
  it('buildSpanTree constructs a deterministic parent-child hierarchy and breaks orphan/cycle links', () => {
    const spans: TelemetrySpan[] = [
      makeSpan({ spanId: 'child_b', parentSpanId: 'root', name: 'tool.call', startedAt: '2026-01-01T00:00:02.000Z' }),
      makeSpan({ spanId: 'root', name: 'task.run', startedAt: '2026-01-01T00:00:00.000Z' }),
      makeSpan({ spanId: 'child_a', parentSpanId: 'root', name: 'model.call', startedAt: '2026-01-01T00:00:01.000Z' }),
      makeSpan({ spanId: 'orphan', parentSpanId: 'missing', name: 'orphan.span', startedAt: '2026-01-01T00:00:03.000Z' }),
    ];
    const tree = buildSpanTree(spans);
    assert.equal(tree.length, 2);
    assert.equal(tree[0]!.span.spanId, 'root');
    assert.deepEqual(
      tree[0]!.children.map((c) => c.span.spanId),
      ['child_a', 'child_b']
    );
    assert.equal(tree[1]!.span.spanId, 'orphan');
  });

  it('assembleRunTrace joins diagnostics, spans, events, host trajectory, and audit, and respects capture levels', async () => {
    const summary: RunSummary = {
      runId: 'run_1',
      taskId: 'task_1',
      traceId: 'tr_1',
      sessionId: 'sess_1',
      mode: 'live',
      status: 'completed',
      category: 'ok',
      modelIds: ['scripted'],
      steps: 1,
      modelCalls: 1,
      modelErrors: 0,
      inputTokens: 10,
      outputTokens: 5,
      costUsd: 0.001,
      modelMs: 20,
      toolCalls: 0,
      toolFailures: 0,
      tools: {},
      refusals: 0,
      refusedBy: {},
      feedback: { up: 0, down: 0 },
      firstEventAt: '2026-01-01T00:00:00.000Z',
      lastEventAt: '2026-01-01T00:00:01.000Z',
    };
    const trajectory: RunTrajectoryRecord = {
      format: TRAJECTORY_FORMAT,
      tenantId: 't1',
      runId: 'run_1',
      taskId: 'task_1',
      traceId: 'tr_1',
      sessionId: 'sess_1',
      mode: 'live',
      capture: 'content',
      tainted: false,
      status: 'completed',
      activeHarnessRefs: [{ kind: 'agent_def', id: 'agt_1', version: 1, step: 0, untrusted: false }],
      messages: [{ role: 'user', content: 'hello' }, { role: 'assistant', content: 'world' }],
      observations: [],
      usage: { inputTokens: 10, outputTokens: 5, costUsd: 0.001, modelCalls: 1, modelIds: ['scripted'] },
    };
    const spans = [
      makeSpan({ spanId: 'sp_root', name: 'task.run', startedAt: '2026-01-01T00:00:00.000Z' }),
      makeSpan({ spanId: 'sp_step', parentSpanId: 'sp_root', name: 'agent.step', startedAt: '2026-01-01T00:00:00.500Z' }),
    ];
    const events: StoredEvent[] = [
      {
        seq: 1,
        id: 'ev_1',
        tenantId: 't1',
        type: 'task.changed',
        source: 'tasks',
        occurredAt: '2026-01-01T00:00:00.000Z',
        traceId: 'tr_1',
        taskId: 'task_1',
        runId: 'run_1',
        sessionId: 'sess_1',
        payload: { status: 'completed' },
      },
    ];

    let usedHostExport = false;
    const diagnosticsPort: Partial<DiagnosticsPort> = {
      async getRun(ctx, runId) {
        return ctx.tenantId === 't1' && runId === 'run_1' ? summary : undefined;
      },
      async listFeedback() {
        return [];
      },
      async listRunDefects() {
        return [];
      },
      async getSession(ctx, sessionId): Promise<SessionSummary | undefined> {
        if (ctx.tenantId !== 't1' || sessionId !== 'sess_1') return undefined;
        return {
          sessionId: 'sess_1',
          traces: 1,
          traceIds: ['tr_1'],
          actorIds: ['cli'],
          admissions: { accepted: 1, rejected: 0, rejectedCodes: {} },
          tasks: 1,
          taskIds: ['task_1'],
          runs: 1,
          runIds: ['run_1'],
          outcomes: { completed: 1 },
          modelCalls: 1,
          modelErrors: 0,
          inputTokens: 10,
          outputTokens: 5,
          costUsd: 0.001,
          toolCalls: 0,
          toolFailures: 0,
          toolCallsOutsideRuns: 0,
          refusals: 0,
          refusalsOutsideRuns: 0,
          feedback: { up: 0, down: 0 },
          firstEventAt: '2026-01-01T00:00:00.000Z',
          lastEventAt: '2026-01-01T00:00:01.000Z',
        };
      },
    };
    const executorPort: Partial<ExecutorPort> = {
      async exportEvalRunTrajectory(ctx, runId) {
        usedHostExport = true;
        return ctx.tenantId === 't1' && runId === 'run_1' ? trajectory : undefined;
      },
    };
    const tasksPort: Partial<TasksPort> = {
      async getRun() {
        return undefined;
      },
    };
    const telemetryDriver: Partial<TelemetryDriver> = {
      async readSpans(query) {
        return query.tenantId === 't1' && (query.runId === 'run_1' || query.sessionId === 'sess_1') ? spans : [];
      },
    };
    const auditPort: Partial<AuditPort> = {
      async verifyChain() {
        return { valid: true, count: 4 };
      },
      async listEntries() {
        return [
          {
            id: 'aud_1',
            seq: 1,
            tenantId: 't1',
            eventId: 'ev_1',
            eventSeq: 1,
            source: 'tasks',
            traceId: 'tr_1',
            hash: 'h1',
            prevHash: 'genesis',
            eventType: 'task.changed',
            occurredAt: '2026-01-01T00:00:00.000Z',
            recordedAt: '2026-01-01T00:00:00.000Z',
            payloadSummary: {},
            payloadHash: 'ph1',
          },
        ];
      },
    };

    const kernel: TraceKernel = {
      getPort<T>(name: string): T | undefined {
        if (name === DIAGNOSTICS_PORT) return diagnosticsPort as T;
        if (name === EXECUTOR_PORT) return executorPort as T;
        if (name === TASKS_PORT) return tasksPort as T;
        if (name === TELEMETRY_PORT) return telemetryDriver as T;
        if (name === AUDIT_PORT) return auditPort as T;
        return undefined;
      },
      async readEvents(tenantId, query) {
        if (tenantId !== 't1') return [];
        if (query?.runId && query.runId !== 'run_1') return [];
        if (query?.sessionId && query.sessionId !== 'sess_1') return [];
        return events;
      },
    };

    const fullTrace = await assembleRunTrace(kernel, makeCtx(), 'run_1');
    assert.ok(fullTrace);
    assert.equal(usedHostExport, true);
    assert.equal(fullTrace.taskId, 'task_1');
    assert.equal(fullTrace.traceId, 'tr_1');
    assert.equal(fullTrace.spanTree.length, 1);
    assert.equal(fullTrace.spanTree[0]!.children.length, 1);
    assert.equal(fullTrace.trajectory?.messages.length, 2);
    assert.equal(fullTrace.audit?.valid, true);
    assert.equal(fullTrace.audit?.entriesCount, 1);

    // Below `content` capture: trajectory is omitted gracefully without failing the trace.
    const metaTrace = await assembleRunTrace(kernel, makeCtx({ capture: 'metadata' }), 'run_1');
    assert.ok(metaTrace);
    assert.equal(metaTrace.trajectory, undefined);
    assert.equal(metaTrace.trajectoryOmittedReason, CODE_CAPTURE_INSUFFICIENT);
    assert.equal(metaTrace.spans.length, 2);

    // Cross-tenant isolation: tenant t2 gets undefined.
    const foreignTrace = await assembleRunTrace(kernel, makeCtx({ tenantId: 't2' }), 'run_1');
    assert.equal(foreignTrace, undefined);

    // Session trace joins runs, trajectories, spans, and events.
    const sessTrace = await assembleSessionTrace(kernel, makeCtx(), 'sess_1');
    assert.ok(sessTrace);
    assert.equal(sessTrace.runs.length, 1);
    assert.equal(sessTrace.trajectories.length, 1);
    assert.equal(sessTrace.spans.length, 2);

    const metaSess = await assembleSessionTrace(kernel, makeCtx({ capture: 'none' }), 'sess_1');
    assert.ok(metaSess);
    assert.equal(metaSess.trajectories.length, 0);
    assert.equal(metaSess.trajectoryOmittedReason, CODE_CAPTURE_INSUFFICIENT);

    // Missing redactor@1 omits trajectory cleanly with REDACTOR_UNAVAILABLE instead of throwing.
    const unredactedKernel: TraceKernel = {
      getPort<T>(port: string): T | undefined {
        if (port === EXECUTOR_PORT) {
          return {
            async exportEvalRunTrajectory() {
              throw Object.assign(new Error('no redactor'), { code: CODE_REDACTOR_UNAVAILABLE });
            },
          } as unknown as T;
        }
        return kernel.getPort<T>(port);
      },
      readEvents: kernel.readEvents,
    };
    const noRedactorTrace = await assembleRunTrace(unredactedKernel, makeCtx(), 'run_1');
    assert.ok(noRedactorTrace);
    assert.equal(noRedactorTrace.trajectory, undefined);
    assert.equal(noRedactorTrace.trajectoryOmittedReason, CODE_REDACTOR_UNAVAILABLE);
  });
});
