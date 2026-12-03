import type { FailureReport, RunSummary, SessionSummary } from '@neusym/contract-diagnostics';
import type { EvalCase, EvalRunReport, EvalSuiteSummary } from '@neusym/contract-evals';
import type { RunRecord, TaskRecord } from '@neusym/contract-tasks';
import type { JobOutcome, WorkOutcome } from '@neusym/contract-workers';
import type { BusDeliveryFailure, DeliveryFailureRecord, SpanRecord, StoredEvent } from '@neusym/sdk';

const STAGE_NAME = /^[a-z0-9-]+:[a-z0-9-]+$/;

function attr(span: SpanRecord, key: string): string | number | boolean | undefined {
  const value = span.attributes?.[key];
  return Array.isArray(value) ? value.join(',') : (value as string | number | boolean | undefined);
}

function usd(n: number): string {
  return `$${n.toFixed(4)}`;
}

function pct(n: number): string {
  return `${Math.round(n * 100)}%`;
}

/**
 * Whether a span is worth a line by default. Point spans, kit spans and model/tool calls always are;
 * a guard stage only when it refused or failed, a filter only when it dropped or tainted something.
 */
function isInteresting(span: SpanRecord): boolean {
  if (span.status === 'error') return true;
  // A listener handling an event: shown only when it failed (or with --full).
  if (attr(span, 'kind') === 'delivery') return false;
  if (!STAGE_NAME.test(span.name) || span.kitId === undefined) return true;
  const kind = attr(span, 'kind');
  if (kind === 'guard') return attr(span, 'decision') === 'deny' || attr(span, 'decision') === 'require_approval';
  if (kind === 'filter') return Number(attr(span, 'dropped') ?? 0) > 0 || Number(attr(span, 'newlyTainted') ?? 0) > 0;
  return false;
}

/** One line describing a span: its name plus the attributes that say what happened. */
export function describeSpan(span: SpanRecord): string {
  const parts: string[] = [];
  const add = (...values: (string | number | boolean | undefined)[]) => {
    for (const v of values) if (v !== undefined && v !== '') parts.push(String(v));
  };
  if (span.name === 'task.run') {
    add(`task.run ${span.taskId ?? ''}`.trim(), attr(span, 'status'), attr(span, 'haltCode'), attr(span, 'resumed') === true ? 'resumed' : undefined);
  } else if (span.name === 'agent.step') {
    add(`step ${attr(span, 'step') ?? '?'}`, attr(span, 'outcome'));
  } else if (span.name === 'model.call') {
    const tokens = Number(attr(span, 'inputTokens') ?? 0) + Number(attr(span, 'outputTokens') ?? 0);
    add('model.call', attr(span, 'modelId') ?? attr(span, 'modelDriver'));
    if (span.status !== 'error') add(`${tokens} tok`, usd(Number(attr(span, 'costUsd') ?? 0)), attr(span, 'finishReason'));
  } else if (span.name === 'tool.call') {
    const by = attr(span, 'decidedBy');
    add(`tool.call ${attr(span, 'tool') ?? ''}`.trim(), attr(span, 'status'), attr(span, 'code'), by !== undefined ? `by ${by}` : undefined);
  } else if (span.name === 'intake.admit') {
    add('intake.admit', attr(span, 'status'), attr(span, 'code'));
  } else if (attr(span, 'kind') === 'delivery') {
    add(`${span.name} → ${span.kitId ?? '?'}`, `#${attr(span, 'seq') ?? '?'}`);
  } else if (span.name.startsWith('guard ')) {
    const by = attr(span, 'decidedBy');
    add(span.name, attr(span, 'decision'), attr(span, 'code'), by !== undefined ? `by ${by}` : undefined);
  } else if (span.name.startsWith('context ')) {
    add(span.name, `${attr(span, 'itemsIn') ?? 0}→${attr(span, 'itemsOut') ?? 0} items`);
    if (Number(attr(span, 'dropped') ?? 0) > 0) add(`dropped ${attr(span, 'dropped')}`);
    if (Number(attr(span, 'tainted') ?? 0) > 0) add(`tainted ${attr(span, 'tainted')}`);
  } else if (STAGE_NAME.test(span.name) && attr(span, 'kind') !== undefined) {
    add(span.name, attr(span, 'decision'), attr(span, 'code'));
    if (Number(attr(span, 'dropped') ?? 0) > 0) add(`dropped ${attr(span, 'droppedSources') ?? attr(span, 'dropped')}`);
    if (Number(attr(span, 'newlyTainted') ?? 0) > 0) add(`tainted ${attr(span, 'newlyTainted')}`);
  } else {
    add(span.name);
  }
  const errorCode = attr(span, 'error.code');
  if (span.status === 'error' && errorCode !== undefined && !parts.includes(String(errorCode))) add(errorCode);
  add(`${span.durationMs}ms`);
  return `${span.status === 'error' ? '✗ ' : ''}${parts.join('  ')}`;
}

/** Draws the spans of one trace as a tree, roots first, children in start order. */
export function renderSpanTree(spans: readonly SpanRecord[], options: { full?: boolean } = {}): string {
  const shown = new Set(spans.filter((s) => options.full === true || isInteresting(s)).map((s) => s.spanId));
  const byId = new Map(spans.map((s) => [s.spanId, s]));
  /** Nearest shown ancestor, so hidden spans do not cut the tree apart. */
  const shownParent = (span: SpanRecord): string | undefined => {
    let parentId = span.parentSpanId;
    while (parentId !== undefined && !shown.has(parentId)) parentId = byId.get(parentId)?.parentSpanId;
    return parentId;
  };
  const children = new Map<string | undefined, SpanRecord[]>();
  for (const span of spans) {
    if (!shown.has(span.spanId)) continue;
    const parent = shownParent(span);
    const key = parent !== undefined && byId.has(parent) ? parent : undefined;
    children.set(key, [...(children.get(key) ?? []), span]);
  }
  for (const list of children.values()) list.sort((a, b) => (a.startedAt < b.startedAt ? -1 : a.startedAt > b.startedAt ? 1 : 0));

  const lines: string[] = [];
  const walk = (span: SpanRecord, prefix: string, isLast: boolean, isRoot: boolean): void => {
    lines.push(isRoot ? describeSpan(span) : `${prefix}${isLast ? '└─ ' : '├─ '}${describeSpan(span)}`);
    const kids = children.get(span.spanId) ?? [];
    const nextPrefix = isRoot ? '' : `${prefix}${isLast ? '   ' : '│  '}`;
    kids.forEach((kid, i) => walk(kid, nextPrefix, i === kids.length - 1, false));
  };
  for (const root of children.get(undefined) ?? []) walk(root, '', true, true);
  return lines.join('\n');
}

export function renderRun(
  task: TaskRecord,
  run: RunRecord | undefined,
  summary: RunSummary | undefined,
  spans: readonly SpanRecord[],
  options: { full?: boolean; error?: string } = {}
): string {
  const out: string[] = [];
  const status = options.error !== undefined && task.status === 'running' ? 'interrupted' : task.status;
  out.push(`task ${task.id} · run ${run?.id ?? '-'} · ${status}${task.haltCode ? ` (${task.haltCode})` : ''}`);
  if (task.sessionId !== undefined) out.push(`session ${task.sessionId}${task.capture ? ` · capture ${task.capture}` : ''}`);
  if (options.error !== undefined) {
    out.push(`error: ${options.error}`);
    out.push(`The task keeps its last checkpoint: resume it with --resume ${task.id}.`);
  }
  if (task.haltReason) out.push(`reason: ${task.haltReason}`);
  if (task.output !== undefined) out.push('', 'answer:', ...task.output.split('\n').map((l) => `  ${l}`));
  if (spans.length > 0) out.push('', `trace ${spans[0]!.traceId}`, renderSpanTree(spans, options));
  if (summary) {
    out.push(
      '',
      `summary: ${summary.category} · ${summary.steps} step(s) · ${summary.modelCalls} model call(s)` +
        `${summary.modelErrors > 0 ? ` (${summary.modelErrors} failed)` : ''}` +
        ` · ${summary.inputTokens + summary.outputTokens} tokens · ${usd(summary.costUsd)}` +
        ` · ${summary.toolCalls} tool call(s)${summary.toolFailures > 0 ? ` (${summary.toolFailures} failed)` : ''}` +
        `${summary.refusals > 0 ? ` · ${summary.refusals} refused by guards` : ''}` +
        `${summary.manifestId ? ` · manifest ${summary.manifestId}` : ''}`
    );
  }
  return out.join('\n');
}

function table(rows: readonly (readonly string[])[]): string {
  const widths = rows[0]!.map((_, i) => Math.max(...rows.map((r) => (r[i] ?? '').length)));
  return rows.map((r) => r.map((cell, i) => cell.padEnd(widths[i]!)).join('  ').trimEnd()).join('\n');
}

export function renderRuns(runs: readonly RunSummary[]): string {
  if (runs.length === 0) return 'No recorded runs.';
  return table([
    ['run', 'task', 'status', 'category', 'steps', 'tools', 'cost', 'manifest', 'feedback', 'last event'],
    ...runs.map((r) => [
      r.runId,
      r.taskId ?? '-',
      r.status,
      r.category,
      String(r.steps),
      r.toolFailures > 0 ? `${r.toolCalls} (${r.toolFailures} failed)` : String(r.toolCalls),
      usd(r.costUsd),
      r.manifestId ?? '-',
      r.feedback.last === undefined ? '-' : `${r.feedback.last} (${r.feedback.up}↑ ${r.feedback.down}↓)`,
      r.lastEventAt,
    ]),
  ]);
}

export function renderReport(report: FailureReport): string {
  const unit =
    report.groupBy === 'tool'
      ? 'calls'
      : report.groupBy === 'refusal'
        ? 'refusals'
        : report.groupBy === 'defect'
          ? 'tagged'
          : 'runs';
  const header =
    `${report.groupBy} report · ${report.runs} run(s) · ${report.failedRuns} failed` +
    (report.truncated === true ? '\nCounted only the newest records: older ones were left out of this report.' : '');
  if (report.rows.length === 0) {
    const empty =
      report.groupBy === 'refusal' && report.runs > 0
        ? 'No refusals recorded.'
        : report.groupBy === 'defect' && report.runs > 0
          ? 'No defects recorded.'
          : 'No recorded runs.';
    return `${header}\n${empty}`;
  }
  const codes = (c: Record<string, number>) =>
    Object.entries(c)
      .sort((a, b) => b[1] - a[1])
      .map(([k, n]) => `${k}×${n}`)
      .join(' ') || '-';
  return [
    header,
    table([
      [report.groupBy, unit, 'failed', 'rate', 'cost', 'what went wrong', 'examples'],
      ...report.rows.map((r) => [
        r.key,
        String(r.total),
        String(r.failed),
        pct(r.failureRate),
        usd(r.costUsd),
        codes(r.codes),
        r.exampleRunIds.join(' ') || '-',
      ]),
    ]),
  ].join('\n');
}

export function renderEvalReport(report: EvalRunReport): string {
  const lines = [
    `eval ${report.id} · suite ${report.suite}${report.heldOut ? ' [held-out]' : ''}` +
      `${report.agentDefId ? ` · agent ${report.agentDefId}` : ''}` +
      ` · ${report.cases.length} case(s) × ${report.repeats}` +
      ` · pass ${pct(report.passRate)} · pass^${report.repeats} ${pct(report.passAllRate)}` +
      ` · ${report.fixed} fixed · ${report.regressed} regressed` +
      (report.costRegressed ? ' · [COST REGRESSION]' : ''),
  ];
  if (report.scoredPassRate !== undefined || report.costSummary !== undefined) {
    const details: string[] = [];
    if (report.deterministicPassRate !== undefined) details.push(`det ${pct(report.deterministicPassRate)}`);
    if (report.scoredPassRate !== undefined) details.push(`scored ${pct(report.scoredPassRate)}`);
    if (report.costSummary) {
      const c = report.costSummary;
      details.push(
        `cost ${usd(c.baselineCostUsd)} -> ${usd(c.candidateCostUsd)}${c.costRatio !== undefined ? ` (${c.costRatio}x)` : ''}`
      );
      if (c.reasons.length > 0) details.push(c.reasons.join('; '));
    }
    if (details.length > 0) lines.push(`  ${details.join(' · ')}`);
  }
  for (const c of report.cases) {
    lines.push(`  ${c.verdict.padEnd(9)} ${c.name}  (${pct(c.passRate)})`);
    for (const a of c.attempts.filter((x) => !x.passed)) {
      for (const f of [...a.failures, ...(a.error !== undefined ? [`error: ${a.error}`] : [])]) lines.push(`             - ${f}`);
    }
  }
  return lines.join('\n');
}

export function renderSuites(suites: readonly EvalSuiteSummary[]): string {
  if (suites.length === 0) return 'No eval suites.';
  return table([
    ['suite', 'cases', 'baseline passed', 'last run', 'pass', 'regressed', 'fixed'],
    ...suites.map((s) => [
      s.heldOut ? `${s.suite} [held-out]` : s.suite,
      String(s.cases),
      String(s.baselinePassed),
      s.lastRun?.id ?? '-',
      s.lastRun ? pct(s.lastRun.passRate) : '-',
      s.lastRun ? String(s.lastRun.regressed) : '-',
      s.lastRun ? String(s.lastRun.fixed) : '-',
    ]),
  ]);
}

/** The event log as a timeline: what happened, who it was for, and which event caused it. */
export function renderEvents(events: readonly StoredEvent[]): string {
  if (events.length === 0) return 'No events.';
  return table([
    ['seq', 'time', 'type', 'source', 'depth', 'actor', 'caused by', 'run', 'task'],
    ...events.map((e) => [
      String(e.seq),
      e.occurredAt,
      e.type,
      e.source,
      e.depth === undefined ? '-' : String(e.depth),
      e.actorId ?? '-',
      e.causationId ?? '-',
      e.runId ?? '-',
      e.taskId ?? '-',
    ]),
  ]);
}

/** Lines that say which listeners failed in a delivery (none when nothing failed). */
export function renderDeliveryFailures(failures: readonly BusDeliveryFailure[]): string[] {
  if (failures.length === 0) return [];
  return [
    '',
    `event delivery: ${failures.length} failed (neusym events <dir> --failures lists them)`,
    ...failures.map((f) => {
      const outcome = f.deadLettered
        ? `set aside after ${f.attempts} attempt(s)`
        : f.attempts === 0
          ? 'cursor not saved, will be delivered again'
          : `attempt ${f.attempts}, will be retried`;
      return `  ✗ ${f.consumerId} on ${f.eventType} #${f.eventSeq} · ${outcome} · ${f.message}`;
    }),
  ];
}

/** What workers did with each queued task they took. */
export function renderWorkOutcomes(outcomes: readonly WorkOutcome[]): string {
  if (outcomes.length === 0) return 'Nothing queued.';
  return table([
    ['task', 'tenant', 'attempt', 'outcome', 'error'],
    ...outcomes.map((o) => [o.taskId, o.tenantId, String(o.attempt), o.outcome, o.error ?? '-']),
  ]);
}

/** The deferred kit jobs (`jobs@1`) a work call ran: a `gave_up` one is dead and stays on its queue. */
export function renderJobOutcomes(outcomes: readonly JobOutcome[]): string {
  return table([
    ['kit job', 'key', 'tenant', 'attempt', 'outcome', 'error'],
    ...outcomes.map((o) => [o.kind, o.key, o.tenantId, String(o.attempt), o.outcome, o.error ?? '-']),
  ]);
}

export function renderFailureRecords(records: readonly DeliveryFailureRecord[]): string {
  if (records.length === 0) return 'No failed deliveries.';
  return table([
    ['consumer', 'seq', 'event', 'status', 'attempts', 'last failed', 'error'],
    ...records.map((r) => [
      r.consumerId,
      String(r.seq),
      r.eventType,
      r.status,
      String(r.attempts),
      r.lastFailedAt,
      r.message,
    ]),
  ]);
}

export function renderCases(cases: readonly EvalCase[]): string {
  if (cases.length === 0) return 'No cases.';
  return table([
    ['#', 'case', 'from run', 'baseline', 'expects'],
    ...cases.map((c) => [
      String(c.seq),
      c.name,
      c.source.runId,
      `${c.baseline.status}${c.baseline.haltCode ? ` (${c.baseline.haltCode})` : ''} ${c.baselinePassed ? 'passes' : 'fails'}`,
      JSON.stringify(c.expect),
    ]),
  ]);
}

function counts(c: Record<string, number>): string {
  return (
    Object.entries(c)
      .sort((a, b) => b[1] - a[1])
      .map(([k, n]) => `${k}×${n}`)
      .join(' ') || '-'
  );
}

/** A session's summary in a few lines: what came in, what ran, what it cost, how it was rated. */
export function renderSessionSummary(s: SessionSummary): string {
  const outcomes = counts(s.outcomes);
  return [
    `session ${s.sessionId} · ${s.firstEventAt} → ${s.lastEventAt}${s.capture ? ` · capture ${s.capture}` : ''}`,
    `  admissions: ${s.admissions.accepted} accepted, ${s.admissions.rejected} refused` +
      (s.admissions.rejected > 0 ? ` (${counts(s.admissions.rejectedCodes)})` : ''),
    `  tasks: ${s.tasks} · runs: ${s.runs} · ended: ${outcomes} · traces: ${s.traces}`,
    `  model: ${s.modelCalls} call(s)${s.modelErrors > 0 ? ` (${s.modelErrors} failed)` : ''} · ${s.inputTokens + s.outputTokens} tokens · ${usd(s.costUsd)}`,
    `  tools: ${s.toolCalls} call(s)${s.toolFailures > 0 ? ` (${s.toolFailures} failed)` : ''}` +
      (s.toolCallsOutsideRuns > 0 ? `, ${s.toolCallsOutsideRuns} outside runs` : '') +
      ` · refusals: ${s.refusals}${s.refusalsOutsideRuns > 0 ? ` (${s.refusalsOutsideRuns} outside runs)` : ''}`,
    `  feedback: ${s.feedback.up}↑ ${s.feedback.down}↓`,
  ].join('\n');
}

/**
 * One session from start to end: its summary (when `diagnostics` is loaded), its event timeline,
 * and the span tree of each trace (request or job) it made, in order.
 */
export function renderSession(
  sessionId: string,
  summary: SessionSummary | undefined,
  events: readonly StoredEvent[],
  spans: readonly SpanRecord[],
  options: { full?: boolean } = {}
): string {
  const out: string[] = [summary ? renderSessionSummary(summary) : `session ${sessionId}`];
  out.push('', 'timeline', renderEvents(events));
  const traces = [...new Set(spans.map((s) => s.traceId))];
  for (const traceId of traces) {
    out.push('', `trace ${traceId}`, renderSpanTree(spans.filter((s) => s.traceId === traceId), options));
  }
  if (spans.length === 0) out.push('', 'No spans recorded for this session (span recording off, or a telemetry driver that cannot read them back).');
  return out.join('\n');
}

export function renderSessions(sessions: readonly SessionSummary[]): string {
  if (sessions.length === 0) return 'No recorded sessions.';
  return table([
    ['session', 'tasks', 'runs', 'ended', 'refused', 'tools', 'cost', 'feedback', 'capture', 'last event'],
    ...sessions.map((s) => [
      s.sessionId,
      String(s.tasks),
      String(s.runs),
      counts(s.outcomes),
      String(s.admissions.rejected),
      s.toolFailures > 0 ? `${s.toolCalls} (${s.toolFailures} failed)` : String(s.toolCalls),
      usd(s.costUsd),
      `${s.feedback.up}↑ ${s.feedback.down}↓`,
      s.capture ?? 'content',
      s.lastEventAt,
    ]),
  ]);
}
