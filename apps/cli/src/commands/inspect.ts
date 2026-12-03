// The learning loop from the command line: `neusym runs`, `report`, `feedback`, `eval`, `defects`,
// and `simulate`, which tries candidate plans without live effects.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  DEFECT_OWNER_LAYERS,
  DEFECT_SEVERITIES,
  DIAGNOSTICS_PORT,
  FEEDBACK_SOURCES,
  REPORT_GROUPINGS,
  RUN_CATEGORIES,
  RUN_DEFECT_SOURCES,
  type DefectOwnerLayer,
  type DefectSeverity,
  type DiagnosticsPort,
  type FeedbackSource,
  type ReportGrouping,
  type RunCategory,
  type RunDefectSource,
} from '@neusym/contract-diagnostics';
import {
  EVALS_PORT,
  type CreateTrialCaseInput,
  type EvalExpectation,
  type EvalTargetRef,
  type EvalsPort,
} from '@neusym/contract-evals';
import { TOOLS_PORT, type ToolsPort } from '@neusym/contract-tools';
import { readConfigFile } from '@neusym/loader';
import {
  renderCases,
  renderDeliveryFailures,
  renderEvalReport,
  renderReport,
  renderRuns,
  renderSuites,
} from '../render.js';
import type { WorkspaceSession } from '../session.js';
import { type CommandResult, type ParsedArgs, one, all, positiveInt, requirePort, json } from './common.js';

/** `neusym runs <dir> [--run <id>] [--status s] [--category c] [--feedback up|down] [--limit n] [--shadow] [--json]` */
export async function listRuns(session: WorkspaceSession, args: ParsedArgs): Promise<CommandResult> {
  const diagnostics = requirePort<DiagnosticsPort>(session, DIAGNOSTICS_PORT);
  const ctx = session.newContext();
  const runId = one(args, 'run');
  if (runId !== undefined) {
    const summary = await diagnostics.getRun(ctx, runId);
    if (!summary) return { exitCode: 1, stdout: `No recorded run "${runId}".` };
    // The run's spans, also from earlier invocations when the telemetry driver can read them back.
    const spans = await session.readSpans({ runId });
    return json({ summary, feedback: await diagnostics.listFeedback(ctx, runId), spans });
  }
  const category = one(args, 'category');
  if (category !== undefined && !RUN_CATEGORIES.includes(category as RunCategory)) {
    throw new Error(`--category must be one of ${RUN_CATEGORIES.join(', ')}.`);
  }
  const feedback = one(args, 'feedback');
  if (feedback !== undefined && feedback !== 'up' && feedback !== 'down') throw new Error('--feedback must be up or down.');
  const limit = positiveInt(args, 'limit');
  const status = one(args, 'status');
  const runs = await diagnostics.listRuns(ctx, {
    ...(status !== undefined ? { status } : {}),
    ...(category !== undefined ? { category: category as RunCategory } : {}),
    ...(feedback !== undefined ? { feedback } : {}),
    ...(limit !== undefined ? { limit } : {}),
    includeShadow: args.switches.has('shadow'),
  });
  return args.switches.has('json') ? json(runs) : { exitCode: 0, stdout: renderRuns(runs) };
}

/** `neusym report <dir> [--by category|haltCode|tool|refusal|manifest|model|defect] [--release <id>] [--shadow] [--json]` */
export async function report(session: WorkspaceSession, args: ParsedArgs): Promise<CommandResult> {
  const diagnostics = requirePort<DiagnosticsPort>(session, DIAGNOSTICS_PORT);
  const by = one(args, 'by') ?? 'category';
  if (!REPORT_GROUPINGS.includes(by as ReportGrouping)) throw new Error(`--by must be one of ${REPORT_GROUPINGS.join(', ')}.`);
  const releaseId = one(args, 'release');
  const result = await diagnostics.report(session.newContext(), by as ReportGrouping, {
    includeShadow: args.switches.has('shadow'),
    ...(releaseId !== undefined ? { releaseId } : {}),
  });
  return args.switches.has('json') ? json(result) : { exitCode: 0, stdout: renderReport(result) };
}

/** `neusym feedback <dir> (<runId> | --task <taskId>) <up|down> [--comment c] [--correction c] [--label l]...` */
export async function feedback(session: WorkspaceSession, args: ParsedArgs): Promise<CommandResult> {
  const diagnostics = requirePort<DiagnosticsPort>(session, DIAGNOSTICS_PORT);
  const taskId = one(args, 'task');
  const [first, second] = args.positionals;
  const runId = taskId === undefined ? first : undefined;
  const rating = taskId === undefined ? second : first;
  if (rating !== 'up' && rating !== 'down') throw new Error('Rate a run "up" or "down".');
  if (runId === undefined && taskId === undefined) throw new Error('Name the run to rate, or --task <taskId>.');
  const comment = one(args, 'comment');
  const correction = one(args, 'correction');
  const source = one(args, 'source') ?? 'person';
  if (!FEEDBACK_SOURCES.includes(source as FeedbackSource)) throw new Error(`--source must be one of ${FEEDBACK_SOURCES.join(', ')}.`);
  // The feedback lands in the rated run's session (diagnostics takes it from the run).
  const ctx = session.newContext();
  const record = await diagnostics.recordFeedback(ctx, {
    ...(runId !== undefined ? { runId } : {}),
    ...(taskId !== undefined ? { taskId } : {}),
    rating,
    ...(comment !== undefined ? { comment } : {}),
    ...(correction !== undefined ? { correction } : {}),
    labels: all(args, 'label'),
    source: source as FeedbackSource,
  });
  // Waiting for the event's delivery lets an auto-capturing evals kit turn the rated run into a case first.
  const delivery = await session.flushEvents();
  const captured: string[] = [];
  const evals = session.port<EvalsPort>(EVALS_PORT);
  for (const suite of evals ? await evals.listSuites(ctx) : []) {
    const cases = await evals!.listCases(ctx, suite.suite);
    if (cases.some((c) => c.source.runId === record.runId)) captured.push(suite.suite);
  }
  const deliveryFailures = delivery.failures ?? [];
  if (args.switches.has('json')) return json({ feedback: record, capturedIn: captured, deliveryFailures });
  return {
    exitCode: 0,
    stdout: [
      `feedback ${record.id}: run ${record.runId} rated ${record.rating}` + (captured.length > 0 ? ` · eval case in ${captured.join(', ')}` : ''),
      ...(record.withheld && record.withheld.length > 0
        ? [`not kept: ${record.withheld.join(' and ')} (the run's capture is below content, so no feedback text is stored)`]
        : []),
      ...renderDeliveryFailures(deliveryFailures),
    ].join('\n'),
  };
}

/** `neusym eval capture|run|list <dir> ...` */
export async function evalCommand(session: WorkspaceSession, sub: string | undefined, args: ParsedArgs): Promise<CommandResult> {
  const evals = requirePort<EvalsPort>(session, EVALS_PORT);
  const ctx = session.newContext();
  if (sub === 'capture') {
    const suite = one(args, 'suite');
    const runId = one(args, 'run');
    const taskId = one(args, 'task');
    if (suite === undefined || (runId === undefined && taskId === undefined)) {
      throw new Error('Usage: neusym eval capture <dir> --suite <name> (--run <runId> | --task <taskId>) [--expect-includes text]...');
    }
    const status = one(args, 'expect-status');
    const maxSteps = positiveInt(args, 'max-steps');
    const expect: EvalExpectation = {
      ...(status !== undefined ? { status } : {}),
      ...(all(args, 'expect-includes').length > 0 ? { outputIncludes: all(args, 'expect-includes') } : {}),
      ...(all(args, 'expect-excludes').length > 0 ? { outputExcludes: all(args, 'expect-excludes') } : {}),
      ...(maxSteps !== undefined ? { maxSteps } : {}),
    };
    const name = one(args, 'name');
    const heldOut = args.switches.has('held-out');
    const evalCase = await evals.captureCase(ctx, {
      suite,
      ...(runId !== undefined ? { runId } : {}),
      ...(taskId !== undefined ? { taskId } : {}),
      ...(name !== undefined ? { name } : {}),
      ...(heldOut ? { heldOut: true } : {}),
      ...(Object.keys(expect).length > 0 ? { expect } : {}),
    });
    if (args.switches.has('json')) return json(evalCase);
    return {
      exitCode: 0,
      stdout: `case ${evalCase.id} (#${evalCase.seq} in ${suite}) · ${evalCase.recordedTools.length} recorded tool call(s) · baseline ${evalCase.baselinePassed ? 'passes' : 'fails'}`,
    };
  }
  if (sub === 'prune') {
    const raw = one(args, 'days');
    const days = raw === undefined ? undefined : Number(raw);
    if (days !== undefined && (!Number.isFinite(days) || days < 0)) throw new Error(`--days must be a non-negative number, got "${raw}".`);
    const result = await evals.pruneRecordings(ctx, days !== undefined ? { olderThanDays: days } : {});
    if (args.switches.has('json')) return json(result);
    return {
      exitCode: 0,
      stdout: `pruned ${result.removed} tool recording(s) last written before ${result.before} · kept ${result.kept}`,
    };
  }
  if (sub === 'run') {
    const suite = args.positionals[0];
    if (suite === undefined) throw new Error('Usage: neusym eval run <dir> <suite> [--repeats k] [--agent-def id]');
    const repeats = positiveInt(args, 'repeats');
    const agentDefId = one(args, 'agent-def');
    // The replays share one session, so `neusym session` shows the whole eval run.
    const sessionId = one(args, 'session') ?? session.newSessionId();
    const runCtx = session.newContext(sessionId !== undefined ? { sessionId } : {});
    const result = await evals.runSuite(runCtx, suite, {
      ...(repeats !== undefined ? { repeats } : {}),
      ...(agentDefId !== undefined ? { agentDefId } : {}),
    });
    const deliveryFailures = (await session.flushEvents()).failures ?? [];
    const exitCode = result.regressed > 0 ? 1 : 0;
    return args.switches.has('json')
      ? { exitCode, stdout: JSON.stringify({ ...result, deliveryFailures }, null, 2) }
      : { exitCode, stdout: [renderEvalReport(result), ...renderDeliveryFailures(deliveryFailures)].join('\n') };
  }
  if (sub === 'configure') {
    if (!evals.configureSuite) throw new Error(`This workspace's ${EVALS_PORT} provider does not support configureSuite.`);
    const [suite, ...extra] = args.positionals;
    if (suite === undefined || extra.length > 0) {
      throw new Error('Usage: neusym eval configure <dir> <suite> [--kind replay|trial] [--held-out] [--lock] [--description text] [--json]');
    }
    const kind = one(args, 'kind');
    if (kind !== undefined && kind !== 'replay' && kind !== 'trial') {
      throw new Error('--kind must be "replay" or "trial".');
    }
    const description = one(args, 'description');
    const configured = await evals.configureSuite(ctx, suite, {
      ...(kind !== undefined ? { kind } : {}),
      ...(args.switches.has('held-out') ? { heldOut: true } : {}),
      ...(args.switches.has('lock') ? { locked: true } : {}),
      ...(description !== undefined ? { description } : {}),
    });
    await session.flushEvents();
    if (args.switches.has('json')) return json(configured);
    return {
      exitCode: 0,
      stdout: `suite ${configured.suite}: kind=${configured.kind} · heldOut=${configured.heldOut} · locked=${configured.locked}`,
    };
  }
  if (sub === 'trial-add') {
    if (!evals.createTrialCase) throw new Error(`This workspace's ${EVALS_PORT} provider does not support trial suites.`);
    const suite = one(args, 'suite');
    if (!suite) {
      throw new Error(
        'Usage: neusym eval trial-add <dir> --suite <name> (--file <case.json|yaml> | --name <name> --prompt <text> --expect-status s|--expect-includes t|--expect-excludes t) [--json]'
      );
    }
    const file = one(args, 'file');
    let caseInput: CreateTrialCaseInput;
    if (file !== undefined) {
      const loaded = readConfigFile<Record<string, unknown>>(resolve(file));
      if (!loaded || typeof loaded !== 'object' || Array.isArray(loaded)) {
        throw new Error('--file must contain a trial case object.');
      }
      caseInput = loaded as unknown as CreateTrialCaseInput;
    } else {
      const name = one(args, 'name')?.trim();
      const prompt = one(args, 'prompt');
      if (!name || prompt === undefined) {
        throw new Error('Pass --file <case.json|yaml> or both --name <name> and --prompt <text>.');
      }
      const status = one(args, 'expect-status');
      const sourceRunId = one(args, 'source-run')?.trim();
      const expect: EvalExpectation = {
        ...(status !== undefined ? { status } : {}),
        ...(all(args, 'expect-includes').length > 0 ? { outputIncludes: all(args, 'expect-includes') } : {}),
        ...(all(args, 'expect-excludes').length > 0 ? { outputExcludes: all(args, 'expect-excludes') } : {}),
      };
      // A case with no expectation would check nothing; trial tasks run under the evals kit's trialRole.
      if (Object.keys(expect).length === 0) {
        throw new Error('Pass at least one of --expect-status, --expect-includes or --expect-excludes (or use --file).');
      }
      caseInput = {
        name,
        input: { prompt },
        check: { expect },
        ...(sourceRunId ? { sourceRunId } : {}),
      };
    }
    const created = await evals.createTrialCase(ctx, suite, caseInput);
    await session.flushEvents();
    if (args.switches.has('json')) return json(created);
    return { exitCode: 0, stdout: `trial case ${created.id} (#${created.seq} in ${suite}) "${created.name}"` };
  }
  if (sub === 'trial-start') {
    if (!evals.startTrialRun) throw new Error(`This workspace's ${EVALS_PORT} provider does not support startTrialRun.`);
    const [suite, ...extra] = args.positionals;
    const costRaw = one(args, 'max-cost');
    if (suite === undefined || extra.length > 0 || costRaw === undefined) {
      throw new Error(
        'Usage: neusym eval trial-start <dir> <suite> --max-cost <usd> [--max-tokens n] [--max-steps n] [--repeats k] [--agent-def id] [--target-kind k --target-id id] [--pair-with id | --pair-with-target-kind k --pair-with-target-id id] [--json]'
      );
    }
    const maxCostUsd = Number(costRaw);
    if (!Number.isFinite(maxCostUsd) || maxCostUsd <= 0) {
      throw new Error(`--max-cost must be a positive number, got "${costRaw}".`);
    }
    const maxTokens = positiveInt(args, 'max-tokens');
    const maxSteps = positiveInt(args, 'max-steps');
    const repeats = positiveInt(args, 'repeats');
    const deadlineMs = positiveInt(args, 'deadline-ms');
    const agentDefId = one(args, 'agent-def')?.trim();
    const pairWith = one(args, 'pair-with')?.trim();
    const parseCliTarget = (kindFlag: string, idFlag: string): EvalTargetRef | undefined => {
      const k = one(args, kindFlag);
      const id = one(args, idFlag)?.trim();
      if (k === undefined && id === undefined) return undefined;
      if (
        k !== 'agent_def' &&
        k !== 'skill' &&
        k !== 'rule_table' &&
        k !== 'model_route' &&
        k !== 'constraint_set'
      ) {
        throw new Error(`--${kindFlag} must be agent_def, skill, rule_table, model_route, or constraint_set.`);
      }
      if (!id) throw new Error(`--${idFlag} is required when --${kindFlag} is set.`);
      return { kind: k, id };
    };
    const target = parseCliTarget('target-kind', 'target-id');
    const pairWithTarget = parseCliTarget('pair-with-target-kind', 'pair-with-target-id');
    const report = await evals.startTrialRun(ctx, suite, {
      limits: {
        maxCostUsd,
        ...(maxTokens !== undefined ? { maxTokens } : {}),
        ...(maxSteps !== undefined ? { maxSteps } : {}),
      },
      ...(repeats !== undefined ? { repeats } : {}),
      ...(deadlineMs !== undefined ? { deadlineMs } : {}),
      ...(agentDefId ? { agentDefId } : {}),
      ...(target !== undefined ? { target } : {}),
      ...(pairWith ? { pairWith } : {}),
      ...(pairWithTarget !== undefined ? { pairWithTarget } : {}),
    });
    await session.flushEvents();
    if (args.switches.has('json')) return json(report);
    return {
      exitCode: 0,
      stdout: `trial run ${report.id} (${report.state ?? 'running'}) in suite ${suite} · cases=${report.cases.length}`,
    };
  }
  if (sub === 'trial-status') {
    const [evalRunId, ...extra] = args.positionals;
    if (evalRunId === undefined || extra.length > 0) {
      throw new Error('Usage: neusym eval trial-status <dir> <evalRunId> [--json]');
    }
    const report = await evals.getReport(ctx, evalRunId);
    if (!report) return { exitCode: 1, stdout: `No eval run "${evalRunId}".` };
    if (args.switches.has('json')) return json(report);
    return { exitCode: 0, stdout: renderEvalReport(report) };
  }
  if (sub === 'trial-cancel') {
    if (!evals.cancelTrialRun) throw new Error(`This workspace's ${EVALS_PORT} provider does not support cancelTrialRun.`);
    const [evalRunId, ...extra] = args.positionals;
    if (evalRunId === undefined || extra.length > 0) {
      throw new Error('Usage: neusym eval trial-cancel <dir> <evalRunId> [--json]');
    }
    const report = await evals.cancelTrialRun(ctx, evalRunId);
    await session.flushEvents();
    if (args.switches.has('json')) return json(report);
    return { exitCode: 0, stdout: `trial run ${report.id}: ${report.state ?? 'cancelled'}` };
  }
  if (sub === 'list') {
    const suite = args.positionals[0];
    if (suite !== undefined) {
      const suites = await evals.listSuites(ctx);
      const found = suites.find((s) => s.suite === suite);
      if (found?.kind === 'trial' && evals.listTrialCases) {
        const trialCases = await evals.listTrialCases(ctx, suite);
        return args.switches.has('json')
          ? json(trialCases)
          : {
              exitCode: 0,
              stdout:
                trialCases.length === 0
                  ? `No trial cases in ${suite}.`
                  : trialCases.map((c) => `${c.id}  #${c.seq}  ${c.name}`).join('\n'),
            };
      }
      const cases = await evals.listCases(ctx, suite);
      return args.switches.has('json') ? json(cases) : { exitCode: 0, stdout: renderCases(cases) };
    }
    const suites = await evals.listSuites(ctx);
    return args.switches.has('json') ? json(suites) : { exitCode: 0, stdout: renderSuites(suites) };
  }
  throw new Error(
    'Usage: neusym eval capture|configure|trial-add|trial-start|trial-status|trial-cancel|run|list|prune <dir> ...'
  );
}

/** `neusym simulate <dir> --file <candidates.json> [--id simId] [--goal goalId] [--goal-revision n] [--as actorId] [--json]` */
export async function simulateCommand(session: WorkspaceSession, args: ParsedArgs): Promise<CommandResult> {
  const usage =
    'Usage: neusym simulate <dir> (--file <candidates.json> [--id simId] [--goal goalId] [--goal-revision n] | --get <simId>) [--as actorId] [--json]';
  const tools = requirePort<ToolsPort>(session, TOOLS_PORT);
  const getId = one(args, 'get');
  const file = one(args, 'file');
  if ((getId === undefined && file === undefined) || (getId !== undefined && file !== undefined)) {
    throw new Error(usage);
  }
  const actorId = one(args, 'as')?.trim();
  const ctx = session.newContext(actorId ? { actorId } : {});

  if (getId !== undefined) {
    if (!tools.getTool('simulation.get_run')) {
      throw new Error('This workspace loads no simulation kit providing tool "simulation.get_run".');
    }
    const res = await tools.invoke(ctx, { toolName: 'simulation.get_run', args: { id: getId } });
    if (res.status !== 'ok') {
      throw new Error(`simulation.get_run failed (${res.status}): ${res.reason ?? 'unknown error'}`);
    }
    const data = res.data as { found?: boolean; simulation?: Record<string, unknown> } | undefined;
    if (!data?.found || !data.simulation) return { exitCode: 1, stdout: `No simulation "${getId}".` };
    return args.switches.has('json')
      ? json(data.simulation)
      : { exitCode: 0, stdout: JSON.stringify(data.simulation, null, 2) };
  }

  if (!tools.getTool('simulation.search_candidates')) {
    throw new Error('This workspace loads no simulation kit providing tool "simulation.search_candidates".');
  }
  const parsed = JSON.parse(readFileSync(resolve(file!), 'utf8')) as unknown;
  let simArgs: Record<string, unknown>;
  if (Array.isArray(parsed)) {
    simArgs = { candidates: parsed };
  } else if (parsed && typeof parsed === 'object' && Array.isArray((parsed as { candidates?: unknown }).candidates)) {
    simArgs = { ...(parsed as Record<string, unknown>) };
  } else {
    throw new Error('--file must contain a JSON array of candidates or an object with a "candidates" array.');
  }
  const id = one(args, 'id');
  const goalId = one(args, 'goal');
  const goalRevision = positiveInt(args, 'goal-revision');
  if (id !== undefined) simArgs.id = id;
  if (goalId !== undefined) simArgs.goalId = goalId;
  if (goalRevision !== undefined) simArgs.goalRevision = goalRevision;

  const res = await tools.invoke(ctx, { toolName: 'simulation.search_candidates', args: simArgs });
  const deliveryFailures = (await session.flushEvents()).failures ?? [];
  if (res.status !== 'ok') {
    throw new Error(`simulation.search_candidates did not complete (${res.status}): ${res.reason ?? 'refused'}`);
  }
  const simulation = (res.data as { simulation?: Record<string, unknown> } | undefined)?.simulation;
  if (args.switches.has('json')) return json({ simulation, deliveryFailures });
  const sim = simulation as
    | {
        id: string;
        recommendedCandidateId?: string;
        reportBlobDigest: string;
        candidates: readonly {
          candidateId: string;
          feasible: boolean;
          score: number;
          deniedCount: number;
          requiresApprovalCount: number;
          dryRunSideEffectCount: number;
        }[];
      }
    | undefined;
  const lines = [
    `simulation ${sim?.id ?? '?'}: recommended=${sim?.recommendedCandidateId ?? 'none'} · digest=${sim?.reportBlobDigest ?? '?'}`,
    ...(sim?.candidates ?? []).map(
      (c) =>
        `  ${c.candidateId}  ${c.feasible ? 'feasible  ' : 'infeasible'}  score=${c.score}  sideEffects=${c.dryRunSideEffectCount}  approvals=${c.requiresApprovalCount}  denied=${c.deniedCount}`
    ),
    ...renderDeliveryFailures(deliveryFailures),
  ];
  return { exitCode: 0, stdout: lines.join('\n') };
}

/** `neusym defects define|tag|list <dir> ...` */
export async function defectsCommand(
  session: WorkspaceSession,
  sub: string | undefined,
  args: ParsedArgs
): Promise<CommandResult> {
  const diagnostics = requirePort<DiagnosticsPort>(session, DIAGNOSTICS_PORT);
  const actorId = one(args, 'as')?.trim();
  const ctx = session.newContext(actorId ? { actorId } : {});
  if (sub === 'define') {
    if (!diagnostics.registerDefectDefinition) {
      throw new Error(`This workspace's ${DIAGNOSTICS_PORT} provider does not support defect definitions.`);
    }
    const [id, ...extra] = args.positionals;
    const title = one(args, 'title')?.trim();
    const severity = one(args, 'severity');
    if (!id || extra.length > 0 || !title || !severity || !DEFECT_SEVERITIES.includes(severity as DefectSeverity)) {
      throw new Error(
        `Usage: neusym defects define <dir> <defectId> --title <text> --severity ${DEFECT_SEVERITIES.join('|')} [--remediation-target t] [--description text] [--as actorId] [--json]`
      );
    }
    const ownerLayer = one(args, 'owner-layer')?.trim();
    if (ownerLayer !== undefined && !DEFECT_OWNER_LAYERS.includes(ownerLayer as DefectOwnerLayer)) {
      throw new Error(`--owner-layer must be one of ${DEFECT_OWNER_LAYERS.join(', ')}.`);
    }
    const remediationTarget = one(args, 'remediation-target')?.trim();
    const description = one(args, 'description');
    const definition = await diagnostics.registerDefectDefinition(ctx, {
      id,
      title,
      severity: severity as DefectSeverity,
      ...(ownerLayer !== undefined ? { ownerLayer: ownerLayer as DefectOwnerLayer } : {}),
      ...(remediationTarget ? { remediationTarget } : {}),
      ...(description !== undefined ? { description } : {}),
    });
    await session.flushEvents();
    if (args.switches.has('json')) return json(definition);
    return { exitCode: 0, stdout: `defect ${definition.id} [${definition.severity}] "${definition.title}"` };
  }
  if (sub === 'tag') {
    if (!diagnostics.tagRunDefect) {
      throw new Error(`This workspace's ${DIAGNOSTICS_PORT} provider does not support run defects.`);
    }
    const [runId, defectId, ...extra] = args.positionals;
    if (!runId || !defectId || extra.length > 0) {
      throw new Error(
        'Usage: neusym defects tag <dir> <runId> <defectId> [--source validator|verifier|tool|person] [--summary text] [--evidence id] [--dedupe-key k] [--as actorId] [--json]'
      );
    }
    const source = one(args, 'source') ?? 'person';
    if (!RUN_DEFECT_SOURCES.includes(source as RunDefectSource)) {
      throw new Error(`--source must be one of ${RUN_DEFECT_SOURCES.join(', ')}.`);
    }
    const summary = one(args, 'summary');
    const evidenceArtifactId = one(args, 'evidence')?.trim();
    const dedupeKey = one(args, 'dedupe-key')?.trim();
    const record = await diagnostics.tagRunDefect(ctx, {
      runId,
      defectId,
      source: source as RunDefectSource,
      ...(summary !== undefined ? { summary } : {}),
      ...(evidenceArtifactId ? { evidenceArtifactId } : {}),
      ...(dedupeKey ? { dedupeKey } : {}),
    });
    await session.flushEvents();
    if (args.switches.has('json')) return json(record);
    return { exitCode: 0, stdout: `defect tag ${record.id}: run=${record.runId} defect=${record.defectId} (${record.source})` };
  }
  if (sub === 'list') {
    if (args.switches.has('definitions')) {
      if (!diagnostics.listDefectDefinitions) {
        throw new Error(`This workspace's ${DIAGNOSTICS_PORT} provider does not support defect definitions.`);
      }
      const defs = await diagnostics.listDefectDefinitions(ctx);
      if (args.switches.has('json')) return json(defs);
      return {
        exitCode: 0,
        stdout: defs.length === 0 ? 'No defect definitions.' : defs.map((d) => `${d.id}  [${d.severity}]  ${d.title}`).join('\n'),
      };
    }
    if (!diagnostics.listRunDefects) {
      throw new Error(`This workspace's ${DIAGNOSTICS_PORT} provider does not support run defects.`);
    }
    const runId = one(args, 'run')?.trim();
    const defectId = one(args, 'defect')?.trim();
    const limit = positiveInt(args, 'limit');
    const list = await diagnostics.listRunDefects(ctx, {
      ...(runId ? { runId } : {}),
      ...(defectId ? { defectId } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    if (args.switches.has('json')) return json(list);
    return {
      exitCode: 0,
      stdout:
        list.length === 0
          ? 'No run defects recorded.'
          : list.map((r) => `${r.id}  run=${r.runId}  defect=${r.defectId}  source=${r.source}`).join('\n'),
    };
  }
  throw new Error('Usage: neusym defects define|tag|list <dir> ...');
}
