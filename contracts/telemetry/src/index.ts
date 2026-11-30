import assert from 'node:assert/strict';
import type { PortContract, RuntimeContext, SpanRecord, TenantBinding } from '@neusym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const TELEMETRY_PORT = 'telemetry@1' as const;

export const TELEMETRY_CONTRACT: PortContract = {
  port: TELEMETRY_PORT,
  kind: 'engine',
  capabilities: contractJson.capabilities,
  members: contractJson.members,
  readMembers: contractJson.readMembers,
  /**
   * review #2: kits call `telemetry@1` context-first. Every member binds the `tenantId` of its one
   * argument (the span, event or cost record, or the span query) to the context's tenant, so a kit
   * records and reads only its own tenant's telemetry. No kit reads across tenants: an operator view
   * of every tenant (the CLI's) reads through the host's raw engine.
   */
  tenantBinding: contractJson.tenantBinding as Readonly<Record<string, TenantBinding>>,
  description: contractJson.description,
};

/**
 * One finished span: the kernel's own `SpanRecord`, as it sends it to the bound `telemetry@1` engine
 * for every extension-point run, every stage in it, and every span a kit opens with `withSpan`. Parent
 * links rebuild the run's tree (task run → step → model call / tool call → guards → stages).
 */
export type TelemetrySpan = SpanRecord;

export interface TelemetryEvent {
  traceId: string;
  tenantId: string;
  /** The run, task, span and session the event was committed from, when it came from one. */
  runId?: string;
  taskId?: string;
  spanId?: string;
  sessionId?: string;
  name: string;
  timestamp: string;
  attributes?: Record<string, unknown>;
}

export interface CostRecord {
  traceId: string;
  tenantId: string;
  taskId?: string;
  runId?: string;
  sessionId?: string;
  modelId: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  timestamp: string;
}

/** A read of recorded spans: one tenant's, narrowed by every filter given, in start order. */
export interface SpanQuery {
  tenantId: string;
  traceId?: string;
  runId?: string;
  taskId?: string;
  sessionId?: string;
  /** At most this many spans (the earliest). */
  limit?: number;
}

export interface TelemetryEngine {
  recordSpan(span: TelemetrySpan): Promise<void> | void;
  recordEvent(event: TelemetryEvent): Promise<void> | void;
  recordCost(cost: CostRecord): Promise<void> | void;
  /**
   * Reads recorded spans back, so a run or session can be shown after the process that ran it has
   * exited. Engines advertising the `read` capability implement it; an export-only engine (such as
   * OTLP, read in an external trace viewer) leaves it out.
   */
  readSpans?(query: SpanQuery): Promise<readonly TelemetrySpan[]> | readonly TelemetrySpan[];
  flush?(): Promise<void>;
  close?(): Promise<void>;
}

/**
 * `telemetry@1` as kits get it (review #2): context-first, and bound to the context's tenant. A
 * span, event or cost record naming another tenant, or a span query for another tenant, is refused
 * with `CONTEXT_TENANT_MISMATCH`; a record or query naming none gets the context's. Written out
 * rather than `KitEnginePort<TelemetryEngine>`, which would leave the optional `readSpans` without
 * its context and keep the host's `flush` and `close`.
 */
export interface TelemetryKitPort {
  recordSpan(ctx: RuntimeContext, span: TelemetrySpan): Promise<void> | void;
  recordEvent(ctx: RuntimeContext, event: TelemetryEvent): Promise<void> | void;
  recordCost(ctx: RuntimeContext, cost: CostRecord): Promise<void> | void;
  /** Only on engines with the `read` capability. */
  readSpans?(ctx: RuntimeContext, query: SpanQuery): Promise<readonly TelemetrySpan[]> | readonly TelemetrySpan[];
}

/** Whether a span matches every filter of `query`. */
export function spanMatches(span: TelemetrySpan, query: SpanQuery): boolean {
  return (
    span.tenantId === query.tenantId &&
    (query.traceId === undefined || span.traceId === query.traceId) &&
    (query.runId === undefined || span.runId === query.runId) &&
    (query.taskId === undefined || span.taskId === query.taskId) &&
    (query.sessionId === undefined || span.sessionId === query.sessionId)
  );
}

/** The spans matching `query`, in start order (ties keep the order given), cut to `limit`. */
export function selectSpans(spans: readonly TelemetrySpan[], query: SpanQuery): TelemetrySpan[] {
  const out = spans
    .filter((s) => spanMatches(s, query))
    .map((s, i) => ({ s, i }))
    .sort((a, b) => (a.s.startedAt < b.s.startedAt ? -1 : a.s.startedAt > b.s.startedAt ? 1 : a.i - b.i))
    .map(({ s }) => s);
  return query.limit === undefined ? out : out.slice(0, Math.max(0, query.limit));
}

export interface TelemetryContractFixture {
  telemetry: TelemetryEngine;
  cleanup?: () => Promise<void> | void;
}

export type TelemetryContractFixtureBuilder = () => Promise<TelemetryContractFixture> | TelemetryContractFixture;

export interface TelemetryContractCase {
  name: string;
  run(): Promise<void>;
}

export function buildTelemetryContractCases(
  createFixture: TelemetryContractFixtureBuilder
): readonly TelemetryContractCase[] {
  const withFixture = async (body: (f: TelemetryContractFixture) => Promise<void>): Promise<void> => {
    const fixture = await createFixture();
    try {
      await body(fixture);
    } finally {
      await fixture.telemetry.close?.();
      await fixture.cleanup?.();
    }
  };

  return [
    {
      name: 'records spans, diagnostic events, and cost records and flushes cleanly',
      run: () =>
        withFixture(async ({ telemetry }) => {
          await telemetry.recordSpan({
            spanId: 'sp-1',
            traceId: 'tr-1',
            tenantId: 't1',
            runId: 'run-1',
            taskId: 'task-1',
            kitId: 'harness',
            name: 'agent.step',
            startedAt: '2026-01-01T00:00:00.000Z',
            endedAt: '2026-01-01T00:00:00.100Z',
            durationMs: 100,
            status: 'ok',
            attributes: { step: 1 },
          });
          await telemetry.recordSpan({
            spanId: 'sp-2',
            parentSpanId: 'sp-1',
            traceId: 'tr-1',
            tenantId: 't1',
            name: 'guard action.authorize',
            startedAt: '2026-01-01T00:00:00.010Z',
            endedAt: '2026-01-01T00:00:00.020Z',
            durationMs: 10,
            status: 'error',
            attributes: { decision: 'deny', decidedBy: 'tenancy:tenant-scope' },
          });
          await telemetry.recordEvent({
            traceId: 'tr-1',
            tenantId: 't1',
            runId: 'run-1',
            spanId: 'sp-1',
            name: 'action.authorized',
            timestamp: '2026-01-01T00:00:00.050Z',
            attributes: { decision: 'allow' },
          });
          await telemetry.recordCost({
            traceId: 'tr-1',
            tenantId: 't1',
            taskId: 'task-1',
            modelId: 'scripted-v1',
            inputTokens: 120,
            outputTokens: 45,
            costUsd: 0.0012,
            timestamp: '2026-01-01T00:00:00.090Z',
          });
          await telemetry.flush?.();
          // contract review #28: an engine that reads spans back returns what it recorded, in its tenant.
          if (telemetry.readSpans) {
            const spans = await telemetry.readSpans({ tenantId: 't1', traceId: 'tr-1' });
            assert.deepEqual(spans.map((sp) => sp.spanId).sort(), ['sp-1', 'sp-2']);
            assert.ok(spans.every((sp) => sp.tenantId === 't1'));
            assert.equal((await telemetry.readSpans({ tenantId: 't2', traceId: 'tr-1' })).length, 0);
          }
        }),
    },
    {
      name: 'reads spans back by trace, run and session, one tenant at a time, in start order (engines that read)',
      run: () =>
        withFixture(async ({ telemetry }) => {
          if (!telemetry.readSpans) return;
          const span = (spanId: string, over: Partial<TelemetrySpan>): TelemetrySpan => ({
            spanId,
            traceId: 'tr-1',
            tenantId: 't1',
            name: 'work',
            startedAt: '2026-01-01T00:00:00.000Z',
            endedAt: '2026-01-01T00:00:00.100Z',
            durationMs: 100,
            status: 'ok',
            ...over,
          });
          // Recorded as spans end: children before their parent
          await telemetry.recordSpan(span('child', { parentSpanId: 'root', runId: 'run-1', sessionId: 'ses-1', startedAt: '2026-01-01T00:00:00.010Z' }));
          await telemetry.recordSpan(span('root', { runId: 'run-1', sessionId: 'ses-1' }));
          await telemetry.recordSpan(span('admit', { traceId: 'tr-2', sessionId: 'ses-1', startedAt: '2026-01-01T00:00:01.000Z' }));
          await telemetry.recordSpan(span('other', { tenantId: 't2', sessionId: 'ses-1' }));
          await telemetry.flush?.();

          const ids = async (query: SpanQuery) => (await telemetry.readSpans!(query)).map((s) => s.spanId);
          assert.deepStrictEqual(await ids({ tenantId: 't1', traceId: 'tr-1' }), ['root', 'child']);
          assert.deepStrictEqual(await ids({ tenantId: 't1', runId: 'run-1' }), ['root', 'child']);
          assert.deepStrictEqual(await ids({ tenantId: 't1', sessionId: 'ses-1' }), ['root', 'child', 'admit']);
          assert.deepStrictEqual(await ids({ tenantId: 't1', sessionId: 'ses-1', limit: 1 }), ['root']);
          assert.deepStrictEqual(await ids({ tenantId: 't2' }), ['other']);
          const [child] = await telemetry.readSpans({ tenantId: 't1', runId: 'run-1', traceId: 'tr-1', sessionId: 'ses-1' });
          assert.equal(child?.sessionId, 'ses-1');
        }),
    },
  ];
}
