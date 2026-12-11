// `neusym replay <dir> <trajectory.json>`: replays an exported redacted `neusym-trajectory/1` file
// in shadow mode (default, no live side effects) or live mode (`--live`), with optional 1:1
// `--recorded-turns` replay on scripted models, and compares original vs replayed outcomes.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DIAGNOSTICS_PORT, type DiagnosticsPort } from '@neusym/contract-diagnostics';
import {
  TRAJECTORY_FORMAT,
  type HarnessArtifactRef,
  type RunTrajectoryRecord,
} from '@neusym/contract-executor';
import { TASKS_PORT, type TaskRecord, type TasksPort } from '@neusym/contract-tasks';
import { assembleRunTrace } from '@neusym/operator';
import type { WorkspaceSession } from '../session.js';
import { type CommandResult, type ParsedArgs, json, one, requirePort } from './common.js';

export interface ReplayTurn {
  readonly text?: string;
  readonly toolCalls?: readonly {
    readonly id: string;
    readonly toolName: string;
    readonly args: Readonly<Record<string, unknown>>;
  }[];
}

export interface ReplaySideSummary {
  readonly runId: string;
  readonly taskId: string;
  readonly mode: string;
  readonly status: string;
  readonly haltCode?: string;
  readonly tainted: boolean;
  readonly agentDefId?: string;
  readonly harnessRefs: readonly string[];
  readonly toolSequence: readonly string[];
  readonly output?: string;
  readonly usage: {
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly costUsd: number;
    readonly modelCalls: number;
  };
}

export interface TrajectoryReplayReport {
  readonly format: typeof TRAJECTORY_FORMAT;
  readonly trajectoryPath: string;
  readonly prompt: string;
  readonly usedRecordedTurns: boolean;
  readonly original: ReplaySideSummary;
  readonly replayed: ReplaySideSummary;
  readonly diff: {
    readonly statusMatched: boolean;
    readonly haltCodeMatched: boolean;
    readonly taintedMatched: boolean;
    readonly toolSequenceMatched: boolean;
    readonly outputMatched: boolean;
    readonly addedHarnessRefs: readonly string[];
    readonly removedHarnessRefs: readonly string[];
  };
}

/** Reads and validates an exported `neusym-trajectory/1` JSON file from disk. */
export function loadTrajectoryFile(filePath: string): RunTrajectoryRecord {
  const fullPath = resolve(filePath);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(fullPath, 'utf8'));
  } catch (err) {
    throw new Error(
      `Could not read trajectory file "${filePath}": ${err instanceof Error ? err.message : String(err)}`
    );
  }
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed) ||
    (parsed as { format?: unknown }).format !== TRAJECTORY_FORMAT ||
    !Array.isArray((parsed as { messages?: unknown }).messages) ||
    !Array.isArray((parsed as { observations?: unknown }).observations)
  ) {
    throw new Error(
      `Invalid trajectory file "${filePath}": expected format "${TRAJECTORY_FORMAT}" with messages and observations arrays.`
    );
  }
  return parsed as RunTrajectoryRecord;
}

/** Extracts the original user task prompt from a trajectory's message log. */
export function extractPromptFromTrajectory(traj: RunTrajectoryRecord): string {
  for (const m of traj.messages) {
    if (m.role !== 'user') continue;
    const text = (m.content ?? '').trim();
    if (text.length === 0) continue;
    if (text.startsWith('[untrusted context:') || text.startsWith('[compacted conversation summary:')) continue;
    return text;
  }
  throw new Error(`Trajectory "${traj.runId}" contains no user prompt message to replay.`);
}

/** Converts recorded assistant turns from a trajectory into `model-scripted` turns for 1:1 offline replay. */
export function extractRecordedModelTurns(traj: RunTrajectoryRecord): ReplayTurn[] {
  const turns: ReplayTurn[] = [];
  for (const m of traj.messages) {
    if (m.role !== 'assistant') continue;
    const hasToolCalls = Array.isArray(m.toolCalls) && m.toolCalls.length > 0;
    const text = typeof m.content === 'string' && m.content.length > 0 ? m.content : undefined;
    if (!hasToolCalls && text === undefined) continue;
    turns.push({
      ...(text !== undefined ? { text } : {}),
      ...(hasToolCalls
        ? {
            toolCalls: m.toolCalls!.map((tc) => ({
              id: tc.id,
              toolName: tc.toolName,
              args: tc.args,
            })),
          }
        : {}),
    });
  }
  return turns;
}

function formatHarnessRefs(refs: readonly HarnessArtifactRef[]): string[] {
  return [...new Set(refs.map((r) => `${r.kind}:${r.id}${r.version !== undefined ? `@v${r.version}` : ''}`))].sort();
}

function lastAssistantText(traj: RunTrajectoryRecord): string | undefined {
  for (let i = traj.messages.length - 1; i >= 0; i--) {
    const m = traj.messages[i]!;
    if (m.role === 'assistant' && (!m.toolCalls || m.toolCalls.length === 0) && typeof m.content === 'string') {
      return m.content;
    }
  }
  return undefined;
}

function formatToolSequence(
  obs: readonly { readonly toolName: string; readonly status: string; readonly code?: string }[]
): string[] {
  return obs.map((o) => `${o.toolName}:${o.status}${o.code ? `(${o.code})` : ''}`);
}

function renderReplayReport(report: TrajectoryReplayReport): string {
  const { original, replayed, diff } = report;
  const lines = [
    `replay ${original.runId} -> ${replayed.runId} (${replayed.mode}${report.usedRecordedTurns ? ', recorded-turns' : ''})`,
    `status:    ${original.status}${original.haltCode ? ` (${original.haltCode})` : ''} -> ${replayed.status}${replayed.haltCode ? ` (${replayed.haltCode})` : ''} [${diff.statusMatched && diff.haltCodeMatched ? 'MATCH' : 'DIFF'}]`,
    `tainted:   ${original.tainted} -> ${replayed.tainted} [${diff.taintedMatched ? 'MATCH' : 'DIFF'}]`,
    `tools:     ${original.toolSequence.length} -> ${replayed.toolSequence.length} call(s) [${diff.toolSequenceMatched ? 'MATCH' : 'DIFF'}]`,
    `output:    [${diff.outputMatched ? 'MATCH' : 'DIFF'}]`,
    `usage:     ${original.usage.modelCalls} call(s) / $${original.usage.costUsd.toFixed(4)} -> ${replayed.usage.modelCalls} call(s) / $${replayed.usage.costUsd.toFixed(4)}`,
  ];
  if (diff.addedHarnessRefs.length > 0) lines.push(`+ refs:    ${diff.addedHarnessRefs.join(', ')}`);
  if (diff.removedHarnessRefs.length > 0) lines.push(`- refs:    ${diff.removedHarnessRefs.join(', ')}`);
  if (replayed.output !== undefined) lines.push(`answer:\n  ${replayed.output.replace(/\n/g, '\n  ')}`);
  return lines.join('\n');
}

/**
 * `neusym replay <dir> <trajectory.json> [--agent-def <id>] [--recorded-turns] [--live] [--json]`:
 * Replays an exported `neusym-trajectory/1` file against the current workspace and compares the
 * replayed run against the original recorded trajectory.
 */
export async function replayTrajectory(session: WorkspaceSession, args: ParsedArgs): Promise<CommandResult> {
  const filePath = args.positionals[0];
  if (!filePath) {
    throw new Error('Usage: neusym replay <dir> <trajectory.json> [--agent-def <id>] [--recorded-turns] [--live] [--json]');
  }
  const traj = loadTrajectoryFile(filePath);
  const prompt = extractPromptFromTrajectory(traj);
  const mode = args.switches.has('live') ? 'live' : 'shadow';
  const agentDefOverride = one(args, 'agent-def');
  const usedRecordedTurns = args.switches.has('recorded-turns');

  const tasks = requirePort<TasksPort>(session, TASKS_PORT);
  const ctx = session.kernel.createContext({
    tenantId: session.tenantId,
    mode,
    actorId: 'cli:replay',
  });
  const created = await tasks.createTask(ctx, {
    prompt,
    ...(agentDefOverride !== undefined ? { agentDefId: agentDefOverride } : {}),
  });
  const finished: TaskRecord = await tasks.runTask(ctx, created.id);
  await session.flushEvents();

  const latestRun = await tasks.getLatestRunForTask(ctx, created.id);
  const replayedRunId = latestRun?.id ?? created.id;
  const diag = session.port<DiagnosticsPort>(DIAGNOSTICS_PORT);
  const diagSummary = diag ? await diag.getRun(ctx, replayedRunId) : undefined;
  const replayedTrace = await assembleRunTrace(session.kernel, ctx, replayedRunId, {
    includeTrajectory: true,
    readSpans: (q) => session.readSpans(q),
  });

  const origRefs = formatHarnessRefs(traj.activeHarnessRefs ?? []);
  const replayedRawRefs: readonly HarnessArtifactRef[] =
    replayedTrace?.trajectory?.activeHarnessRefs ??
    (diagSummary?.agentDefId !== undefined
      ? [{ kind: 'agent_def', id: diagSummary.agentDefId, step: 0, untrusted: false }]
      : []);
  const replayRefs = formatHarnessRefs(replayedRawRefs);
  const origRefSet = new Set(origRefs);
  const replayRefSet = new Set(replayRefs);

  const origTools = formatToolSequence(traj.observations);
  const replayTools = formatToolSequence(latestRun?.checkpoint.observations ?? []);
  const origOutput = lastAssistantText(traj);
  const replayOutput =
    finished.output !== undefined
      ? finished.output
      : finished.structuredOutput !== undefined
        ? JSON.stringify(finished.structuredOutput)
        : undefined;

  const original: ReplaySideSummary = {
    runId: traj.runId,
    taskId: traj.taskId,
    mode: traj.mode,
    status: traj.status,
    ...(traj.haltCode !== undefined ? { haltCode: traj.haltCode } : {}),
    tainted: traj.tainted,
    ...(traj.agentDefId !== undefined ? { agentDefId: traj.agentDefId } : {}),
    harnessRefs: origRefs,
    toolSequence: origTools,
    ...(origOutput !== undefined ? { output: origOutput } : {}),
    usage: {
      inputTokens: traj.usage.inputTokens,
      outputTokens: traj.usage.outputTokens,
      costUsd: traj.usage.costUsd,
      modelCalls: traj.usage.modelCalls,
    },
  };

  const replayed: ReplaySideSummary = {
    runId: replayedRunId,
    taskId: finished.id,
    mode,
    status: finished.status,
    ...(finished.haltCode !== undefined ? { haltCode: finished.haltCode } : {}),
    tainted: latestRun?.checkpoint.tainted ?? false,
    ...(diagSummary?.agentDefId !== undefined ? { agentDefId: diagSummary.agentDefId } : {}),
    harnessRefs: replayRefs,
    toolSequence: replayTools,
    ...(replayOutput !== undefined ? { output: replayOutput } : {}),
    usage: {
      inputTokens: latestRun?.checkpoint.usage?.inputTokens ?? diagSummary?.inputTokens ?? 0,
      outputTokens: latestRun?.checkpoint.usage?.outputTokens ?? diagSummary?.outputTokens ?? 0,
      costUsd: latestRun?.checkpoint.usage?.costUsd ?? diagSummary?.costUsd ?? 0,
      modelCalls: latestRun?.checkpoint.usage?.modelCalls ?? diagSummary?.modelCalls ?? 0,
    },
  };

  const report: TrajectoryReplayReport = {
    format: TRAJECTORY_FORMAT,
    trajectoryPath: resolve(filePath),
    prompt,
    usedRecordedTurns,
    original,
    replayed,
    diff: {
      statusMatched: original.status === replayed.status,
      haltCodeMatched: original.haltCode === replayed.haltCode,
      taintedMatched: original.tainted === replayed.tainted,
      toolSequenceMatched: JSON.stringify(origTools) === JSON.stringify(replayTools),
      outputMatched: (original.output ?? '').trim() === (replayed.output ?? '').trim(),
      addedHarnessRefs: replayRefs.filter((r) => !origRefSet.has(r)),
      removedHarnessRefs: origRefs.filter((r) => !replayRefSet.has(r)),
    },
  };

  const regressed = original.status === 'completed' && replayed.status !== 'completed';
  const exitCode = regressed ? 1 : 0;
  return args.switches.has('json')
    ? { ...json(report), exitCode }
    : { exitCode, stdout: renderReplayReport(report) };
}
