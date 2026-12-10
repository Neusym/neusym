import { AUDIT_PORT, type AuditChainVerification, type AuditPort } from '@neusym/contract-audit';
import {
  DIAGNOSTICS_PORT,
  type DiagnosticsPort,
  type FeedbackRecord,
  type RunDefectRecord,
  type RunSummary,
  type SessionSummary,
} from '@neusym/contract-diagnostics';
import {
  CODE_CAPTURE_INSUFFICIENT,
  CODE_REDACTOR_UNAVAILABLE,
  EXECUTOR_PORT,
  type ExecutorPort,
  type RunManifestRecord,
  type RunTrajectoryRecord,
} from '@neusym/contract-executor';
import { TASKS_PORT, type TasksPort } from '@neusym/contract-tasks';
import {
  TELEMETRY_PORT,
  type SpanQuery,
  type TelemetryDriver,
  type TelemetrySpan,
} from '@neusym/contract-telemetry';
import type { Kernel } from '@neusym/kernel';
import { captureAllows, captureOf, type RuntimeContext, type StoredEvent } from '@neusym/sdk';

export interface SpanTreeNode {
  readonly span: TelemetrySpan;
  readonly children: readonly SpanTreeNode[];
}

export interface TraceAuditStatus extends AuditChainVerification {
  readonly entriesCount: number;
}

export interface RunTraceSnapshot {
  readonly tenantId: string;
  readonly runId: string;
  readonly taskId?: string;
  readonly traceId?: string;
  readonly sessionId?: string;
  readonly summary?: RunSummary;
  readonly feedback: readonly FeedbackRecord[];
  readonly defects: readonly RunDefectRecord[];
  readonly manifest?: RunManifestRecord;
  readonly trajectory?: RunTrajectoryRecord;
  readonly trajectoryOmittedReason?: string;
  readonly spans: readonly TelemetrySpan[];
  readonly spanTree: readonly SpanTreeNode[];
  readonly events: readonly StoredEvent[];
  readonly audit?: TraceAuditStatus;
}

export interface SessionTraceSnapshot {
  readonly tenantId: string;
  readonly sessionId: string;
  readonly session?: SessionSummary;
  readonly runs: readonly RunSummary[];
  readonly trajectories: readonly RunTrajectoryRecord[];
  readonly trajectoryOmittedReason?: string;
  readonly spans: readonly TelemetrySpan[];
  readonly spanTree: readonly SpanTreeNode[];
  readonly events: readonly StoredEvent[];
  readonly audit?: TraceAuditStatus;
}

export interface AssembleTraceOptions {
  /** Maximum events returned per trace query (default 500). */
  readonly eventLimit?: number;
  /** Maximum spans returned per trace query (default 1000). */
  readonly spanLimit?: number;
  /** Whether to include redacted run trajectories when capture allows `content` (default true). */
  readonly includeTrajectory?: boolean;
  /** Maximum per-run trajectories exported in a session trace (default 20). */
  readonly maxSessionTrajectories?: number;
  /** Optional span reader override (e.g. CLI session fallback when the driver is export-only). */
  readonly readSpans?: (query: SpanQuery) => Promise<readonly TelemetrySpan[]>;
}

/** What `assembleRunTrace` and `assembleSessionTrace` need of a booted kernel. */
export type TraceKernel = Pick<Kernel, 'getPort' | 'readEvents'>;

/** Builds a parent-child tree from flat spans, preserving start order across siblings. */
export function buildSpanTree(spans: readonly TelemetrySpan[]): SpanTreeNode[] {
  const sorted = [...spans].sort((a, b) =>
    a.startedAt < b.startedAt ? -1 : a.startedAt > b.startedAt ? 1 : a.spanId < b.spanId ? -1 : 1
  );
  const byId = new Map<string, TelemetrySpan>();
  const childrenByParent = new Map<string, TelemetrySpan[]>();
  for (const s of sorted) byId.set(s.spanId, s);
  const roots: TelemetrySpan[] = [];
  for (const s of sorted) {
    if (s.parentSpanId !== undefined && s.parentSpanId !== s.spanId && byId.has(s.parentSpanId)) {
      const list = childrenByParent.get(s.parentSpanId);
      if (list) list.push(s);
      else childrenByParent.set(s.parentSpanId, [s]);
    } else {
      roots.push(s);
    }
  }
  const visited = new Set<string>();
  const visit = (span: TelemetrySpan): SpanTreeNode => {
    visited.add(span.spanId);
    const kids = (childrenByParent.get(span.spanId) ?? [])
      .filter((c) => !visited.has(c.spanId))
      .map(visit);
    return { span, children: kids };
  };
  return roots.map(visit);
}

async function readTelemetrySpans(
  kernel: TraceKernel,
  query: SpanQuery,
  override?: (query: SpanQuery) => Promise<readonly TelemetrySpan[]>
): Promise<readonly TelemetrySpan[]> {
  if (override) return override(query);
  // Host call: `kernel.getPort` returns the raw `TelemetryDriver` (1-arg `readSpans(query)`).
  const driver = kernel.getPort<TelemetryDriver>(TELEMETRY_PORT);
  if (!driver?.readSpans) return [];
  return driver.readSpans(query);
}

async function readAuditStatus(
  kernel: TraceKernel,
  ctx: RuntimeContext,
  taskId?: string
): Promise<TraceAuditStatus | undefined> {
  const audit = kernel.getPort<AuditPort>(AUDIT_PORT);
  if (!audit) return undefined;
  const [verification, entries] = await Promise.all([
    audit.verifyChain(ctx),
    audit.listEntries(ctx, taskId !== undefined ? { taskId, limit: 200 } : { limit: 200 }),
  ]);
  return {
    ...verification,
    entriesCount: entries.length,
  };
}

function errorCodeOf(err: unknown): string | undefined {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : undefined;
}

async function exportHostTrajectory(
  executor: ExecutorPort | undefined,
  ctx: RuntimeContext,
  runId: string
): Promise<{ readonly trajectory?: RunTrajectoryRecord; readonly omittedReason?: string }> {
  if (!executor) return {};
  if (!captureAllows(captureOf(ctx), 'content')) {
    return { omittedReason: CODE_CAPTURE_INSUFFICIENT };
  }
  const fn = executor.exportEvalRunTrajectory ?? executor.exportRunTrajectory;
  if (!fn) return {};
  try {
    const trajectory = await fn(ctx, runId);
    return trajectory ? { trajectory } : {};
  } catch (err) {
    const code = errorCodeOf(err);
    if (code === CODE_CAPTURE_INSUFFICIENT || code === CODE_REDACTOR_UNAVAILABLE) {
      return { omittedReason: code };
    }
    throw err;
  }
}

/**
 * Joins one run's span tree, causal event log, diagnostics summary/feedback/defects, manifest,
 * redacted host trajectory, and audit verification status into a single tenant-scoped snapshot.
 */
export async function assembleRunTrace(
  kernel: TraceKernel,
  ctx: RuntimeContext,
  runId: string,
  options: AssembleTraceOptions = {}
): Promise<RunTraceSnapshot | undefined> {
  const eventLimit = options.eventLimit ?? 500;
  const spanLimit = options.spanLimit ?? 1000;
  const includeTrajectory = options.includeTrajectory !== false;

  const diagnostics = kernel.getPort<DiagnosticsPort>(DIAGNOSTICS_PORT);
  const executor = kernel.getPort<ExecutorPort>(EXECUTOR_PORT);
  const tasks = kernel.getPort<TasksPort>(TASKS_PORT);

  const [summary, feedback, defects, manifest, rawRunRecord, spans, events] = await Promise.all([
    diagnostics ? diagnostics.getRun(ctx, runId) : Promise.resolve(undefined),
    diagnostics ? diagnostics.listFeedback(ctx, runId) : Promise.resolve([] as readonly FeedbackRecord[]),
    diagnostics?.listRunDefects ? diagnostics.listRunDefects(ctx, { runId }) : Promise.resolve([] as readonly RunDefectRecord[]),
    executor?.getRunManifest ? executor.getRunManifest(ctx, runId) : Promise.resolve(undefined),
    tasks ? tasks.getRun(ctx, runId) : Promise.resolve(undefined),
    readTelemetrySpans(kernel, { tenantId: ctx.tenantId, runId, limit: spanLimit }, options.readSpans),
    kernel.readEvents(ctx.tenantId, { runId, limit: eventLimit }),
  ]);
  const runRecord = rawRunRecord && rawRunRecord.tenantId === ctx.tenantId ? rawRunRecord : undefined;

  const trajResult = includeTrajectory
    ? await exportHostTrajectory(executor, ctx, runId)
    : {};

  if (
    !summary &&
    !manifest &&
    !runRecord &&
    !trajResult.trajectory &&
    spans.length === 0 &&
    events.length === 0
  ) {
    return undefined;
  }

  const taskId = summary?.taskId ?? manifest?.taskId ?? runRecord?.taskId ?? trajResult.trajectory?.taskId;
  const traceId = summary?.traceId ?? trajResult.trajectory?.traceId ?? spans[0]?.traceId ?? events[0]?.traceId;
  const sessionId =
    summary?.sessionId ?? trajResult.trajectory?.sessionId ?? spans.find((s) => s.sessionId !== undefined)?.sessionId;
  const audit = await readAuditStatus(kernel, ctx, taskId);

  return {
    tenantId: ctx.tenantId,
    runId,
    ...(taskId !== undefined ? { taskId } : {}),
    ...(traceId !== undefined ? { traceId } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(summary !== undefined ? { summary } : {}),
    feedback,
    defects,
    ...(manifest !== undefined ? { manifest } : {}),
    ...(trajResult.trajectory !== undefined ? { trajectory: trajResult.trajectory } : {}),
    ...(trajResult.omittedReason !== undefined ? { trajectoryOmittedReason: trajResult.omittedReason } : {}),
    spans,
    spanTree: buildSpanTree(spans),
    events,
    ...(audit !== undefined ? { audit } : {}),
  };
}

/**
 * Joins an entire session's summary, runs, redacted trajectories, span tree, causal event log,
 * and audit status into a single tenant-scoped snapshot.
 */
export async function assembleSessionTrace(
  kernel: TraceKernel,
  ctx: RuntimeContext,
  sessionId: string,
  options: AssembleTraceOptions = {}
): Promise<SessionTraceSnapshot | undefined> {
  const eventLimit = options.eventLimit ?? 500;
  const spanLimit = options.spanLimit ?? 1000;
  const includeTrajectory = options.includeTrajectory !== false;
  const maxSessionTrajectories = options.maxSessionTrajectories ?? 20;

  const diagnostics = kernel.getPort<DiagnosticsPort>(DIAGNOSTICS_PORT);
  const executor = kernel.getPort<ExecutorPort>(EXECUTOR_PORT);

  const [session, spans, events] = await Promise.all([
    diagnostics ? diagnostics.getSession(ctx, sessionId) : Promise.resolve(undefined),
    readTelemetrySpans(kernel, { tenantId: ctx.tenantId, sessionId, limit: spanLimit }, options.readSpans),
    kernel.readEvents(ctx.tenantId, { sessionId, limit: eventLimit }),
  ]);

  if (!session && spans.length === 0 && events.length === 0) {
    return undefined;
  }

  const runIdSet = new Set<string>(session?.runIds ?? []);
  for (const ev of events) {
    if (ev.runId !== undefined) runIdSet.add(ev.runId);
  }
  for (const sp of spans) {
    if (sp.runId !== undefined) runIdSet.add(sp.runId);
  }
  const runIds = [...runIdSet];

  const runs: RunSummary[] = [];
  if (diagnostics) {
    const fetched = await Promise.all(runIds.map((id) => diagnostics.getRun(ctx, id)));
    for (const r of fetched) {
      if (r) runs.push(r);
    }
  }

  const trajectories: RunTrajectoryRecord[] = [];
  let trajectoryOmittedReason: string | undefined;
  if (includeTrajectory) {
    if (!captureAllows(captureOf(ctx), 'content')) {
      trajectoryOmittedReason = CODE_CAPTURE_INSUFFICIENT;
    } else {
      for (const id of runIds.slice(0, maxSessionTrajectories)) {
        const { trajectory, omittedReason } = await exportHostTrajectory(executor, ctx, id);
        if (trajectory) trajectories.push(trajectory);
        else if (omittedReason !== undefined && trajectoryOmittedReason === undefined) {
          trajectoryOmittedReason = omittedReason;
        }
      }
    }
  }

  const audit = await readAuditStatus(kernel, ctx);

  return {
    tenantId: ctx.tenantId,
    sessionId,
    ...(session !== undefined ? { session } : {}),
    runs,
    trajectories,
    ...(trajectoryOmittedReason !== undefined ? { trajectoryOmittedReason } : {}),
    spans,
    spanTree: buildSpanTree(spans),
    events,
    ...(audit !== undefined ? { audit } : {}),
  };
}
