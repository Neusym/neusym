import assert from 'node:assert/strict';
import {
  EVENT_GUARD_REFUSED,
  type CaptureLevel,
  type EventContract,
  type GuardRefusedPayload,
  type PortContract,
  type RuntimeContext,
} from '@neusym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const DIAGNOSTICS_PORT = 'diagnostics@1' as const;

export const DIAGNOSTICS_CONTRACT: PortContract = {
  port: DIAGNOSTICS_PORT,
  kind: 'kit',
  capabilities: contractJson.capabilities,
  description: contractJson.description,
};

export const EVENT_FEEDBACK_RECORDED = 'feedback.recorded' as const;
export const EVENT_DEFECT_TAGGED = 'defect.tagged' as const;
export const EVENT_DEFECT_RECORDED = 'defect.recorded' as const;
export const EVENT_RUN_RECOVERED = 'run.recovered' as const;
export const CODE_DEFECT_NOT_DEFINED = 'DEFECT_NOT_DEFINED' as const;

export type DefectSignalTier = 'deterministic' | 'heuristic' | 'verified';
export const DEFECT_SIGNAL_TIERS: readonly DefectSignalTier[] = ['deterministic', 'heuristic', 'verified'];

export interface DefectTaggedPayload {
  readonly recordId: string;
  readonly defectId: string;
  readonly runId: string;
  readonly taskId?: string;
  readonly severity: DefectSeverity;
  readonly ownerLayer?: DefectOwnerLayer;
  readonly source: RunDefectSource;
}

export interface DefectRecordedPayload extends DefectTaggedPayload {
  readonly synthesized?: boolean;
  readonly signalTier?: DefectSignalTier;
}

export interface RunRecoveredPayload {
  readonly runId: string;
  readonly taskId?: string;
  readonly agentDefId?: string;
  readonly failedTools: readonly string[];
  /** Closed tool error/outcome codes observed before recovery (no free text). */
  readonly failedCodes?: readonly string[];
  /** Tools that failed at least once and subsequently succeeded in the same run. */
  readonly recoveredTools?: readonly string[];
  readonly refusalCodes: readonly string[];
  readonly steps: number;
  readonly costUsd: number;
}

export interface AutoDefectRulesConfig {
  readonly enabled?: boolean;
  readonly haltCodes?: readonly string[];
  readonly guardRefusalThreshold?: number;
  readonly toolFailureThreshold?: number;
  readonly modelErrorThreshold?: number;
  readonly onMcpSchemaDrift?: boolean;
  readonly onPlanStepFailed?: boolean;
  readonly onBudgetExceeded?: boolean;
  readonly onReviewRejected?: boolean;
  readonly onSagaCompensationFailed?: boolean;
  readonly emitRecoveredRuns?: boolean;
}

/** The events this contract owns. */
export const DIAGNOSTICS_EVENTS: readonly EventContract[] = contractJson.events as readonly EventContract[];

export type DefectSeverity = 'low' | 'medium' | 'high' | 'critical';
export const DEFECT_SEVERITIES: readonly DefectSeverity[] = ['low', 'medium', 'high', 'critical'];

export type DefectOwnerLayer =
  | 'harness_tool'
  | 'harness_memory'
  | 'loop_check'
  | 'graph_split'
  | 'policy_rule'
  | 'model_route'
  | 'prompt';

export const DEFECT_OWNER_LAYERS: readonly DefectOwnerLayer[] = [
  'harness_tool',
  'harness_memory',
  'loop_check',
  'graph_split',
  'policy_rule',
  'model_route',
  'prompt',
];

export type RunDefectSource = 'validator' | 'verifier' | 'tool' | 'person';
export const RUN_DEFECT_SOURCES: readonly RunDefectSource[] = ['validator', 'verifier', 'tool', 'person'];

export interface DefectDefinition {
  readonly id: string;
  readonly title: string;
  readonly severity: DefectSeverity;
  readonly ownerLayer?: DefectOwnerLayer;
  readonly remediationTarget?: string;
  readonly description?: string;
  readonly createdAt: string;
  readonly createdBy?: string;
}

export type RegisterDefectDefinitionInput = Omit<DefectDefinition, 'createdAt' | 'createdBy'>;

export interface RunDefectRecord {
  readonly id: string;
  readonly runId: string;
  readonly taskId?: string;
  readonly defectId: string;
  readonly source: RunDefectSource;
  /**
   * True for a tag an automatic rule (`autoDefectRules`) made rather than an explicit `tagRunDefect`
   * call. Inspect `signalTier` to distinguish deterministic platform-fact defects (`'deterministic'`)
   * from heuristic or untrusted self-reported signals (`'heuristic'`).
   */
  readonly synthesized?: boolean;
  /**
   * Provenance tier of the defect signal: `'verified'` for explicit verifier/validator/person tags,
   * `'deterministic'` for unforgeable kernel/platform facts with closed code/count summaries, and
   * `'heuristic'` for unverified or untrusted self-reported signals.
   */
  readonly signalTier?: DefectSignalTier;
  readonly summary?: string;
  readonly evidenceArtifactId?: string;
  readonly manifestId?: string;
  readonly agentDefId?: string;
  readonly releaseId?: string;
  readonly createdAt: string;
  readonly createdBy?: string;
}

export interface TagRunDefectInput {
  readonly runId: string;
  readonly defectId: string;
  readonly source: RunDefectSource;
  readonly signalTier?: DefectSignalTier;
  readonly summary?: string;
  readonly evidenceArtifactId?: string;
  readonly dedupeKey?: string;
}

export interface ListRunDefectsFilter {
  readonly runId?: string;
  readonly defectId?: string;
  readonly limit?: number;
  readonly afterId?: string;
}

/** Who rated a run: a person, or an automated scorer (a rule or a model judging the answer). */
export type FeedbackSource = 'person' | 'scorer';

export const FEEDBACK_SOURCES: readonly FeedbackSource[] = ['person', 'scorer'];

export interface FeedbackRecordedPayload {
  readonly feedbackId: string;
  readonly runId: string;
  readonly taskId?: string;
  readonly rating: 'up' | 'down';
  readonly labels: readonly string[];
  /** Whether the feedback carries a corrected answer. */
  readonly hasCorrection: boolean;
  /** Absent on feedback recorded before sources existed (a person). */
  readonly source?: FeedbackSource;
}

/**
 * Why a run ended the way it did. `ok` is a completed answer; `in_progress` a run still going with
 * no failure seen. Every other category is a failure.
 */
export type RunCategory =
  | 'ok'
  | 'in_progress'
  /** A model call threw (rate limit, server error, timeout); the run is interrupted and resumable. */
  | 'model_error'
  /** The model stopped at its token limit. */
  | 'model_truncated'
  | 'empty_output'
  /** Structured output never matched the task's schema. */
  | 'output_schema'
  | 'loop'
  | 'max_steps'
  /** A budget limit (steps, tokens, cost, actions) stopped the run. */
  | 'budget'
  /** The tenant's kill switch stopped the run. */
  | 'kill_switch'
  /** Another step guard refused a step (for example release compatibility or plan progress). */
  | 'step_refused'
  /** Output release refused the answer: secret leak, taint, tenant data loss. */
  | 'output_blocked'
  /** Completion checks or guards refused the answer (for example uncited evidence). */
  | 'completion_refused'
  | 'other';

export const RUN_CATEGORIES: readonly RunCategory[] = [
  'ok',
  'in_progress',
  'model_error',
  'model_truncated',
  'empty_output',
  'output_schema',
  'loop',
  'max_steps',
  'budget',
  'kill_switch',
  'step_refused',
  'output_blocked',
  'completion_refused',
  'other',
];

/** Whether a category counts as a failed run. */
export function isFailedCategory(category: RunCategory): boolean {
  return category !== 'ok' && category !== 'in_progress';
}

/** Calls of one tool in one run. `outcomes` counts each non-ok result by its code (or status). */
export interface ToolStats {
  calls: number;
  failed: number;
  outcomes: Record<string, number>;
}

/** Guard refusals in one run at one point by one decider, from the kernel's `guard.refused`. */
export interface RefusalStats {
  point: string;
  /** `kit:stage`, the authority kit that did not allow, or `kernel`. */
  decidedBy: string;
  count: number;
  /** The same refusals by code. */
  codes: Record<string, number>;
}

export interface RunSummary {
  runId: string;
  taskId?: string;
  traceId: string;
  /** `live`, or `shadow` / `simulation` for replays and dry runs (left out of reports by default). */
  mode: string;
  /** The task status last seen for this run. */
  status: string;
  haltCode?: string;
  category: RunCategory;
  /** The run manifest the run's model calls ran under (same id = same setup). */
  manifestId?: string;
  /** The agent definition the run's model calls ran under, when known. */
  agentDefId?: string;
  /** The release id the run's model calls ran under, when known. */
  releaseId?: string;
  modelIds: string[];
  /** Model steps taken (highest step seen + 1). */
  steps: number;
  modelCalls: number;
  modelErrors: number;
  lastModelError?: { code: string; message?: string; step?: number };
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  modelMs: number;
  toolCalls: number;
  toolFailures: number;
  tools: Record<string, ToolStats>;
  /** Guard refusals (`deny` or `require_approval`) at every point in the run, from the kernel's `guard.refused`. */
  refusals: number;
  /** The same refusals by point and decider, keyed `<point> <decidedBy>`. */
  refusedBy: Record<string, RefusalStats>;
  feedback: { up: number; down: number; last?: 'up' | 'down' };
  /** The session the run belongs to, when it has one. */
  sessionId?: string;
  /** Set when the run belonged to a live sandbox evaluation trial (`evals@1`); hidden from default views. */
  evalRunId?: string;
  /**
   * The lowest capture any of the run's events carried, when below `content`. At `metadata`, no
   * content (such as model error messages or feedback text) is kept for the run.
   */
  capture?: CaptureLevel;
  firstEventAt: string;
  lastEventAt: string;
}

/**
 * Everything one session did, from its first event to its last: admissions (accepted and refused),
 * tasks and their runs, model and tool use (including tool calls and refusals outside any run), and
 * feedback. Built from the same events as run summaries, for live work only (replays show in the
 * session's event timeline, not here).
 */
export interface SessionSummary {
  sessionId: string;
  /** Requests or jobs (traces) the session made, and the first ones seen (at most 100). */
  traces: number;
  traceIds: string[];
  /** Actors the session's work was done for. */
  actorIds: string[];
  admissions: {
    accepted: number;
    rejected: number;
    /** Refused admissions by code. */
    rejectedCodes: Record<string, number>;
  };
  /** Tasks created in the session, and the first ones seen (at most 100). */
  tasks: number;
  taskIds: string[];
  /** Runs of those tasks, and the first ones seen (at most 100). */
  runs: number;
  runIds: string[];
  /** Tasks that ended, by final status (`completed`, `failed`, `halted`, `blocked_output`). */
  outcomes: Record<string, number>;
  modelCalls: number;
  modelErrors: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  toolCalls: number;
  toolFailures: number;
  /** Tool calls made outside any run (direct invocations). */
  toolCallsOutsideRuns: number;
  /** Guard refusals at every point, and those outside any run (admissions, direct tool calls). */
  refusals: number;
  refusalsOutsideRuns: number;
  feedback: { up: number; down: number };
  /** The lowest capture the session's events carried, when below `content`. */
  capture?: CaptureLevel;
  firstEventAt: string;
  lastEventAt: string;
}

export interface SessionFilter {
  /** Most recent first; default 50. */
  limit?: number;
}

export interface RunFilter {
  status?: string;
  category?: RunCategory;
  manifestId?: string;
  /** Only runs whose last feedback was this rating. */
  feedback?: 'up' | 'down';
  /** Include shadow and simulation runs (default: live runs only). */
  includeShadow?: boolean;
  /** Include live sandbox evaluation trial runs (default: false). */
  includeTrials?: boolean;
  /** Most recent first; default 50. */
  limit?: number;
}

export type ReportGrouping =
  | 'category'
  | 'haltCode'
  | 'tool'
  | 'refusal'
  | 'manifest'
  | 'model'
  | 'defect'
  | 'capability_gap';

export const REPORT_GROUPINGS: readonly ReportGrouping[] = [
  'category',
  'haltCode',
  'tool',
  'refusal',
  'manifest',
  'model',
  'defect',
  'capability_gap',
];

/**
 * One group in a report. For `tool`, `total` and `failed` count calls. For `refusal` (one row per
 * point and decider, keyed `<point> <decidedBy>`), `total` counts refusals and `failed` those in runs
 * that failed. For every other grouping they count runs. `codes` counts what went wrong in the group
 * (halt codes, categories, tool codes or refusal codes).
 */
export interface ReportRow {
  key: string;
  total: number;
  failed: number;
  failureRate: number;
  costUsd: number;
  codes: Record<string, number>;
  exampleRunIds: string[];
}

export interface FailureReport {
  groupBy: ReportGrouping;
  runs: number;
  failedRuns: number;
  /** Most failures first. */
  rows: ReportRow[];
  /**
   * Set when the report counted only the newest rows a provider reads for it (the `defect` grouping
   * reads a bounded number of the newest tags): older rows exist that are not counted.
   */
  truncated?: boolean;
}

export interface FeedbackInput {
  /** The run rated; or give `taskId` to rate the task's latest run. */
  runId?: string;
  taskId?: string;
  rating: 'up' | 'down';
  comment?: string;
  /** The answer the run should have given. */
  correction?: string;
  labels?: readonly string[];
  /** Default `person`. */
  source?: FeedbackSource;
  /**
   * Makes recording idempotent: one record per run and key, however often or concurrently it is
   * recorded; a repeat returns the first record (review #94).
   */
  dedupeKey?: string;
}

export interface FeedbackRecord {
  id: string;
  runId: string;
  taskId?: string;
  /** The rated run's session, when it has one. */
  sessionId?: string;
  rating: 'up' | 'down';
  comment?: string;
  correction?: string;
  /**
   * Text given but not kept, because the rated run (or the context recording the feedback) may not
   * keep content: its capture is below `content`.
   */
  withheld?: ('comment' | 'correction')[];
  labels: string[];
  /** Absent on feedback recorded before sources existed (a person). */
  source?: FeedbackSource;
  actorId?: string;
  createdAt: string;
}

export interface ReportOptions {
  includeShadow?: boolean;
  /** Include live sandbox evaluation trial runs (default: false). */
  includeTrials?: boolean;
  /** Optional release filter (counts only runs and defect tags belonging to this release). */
  releaseId?: string;
}

export interface PruneFeedbackOptions {
  /** Delete feedback records created more than this many days ago. */
  olderThanDays?: number;
  /** Delete feedback records created strictly before this ISO-8601 timestamp (`createdAt < beforeIso`). */
  beforeIso?: string;
}

export interface PruneFeedbackResult {
  /** Cutoff timestamp used (`createdAt < before`). */
  readonly before: string;
  /** Feedback records deleted for this tenant. */
  readonly removed: number;
  /** Feedback records kept for this tenant. */
  readonly kept: number;
}

export interface DiagnosticsPort {
  getRun(ctx: RuntimeContext, runId: string): Promise<RunSummary | undefined>;
  listRuns(ctx: RuntimeContext, filter?: RunFilter): Promise<readonly RunSummary[]>;
  report(ctx: RuntimeContext, groupBy: ReportGrouping, options?: ReportOptions): Promise<FailureReport>;
  /**
   * Records a rating on a recorded run and publishes `feedback.recorded` in the run's session.
   * Comment and correction are redacted when `secrets@1` is bound, and not kept at all (listed in
   * `withheld`) when the run or the recording context captures below `content`. Throws when the run
   * (or the task's run) is unknown.
   */
  recordFeedback(ctx: RuntimeContext, input: FeedbackInput): Promise<FeedbackRecord>;
  listFeedback(ctx: RuntimeContext, runId: string): Promise<readonly FeedbackRecord[]>;
  getSession(ctx: RuntimeContext, sessionId: string): Promise<SessionSummary | undefined>;
  listSessions(ctx: RuntimeContext, filter?: SessionFilter): Promise<readonly SessionSummary[]>;
  /**
   * Deletes old feedback records for this tenant while leaving run summaries, session summaries,
   * and aggregate feedback counts intact.
   */
  pruneFeedback?(ctx: RuntimeContext, options: PruneFeedbackOptions): Promise<PruneFeedbackResult>;
  registerDefectDefinition?(ctx: RuntimeContext, input: RegisterDefectDefinitionInput): Promise<DefectDefinition>;
  listDefectDefinitions?(ctx: RuntimeContext): Promise<readonly DefectDefinition[]>;
  tagRunDefect?(ctx: RuntimeContext, input: TagRunDefectInput): Promise<RunDefectRecord>;
  /** Newest first; page with `afterId` set to the last record's id. */
  listRunDefects?(ctx: RuntimeContext, filter?: ListRunDefectsFilter): Promise<readonly RunDefectRecord[]>;
}

/** An event the contract suite publishes, as the kit that owns it (or, for `guard.refused`, the kernel) would. */
export interface DiagnosticsTestEvent {
  type: string;
  payload: unknown;
}

export interface DiagnosticsContractFixture {
  diagnostics: DiagnosticsPort;
  ctx: RuntimeContext;
  otherTenantCtx: RuntimeContext;
  /**
   * Commits `events` from `ctx` (so the kernel stamps its run, task, span and mode on them) and
   * delivers them before returning. A kernel event (`guard.refused`) is committed as the kernel
   * commits it: with source `kernel` and the context's run context.
   */
  publish(ctx: RuntimeContext, events: readonly DiagnosticsTestEvent[]): Promise<void>;
  cleanup?: () => Promise<void> | void;
}

export type DiagnosticsContractFixtureBuilder = () =>
  | Promise<DiagnosticsContractFixture>
  | DiagnosticsContractFixture;

export interface DiagnosticsContractCase {
  name: string;
  run(): Promise<void>;
}

const modelCalled = (over: Record<string, unknown> = {}): DiagnosticsTestEvent => ({
  type: 'model.called',
  payload: { modelId: 'm-1', inputTokens: 100, outputTokens: 20, costUsd: 0.01, status: 'ok', step: 0, ...over },
});
const actionCompleted = (toolName: string, status: string, code?: string): DiagnosticsTestEvent => ({
  type: 'action.completed',
  payload: { toolName, effect: 'read', status, ...(code ? { code } : {}) },
});
const guardRefused = (
  point: string,
  code: string,
  decidedBy: string,
  over: Partial<GuardRefusedPayload> = {}
): DiagnosticsTestEvent => ({
  type: EVENT_GUARD_REFUSED,
  payload: { point, decision: 'deny', code, decidedBy, ...over } satisfies GuardRefusedPayload,
});
const taskChanged = (taskId: string, status: string, haltCode?: string): DiagnosticsTestEvent => ({
  type: 'task.changed',
  payload: { taskId, status, ...(haltCode ? { haltCode } : {}) },
});

export function buildDiagnosticsContractCases(
  createFixture: DiagnosticsContractFixtureBuilder
): readonly DiagnosticsContractCase[] {
  const withFixture = async (body: (f: DiagnosticsContractFixture) => Promise<void>): Promise<void> => {
    const fixture = await createFixture();
    try {
      await body(fixture);
    } finally {
      await fixture.cleanup?.();
    }
  };
  const inRun = (ctx: RuntimeContext, runId: string, taskId: string, mode: RuntimeContext['mode'] = 'live') => ({
    ...ctx,
    runId,
    taskId,
    mode,
  });

  return [
    {
      name: 'summarizes a run from its model, tool and task events',
      run: () =>
        withFixture(async ({ diagnostics, ctx, publish }) => {
          const run = inRun(ctx, 'run-a', 'task-a');
          await publish(run, [
            taskChanged('task-a', 'running'),
            modelCalled({ manifestId: 'rm_1', step: 0 }),
            actionCompleted('lookup', 'ok'),
            actionCompleted('lookup', 'denied', 'TAINTED_WRITE_BLOCKED'),
            modelCalled({ manifestId: 'rm_1', step: 1 }),
            taskChanged('task-a', 'completed'),
          ]);
          const s = await diagnostics.getRun(ctx, 'run-a');
          assert.ok(s, 'the run is summarized');
          assert.equal(s.taskId, 'task-a');
          assert.equal(s.status, 'completed');
          assert.equal(s.category, 'ok');
          assert.equal(s.manifestId, 'rm_1');
          assert.deepEqual(s.modelIds, ['m-1']);
          assert.equal(s.steps, 2);
          assert.equal(s.modelCalls, 2);
          assert.equal(s.inputTokens, 200);
          assert.equal(s.toolCalls, 2);
          assert.equal(s.toolFailures, 1);
          assert.deepEqual(s.tools.lookup, { calls: 2, failed: 1, outcomes: { TAINTED_WRITE_BLOCKED: 1 } });
          assert.equal(s.mode, 'live');
        }),
    },
    {
      name: 'classifies failed and interrupted runs and groups them by category, halt code, tool and manifest',
      run: () =>
        withFixture(async ({ diagnostics, ctx, publish }) => {
          await publish(inRun(ctx, 'run-loop', 'task-1'), [
            modelCalled({ manifestId: 'rm_A' }),
            actionCompleted('search', 'quarantined', 'STALE_CONNECTOR_PAYLOAD'),
            taskChanged('task-1', 'halted', 'LOOP_DETECTED'),
          ]);
          await publish(inRun(ctx, 'run-ok', 'task-2'), [
            modelCalled({ manifestId: 'rm_B' }),
            taskChanged('task-2', 'completed'),
          ]);
          await publish(inRun(ctx, 'run-429', 'task-3'), [
            taskChanged('task-3', 'running'),
            modelCalled({ manifestId: 'rm_A', status: 'error', errorCode: 'MODEL_CALL_FAILED', inputTokens: 0, outputTokens: 0, costUsd: 0 }),
          ]);

          assert.equal((await diagnostics.getRun(ctx, 'run-loop'))?.category, 'loop');
          const interrupted = await diagnostics.getRun(ctx, 'run-429');
          assert.equal(interrupted?.category, 'model_error');
          assert.equal(interrupted?.lastModelError?.code, 'MODEL_CALL_FAILED');

          const byCategory = await diagnostics.report(ctx, 'category');
          assert.equal(byCategory.runs, 3);
          assert.equal(byCategory.failedRuns, 2);
          const keys = byCategory.rows.map((r) => r.key).sort();
          assert.deepEqual(keys, ['loop', 'model_error', 'ok']);

          const byHalt = await diagnostics.report(ctx, 'haltCode');
          assert.equal(byHalt.rows.find((r) => r.key === 'LOOP_DETECTED')?.failed, 1);

          const byManifest = await diagnostics.report(ctx, 'manifest');
          const a = byManifest.rows.find((r) => r.key === 'rm_A');
          assert.deepEqual([a?.total, a?.failed, a?.failureRate], [2, 2, 1]);
          assert.deepEqual(byManifest.rows.find((r) => r.key === 'rm_B')?.failed, 0);

          const byTool = await diagnostics.report(ctx, 'tool');
          const search = byTool.rows.find((r) => r.key === 'search');
          assert.deepEqual([search?.total, search?.failed, search?.codes], [1, 1, { STALE_CONNECTOR_PAYLOAD: 1 }]);
          assert.deepEqual(search?.exampleRunIds, ['run-loop']);

          const failedOnly = await diagnostics.listRuns(ctx, { category: 'loop' });
          assert.deepEqual(failedOnly.map((r) => r.runId), ['run-loop']);
        }),
    },
    {
      name: 'tells halts apart by their code: step limit, budget, kill switch, other refused steps',
      run: () =>
        withFixture(async ({ diagnostics, ctx, publish }) => {
          const halts: readonly [string, string][] = [
            ['MAX_STEPS_EXCEEDED', 'max_steps'],
            ['BUDGET_TOKENS_EXCEEDED', 'budget'],
            ['KILL_SWITCH_ACTIVE', 'kill_switch'],
            ['RELEASE_INCOMPATIBLE', 'step_refused'],
          ];
          for (const [i, [code]] of halts.entries()) {
            await publish(inRun(ctx, `run-h${i}`, `task-h${i}`), [taskChanged(`task-h${i}`, 'halted', code)]);
          }
          for (const [i, [, category]] of halts.entries()) {
            assert.equal((await diagnostics.getRun(ctx, `run-h${i}`))?.category, category);
          }
        }),
    },
    {
      name: 'records feedback on a run (by run or task), lists it, and finds runs by their last rating',
      run: () =>
        withFixture(async ({ diagnostics, ctx, publish }) => {
          await publish(inRun(ctx, 'run-f', 'task-f'), [modelCalled(), taskChanged('task-f', 'completed')]);

          const down = await diagnostics.recordFeedback(ctx, {
            taskId: 'task-f',
            rating: 'down',
            comment: 'Wrong item',
            correction: 'Item 2 is healthy.',
            labels: ['wrong-answer', 'wrong-answer'],
          });
          assert.equal(down.runId, 'run-f');
          assert.deepEqual(down.labels, ['wrong-answer']);
          await diagnostics.recordFeedback(ctx, { runId: 'run-f', rating: 'up' });
          await diagnostics.recordFeedback(ctx, { runId: 'run-f', rating: 'down' });

          const summary = await diagnostics.getRun(ctx, 'run-f');
          assert.deepEqual(summary?.feedback, { up: 1, down: 2, last: 'down' });
          assert.equal((await diagnostics.listFeedback(ctx, 'run-f')).length, 3);
          assert.deepEqual((await diagnostics.listRuns(ctx, { feedback: 'down' })).map((r) => r.runId), ['run-f']);
          await assert.rejects(diagnostics.recordFeedback(ctx, { runId: 'no-such-run', rating: 'up' }));
        }),
    },
    {
      name: 'keeps tenants apart and leaves shadow runs out of lists and reports unless asked',
      run: () =>
        withFixture(async ({ diagnostics, ctx, otherTenantCtx, publish }) => {
          await publish(inRun(ctx, 'run-live', 'task-l'), [modelCalled(), taskChanged('task-l', 'completed')]);
          await publish(inRun(ctx, 'run-replay', 'task-r', 'shadow'), [
            modelCalled(),
            taskChanged('task-r', 'failed', 'EMPTY_MODEL_OUTPUT'),
          ]);

          assert.equal((await diagnostics.getRun(ctx, 'run-replay'))?.mode, 'shadow');
          assert.deepEqual((await diagnostics.listRuns(ctx)).map((r) => r.runId), ['run-live']);
          assert.equal((await diagnostics.listRuns(ctx, { includeShadow: true })).length, 2);
          assert.equal((await diagnostics.report(ctx, 'category')).failedRuns, 0);
          assert.equal((await diagnostics.report(ctx, 'category', { includeShadow: true })).failedRuns, 1);

          assert.equal(await diagnostics.getRun(otherTenantCtx, 'run-live'), undefined);
          assert.equal((await diagnostics.listRuns(otherTenantCtx)).length, 0);
          await assert.rejects(diagnostics.recordFeedback(otherTenantCtx, { runId: 'run-live', rating: 'up' }));
        }),
    },
    {
      name: 'counts guard refusals at every point by decider, and reports them by refusal',
      run: () =>
        withFixture(async ({ diagnostics, ctx, publish }) => {
          await publish(inRun(ctx, 'run-r', 'task-r'), [
            taskChanged('task-r', 'running'),
            guardRefused('action.authorize', 'LEVEL_CEILING_DENIED', 'kernel', { toolName: 'move', effect: 'execute' }),
            guardRefused('action.authorize', 'LEVEL_CEILING_DENIED', 'kernel', { toolName: 'move', effect: 'execute' }),
            guardRefused('output.release', 'SECRET_LEAK', 'guard-kit:leak-check'),
            taskChanged('task-r', 'blocked_output', 'SECRET_LEAK'),
          ]);
          await publish(inRun(ctx, 'run-s', 'task-s'), [
            guardRefused('action.authorize', 'APPROVAL_REQUIRED', 'kernel', { decision: 'require_approval' }),
            taskChanged('task-s', 'completed'),
          ]);
          // A refusal outside any run (an admission, say) belongs to no run summary.
          await publish(ctx, [guardRefused('trigger.admit', 'IDENTITY_DENIED', 'guard-kit:identity')]);

          const run = await diagnostics.getRun(ctx, 'run-r');
          assert.equal(run?.refusals, 3);
          assert.deepEqual(run?.refusedBy['action.authorize kernel'], {
            point: 'action.authorize',
            decidedBy: 'kernel',
            count: 2,
            codes: { LEVEL_CEILING_DENIED: 2 },
          });
          assert.equal(run?.refusedBy['output.release guard-kit:leak-check']?.count, 1);
          assert.equal((await diagnostics.getRun(ctx, 'run-s'))?.refusals, 1);

          const report = await diagnostics.report(ctx, 'refusal');
          assert.deepEqual(
            report.rows.map((r) => [r.key, r.total, r.failed]),
            [
              ['action.authorize kernel', 3, 2],
              ['output.release guard-kit:leak-check', 1, 1],
            ]
          );
          assert.deepEqual(report.rows[0]?.codes, { LEVEL_CEILING_DENIED: 2, APPROVAL_REQUIRED: 1 });
          assert.deepEqual([...(report.rows[0]?.exampleRunIds ?? [])].sort(), ['run-r', 'run-s']);
        }),
    },
    {
      name: 'summarizes a session from start to end: admissions, tasks, runs, work outside runs and feedback',
      run: () =>
        withFixture(async ({ diagnostics, ctx, otherTenantCtx, publish }) => {
          const session = { ...ctx, sessionId: 'ses-1' };
          await publish(session, [
            { type: 'intake.accepted', payload: { intakeId: 'in-1', taskId: 'task-1', source: 'cli', eventId: 'e-1' } },
            taskChanged('task-1', 'queued'),
            // A refused admission and a direct tool call: no run, still the session's activity
            { type: 'intake.rejected', payload: { source: 'cli', eventId: 'e-2', code: 'STALE_EVENT' } },
            guardRefused('trigger.admit', 'IDENTITY_DENIED', 'guard-kit:identity'),
            actionCompleted('lookup', 'denied', 'TAINTED_WRITE_BLOCKED'),
          ]);
          await publish(inRun(session, 'run-1', 'task-1'), [
            taskChanged('task-1', 'running'),
            modelCalled({ step: 0 }),
            actionCompleted('lookup', 'ok'),
            guardRefused('action.authorize', 'LEVEL_CEILING_DENIED', 'kernel'),
            modelCalled({ step: 1 }),
            taskChanged('task-1', 'completed'),
          ]);
          // A replay in the same session is left out of its summary
          await publish(inRun(session, 'run-replay', 'task-r', 'shadow'), [modelCalled(), taskChanged('task-r', 'completed')]);
          // Feedback recorded from another context still lands in the rated run's session
          const fb = await diagnostics.recordFeedback(ctx, { runId: 'run-1', rating: 'down', source: 'scorer' });
          assert.equal(fb.sessionId, 'ses-1');
          assert.equal(fb.source, 'scorer');

          assert.equal((await diagnostics.getRun(ctx, 'run-1'))?.sessionId, 'ses-1');
          const s = await diagnostics.getSession(ctx, 'ses-1');
          assert.ok(s, 'the session is summarized');
          assert.deepEqual(s.admissions, { accepted: 1, rejected: 1, rejectedCodes: { STALE_EVENT: 1 } });
          assert.deepEqual([s.tasks, s.taskIds, s.runs, s.runIds], [1, ['task-1'], 1, ['run-1']]);
          assert.deepEqual(s.outcomes, { completed: 1 });
          assert.deepEqual([s.modelCalls, s.inputTokens, s.outputTokens], [2, 200, 40]);
          assert.deepEqual([s.toolCalls, s.toolFailures, s.toolCallsOutsideRuns], [2, 1, 1]);
          assert.deepEqual([s.refusals, s.refusalsOutsideRuns], [2, 1]);
          assert.deepEqual(s.feedback, { up: 0, down: 1 });
          assert.equal(s.traces, 1);
          assert.equal(s.capture, undefined);
          assert.deepEqual((await diagnostics.listSessions(ctx)).map((x) => x.sessionId), ['ses-1']);
          assert.equal(await diagnostics.getSession(otherTenantCtx, 'ses-1'), undefined);
          assert.equal((await diagnostics.listSessions(otherTenantCtx)).length, 0);
        }),
    },
    {
      name: 'keeps no content for work captured at metadata, and nothing for work captured at none',
      run: () =>
        withFixture(async ({ diagnostics, ctx, publish }) => {
          const metadata = { ...ctx, sessionId: 'ses-m', capture: 'metadata' as const };
          await publish(inRun(metadata, 'run-m', 'task-m'), [
            taskChanged('task-m', 'running'),
            modelCalled({ status: 'error', errorCode: 'MODEL_CALL_FAILED', errorMessage: 'upstream said private words', inputTokens: 0, outputTokens: 0, costUsd: 0 }),
          ]);
          const run = await diagnostics.getRun(ctx, 'run-m');
          assert.equal(run?.capture, 'metadata');
          assert.deepEqual(run?.lastModelError, { code: 'MODEL_CALL_FAILED', step: 0 });
          assert.equal((await diagnostics.getSession(ctx, 'ses-m'))?.capture, 'metadata');

          // Feedback on it keeps the rating and labels, not the text
          const fb = await diagnostics.recordFeedback(ctx, {
            runId: 'run-m',
            rating: 'down',
            comment: 'private words',
            correction: 'private words',
            labels: ['wrong'],
          });
          assert.deepEqual([fb.comment, fb.correction, fb.withheld, fb.labels], [undefined, undefined, ['comment', 'correction'], ['wrong']]);
          assert.deepEqual((await diagnostics.listFeedback(ctx, 'run-m')).map((f) => f.comment), [undefined]);

          // At `none` nothing is summarized: no run, no session
          const none = { ...ctx, sessionId: 'ses-n', capture: 'none' as const };
          await publish(inRun(none, 'run-n', 'task-n'), [taskChanged('task-n', 'running'), modelCalled(), taskChanged('task-n', 'completed')]);
          assert.equal(await diagnostics.getRun(ctx, 'run-n'), undefined);
          assert.equal(await diagnostics.getSession(ctx, 'ses-n'), undefined);
        }),
    },
  ];
}
