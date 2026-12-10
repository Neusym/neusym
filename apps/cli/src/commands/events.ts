// `neusym events`, `session`, `sessions` and `trace`: the event log, sessions, and unified trace views.

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DIAGNOSTICS_PORT, type DiagnosticsPort } from '@neusym/contract-diagnostics';
import type { EventQuery } from '@neusym/kernel';
import { assembleRunTrace, assembleSessionTrace } from '@neusym/operator';
import {
  renderDeliveryFailures,
  renderEvents,
  renderFailureRecords,
  renderRunTrace,
  renderSession,
  renderSessions,
  renderSessionTrace,
} from '../render.js';
import type { WorkspaceSession } from '../session.js';
import { type CommandResult, type ParsedArgs, one, all, positiveInt, requirePort, json } from './common.js';

/** Events `neusym events` lists when no `--limit` is given. */
const DEFAULT_EVENT_LIMIT = 200;

/**
 * `neusym events <dir> [--run id] [--task id] [--trace id] [--cause eventId] [--type t]... [--after seq]
 * [--limit n] [--json]`, `neusym events <dir> --failures [--json]`, or
 * `neusym events <dir> --redeliver [--consumer id] [--seq n]... [--json]`
 */
export async function listEvents(session: WorkspaceSession, args: ParsedArgs): Promise<CommandResult> {
  if (args.switches.has('failures')) {
    const failures = await session.kernel.listDeliveryFailures(session.tenantId);
    return args.switches.has('json') ? json(failures) : { exitCode: 0, stdout: renderFailureRecords(failures) };
  }
  if (args.switches.has('redeliver')) {
    const seqs = all(args, 'seq').map((raw) => {
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 1) throw new Error(`--seq must be a positive integer, got "${raw}".`);
      return n;
    });
    const consumerId = one(args, 'consumer');
    const report = await session.kernel.redeliverDeadLetters(session.tenantId, {
      ...(consumerId !== undefined ? { consumerId } : {}),
      ...(seqs.length > 0 ? { seqs } : {}),
    });
    const exitCode = report.failed > 0 ? 1 : 0;
    if (args.switches.has('json')) return { exitCode, stdout: JSON.stringify(report, null, 2) };
    const failures = report.failures ?? [];
    if (report.delivered === 0 && failures.length === 0) return { exitCode, stdout: 'No dead-lettered events to redeliver.' };
    return {
      exitCode,
      stdout: [`redelivered ${report.delivered} dead-lettered event(s)`, ...renderDeliveryFailures(failures)].join('\n'),
    };
  }
  const limit = positiveInt(args, 'limit') ?? DEFAULT_EVENT_LIMIT;
  const afterRaw = one(args, 'after');
  const afterSeq = afterRaw === undefined ? undefined : Number(afterRaw);
  if (afterSeq !== undefined && (!Number.isInteger(afterSeq) || afterSeq < 0)) {
    throw new Error(`--after must be a non-negative integer, got "${afterRaw}".`);
  }
  const query: EventQuery = {
    limit,
    ...(afterSeq !== undefined ? { afterSeq } : {}),
    ...(all(args, 'type').length > 0 ? { types: all(args, 'type') } : {}),
  };
  for (const [flag, key] of [
    ['run', 'runId'],
    ['task', 'taskId'],
    ['trace', 'traceId'],
    ['cause', 'causationId'],
    ['session', 'sessionId'],
  ] as const) {
    const value = one(args, flag);
    if (value !== undefined) query[key] = value;
  }
  const events = await session.kernel.readEvents(session.tenantId, query);
  if (args.switches.has('json')) return json(events);
  const more = events.length === limit ? `\n(first ${limit}; continue with --after ${events.at(-1)!.seq})` : '';
  return { exitCode: 0, stdout: renderEvents(events) + more };
}

/**
 * `neusym session <dir> <sessionId> [--limit n] [--full] [--json]`: one session from start to end, its
 * summary (with `diagnostics`), its event timeline and the span tree of every trace it made.
 */
export async function showSession(session: WorkspaceSession, args: ParsedArgs): Promise<CommandResult> {
  const sessionId = args.positionals[0];
  if (sessionId === undefined) throw new Error('Usage: neusym session <dir> <sessionId> [--limit n] [--full] [--json]');
  const limit = positiveInt(args, 'limit') ?? DEFAULT_EVENT_LIMIT;
  const summary = await session.port<DiagnosticsPort>(DIAGNOSTICS_PORT)?.getSession(session.newContext(), sessionId);
  const events = await session.kernel.readEvents(session.tenantId, { sessionId, limit });
  const spans = await session.readSpans({ sessionId });
  if (!summary && events.length === 0 && spans.length === 0) return { exitCode: 1, stdout: `No recorded session "${sessionId}".` };
  if (args.switches.has('json')) return json({ sessionId, summary, events, spans });
  const more = events.length === limit ? `\n(first ${limit} events; see the rest with neusym events --session ${sessionId} --after ${events.at(-1)!.seq})` : '';
  return { exitCode: 0, stdout: renderSession(sessionId, summary, events, spans, { full: args.switches.has('full') }) + more };
}

/** `neusym sessions <dir> [--limit n] [--json]`: recorded sessions, most recent first. */
export async function listSessions(session: WorkspaceSession, args: ParsedArgs): Promise<CommandResult> {
  const diagnostics = requirePort<DiagnosticsPort>(session, DIAGNOSTICS_PORT);
  const limit = positiveInt(args, 'limit');
  const sessions = await diagnostics.listSessions(session.newContext(), limit !== undefined ? { limit } : {});
  return args.switches.has('json') ? json(sessions) : { exitCode: 0, stdout: renderSessions(sessions) };
}

/**
 * `neusym trace <dir> (<runId> | --run <runId> | --session <sessionId>) [--limit n] [--spans]
 * [--trajectory | --no-trajectory] [--full] [--json]`: unified trace snapshot joining spans,
 * causal events, diagnostics, redacted trajectory, and audit status.
 */
export async function showTrace(session: WorkspaceSession, args: ParsedArgs): Promise<CommandResult> {
  const runId = one(args, 'run') ?? args.positionals[0];
  const sessionId = one(args, 'session');
  if (runId === undefined && sessionId === undefined) {
    throw new Error(
      'Usage: neusym trace <dir> (<runId> | --run <runId> | --session <sessionId>) [--limit n] [--trajectory | --no-trajectory] [--full] [--json]'
    );
  }
  const limit = positiveInt(args, 'limit');
  const includeTrajectory = !args.switches.has('no-trajectory');
  const showTrajectory = args.switches.has('trajectory');
  const full = args.switches.has('full') || args.switches.has('spans');
  const readSpans = (q: {
    readonly runId?: string;
    readonly sessionId?: string;
    readonly traceId?: string;
    readonly limit?: number;
  }) =>
    session.readSpans({
      ...(q.runId !== undefined ? { runId: q.runId } : {}),
      ...(q.sessionId !== undefined ? { sessionId: q.sessionId } : {}),
      ...(q.traceId !== undefined ? { traceId: q.traceId } : {}),
      ...(q.limit !== undefined ? { limit: q.limit } : {}),
    });

  if (sessionId !== undefined && one(args, 'run') === undefined) {
    const trace = await assembleSessionTrace(session.kernel, session.newContext(), sessionId, {
      includeTrajectory,
      ...(limit !== undefined ? { eventLimit: limit, spanLimit: limit } : {}),
      readSpans,
    });
    if (!trace) return { exitCode: 1, stdout: `No recorded trace for session "${sessionId}".` };
    return args.switches.has('json')
      ? json(trace)
      : { exitCode: 0, stdout: renderSessionTrace(trace, { full, showTrajectory }) };
  }

  const trace = await assembleRunTrace(session.kernel, session.newContext(), runId!, {
    includeTrajectory,
    ...(limit !== undefined ? { eventLimit: limit, spanLimit: limit } : {}),
    readSpans,
  });
  if (!trace) return { exitCode: 1, stdout: `No recorded trace for run "${runId}".` };
  const exportPath = one(args, 'export');
  if (exportPath !== undefined) {
    if (!trace.trajectory) {
      const reason = trace.trajectoryOmittedReason ?? 'TRAJECTORY_UNAVAILABLE';
      const payload = { exported: false, runId: trace.runId, reason };
      return args.switches.has('json')
        ? { exitCode: 1, stdout: JSON.stringify(payload, null, 2) }
        : { exitCode: 1, stdout: `Could not export trajectory for run "${trace.runId}": ${reason}.` };
    }
    const resolvedOut = resolve(exportPath);
    mkdirSync(dirname(resolvedOut), { recursive: true });
    writeFileSync(resolvedOut, JSON.stringify(trace.trajectory, null, 2) + '\n', 'utf8');
    const summary = {
      exported: true,
      path: resolvedOut,
      runId: trace.trajectory.runId,
      format: trace.trajectory.format,
      messages: trace.trajectory.messages.length,
      observations: trace.trajectory.observations.length,
    };
    return args.switches.has('json')
      ? json(summary)
      : {
          exitCode: 0,
          stdout: `exported ${trace.trajectory.format} for ${trace.trajectory.runId} (${summary.messages} messages, ${summary.observations} observations) -> ${resolvedOut}`,
        };
  }
  return args.switches.has('json')
    ? json(trace)
    : { exitCode: 0, stdout: renderRunTrace(trace, { full, showTrajectory }) };
}
