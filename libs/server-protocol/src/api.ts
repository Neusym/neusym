/**
 * The rows and views the neusym-server HTTP API returns, as its clients read them: each one names
 * the fields a client uses, and every field is one the server sends under that name.
 */

export interface TaskRow {
  readonly id: string;
  readonly status: string;
  readonly prompt: string;
  readonly activeRunId?: string;
  readonly agentDefId?: string;
  readonly scopeId?: string;
  readonly workerRole?: string;
  readonly goalId?: string;
  readonly output?: string;
  readonly haltReason?: string;
  readonly haltCode?: string;
  /** The agent's last answer when it was refused as the task's completion: to read, never the result. */
  readonly refusedAnswer?: { readonly output?: string; readonly structuredOutput?: unknown; readonly code: string; readonly reason: string; readonly at: string };
  readonly waitingFor?: { readonly kind: string; readonly ref: string };
  readonly procedureInput?: Readonly<Record<string, unknown>>;
  readonly createdAt?: string;
  readonly updatedAt?: string;
}

/** `GET /approvals/:id/target-state`: the target's current state, its hash, and whether it changed. */
export interface TargetStateView {
  readonly state: unknown;
  readonly hash: string;
  readonly changed: boolean;
}

export interface ApprovalRow {
  readonly id: string;
  readonly status: string;
  readonly toolName: string;
  readonly args?: Readonly<Record<string, unknown>>;
  readonly taskId?: string;
  readonly reason?: string;
  readonly targetStateHash?: string;
  readonly requiredApprovers?: number;
  readonly createdAt?: string;
}

export interface OperationRow {
  readonly opKey: string;
  readonly status: string;
  readonly toolName: string;
  readonly taskId?: string;
  readonly errorMessage?: string;
  readonly createdAt?: string;
}

export interface ReleaseRow {
  readonly id: string;
  readonly name: string;
  readonly version: number;
  readonly state: string;
  readonly canary?: {
    readonly currentStagePercent?: number;
    readonly stageSamples?: number;
    readonly stageFailures?: number;
  };
  readonly updatedAt?: string;
}

export interface AgentDefRow {
  readonly id: string;
  readonly name: string;
  readonly version: number;
  readonly instructions: string;
  readonly toolAllowlist?: readonly string[];
  readonly maxSteps?: number;
  readonly createdAt?: string;
}

/** The agent definition a new task of that name runs: which one and version, and since when. */
export interface ActiveAgentDefView {
  readonly name: string;
  readonly agentDefId: string;
  readonly version: number;
  readonly releaseId?: string;
  readonly activatedAt: string;
}

export interface ActivityRow {
  readonly taskId: string;
  readonly status: string;
  readonly occurredAt: string;
}

export interface SnapshotView {
  readonly generatedAt?: string;
  readonly counts?: Readonly<Record<string, number>>;
  readonly recentActivity?: readonly ActivityRow[];
  readonly audit?: { readonly entryCount: number; readonly verified: boolean; readonly chainValid?: boolean };
}

export interface LedgerView {
  readonly scopeId: string;
  readonly limits: {
    readonly maxCostUsd?: number;
    readonly maxTokens?: number;
    readonly maxSteps?: number;
    readonly maxActions?: number;
  };
  readonly usedSteps: number;
  readonly usedActions: number;
  readonly usedTokens: number;
  readonly usedCostUsd: number;
}

export interface TaskTreeNode {
  readonly taskId: string;
  readonly parentTaskId?: string;
  readonly depth: number;
  readonly status: string;
  readonly haltCode?: string;
  readonly workerRole?: string;
  readonly agentDefId?: string;
  readonly createdAt?: string;
  readonly updatedAt?: string;
}

export interface TaskTreeView {
  readonly rootTaskId: string;
  /** Breadth-first from the root. */
  readonly nodes: readonly TaskTreeNode[];
  readonly truncated: boolean;
}

/**
 * One `data:` frame of `GET /events/stream`. The payload holds only the fields the server lets
 * through for the event's type, and only their string, number and boolean values.
 */
export interface StreamEvent {
  readonly seq: number;
  readonly id?: string;
  readonly type: string;
  readonly source?: string;
  readonly occurredAt: string;
  readonly taskId?: string;
  readonly runId?: string;
  readonly actorId?: string;
  readonly sessionId?: string;
  readonly payload?: Readonly<Record<string, string | number | boolean>>;
}

/** The body of every refused request: `{ "error": "<CODE>", "message": "..." }`. */
export interface ErrorBody {
  readonly error: string;
  readonly message: string;
}

/** `GET /tasks`. */
export interface TaskListResponse {
  readonly tasks: readonly TaskRow[];
}

/** `POST /tasks` (201). `sessionId` is set when the task opened a session. */
export interface TaskCreatedResponse {
  readonly task: TaskRow;
  readonly sessionId?: string;
}

/** `POST /tasks/:id/run` and `POST /tasks/:id/cancel`. */
export interface TaskResponse {
  readonly task: TaskRow;
}

/**
 * `POST /signals/resolve`: the `external.*` signal published (`duplicate: false`), or found already
 * resolved under the same resolution id (`duplicate: true`, nothing published again).
 */
export interface SignalResolvedResponse {
  readonly kind: string;
  readonly ref: string;
  readonly resolutionId: string;
  readonly taskId?: string;
  readonly duplicate: boolean;
}

/** `GET /approvals`. */
export interface ApprovalListResponse {
  readonly approvals: readonly ApprovalRow[];
}

/**
 * `GET /approvals/:id/target-state`. `expectedHash` is `null` for an approval bound to no state;
 * `targetState` is `null` when the tool reads no state for the call.
 */
export interface TargetStateResponse {
  readonly approvalId: string;
  readonly toolName: string;
  readonly expectedHash: string | null;
  readonly targetState: TargetStateView | null;
}

/** `GET /operations`. */
export interface OperationListResponse {
  readonly operations: readonly OperationRow[];
}

/** `GET /releases`. */
export interface ReleaseListResponse {
  readonly releases: readonly ReleaseRow[];
}

/** `GET /budget/kill-switch` and `POST /budget/kill-switch`. */
export interface KillSwitchResponse {
  readonly tenantId: string;
  readonly enabled: boolean;
  readonly reason?: string;
}

/** `GET /audit/verify`. */
export interface AuditVerifyResponse {
  readonly auditChainVerified: boolean;
  readonly verification: {
    readonly valid: boolean;
    readonly count: number;
    readonly brokenAtSeq?: number;
    readonly reason?: string;
  };
}

/** `GET /budget/scopes/:scopeId` (404 `BUDGET_SCOPE_NOT_FOUND` when the scope has no ledger). */
export interface LedgerResponse {
  readonly ledger: LedgerView;
}

/** `GET /agent-defs`: every definition, and the one a new task runs (`null` when none is active). */
export interface AgentDefListResponse {
  readonly agentDefs: readonly AgentDefRow[];
  readonly active: ActiveAgentDefView | null;
}

/** `POST /agent-defs` (201). */
export interface AgentDefCreatedResponse {
  readonly agentDef: AgentDefRow;
  readonly active?: ActiveAgentDefView;
}

export interface TraceSpanView {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly name: string;
  readonly startedAt: string;
  readonly durationMs: number;
  readonly status: 'ok' | 'error';
  readonly errorMessage?: string;
  readonly attributes?: Readonly<Record<string, string | number | boolean | readonly string[]>>;
}

export interface TraceSpanTreeNodeView {
  readonly span: TraceSpanView;
  readonly children: readonly TraceSpanTreeNodeView[];
}

export interface TraceArtifactRefView {
  readonly kind: string;
  readonly id: string;
  readonly version?: number;
  readonly step?: number;
  readonly untrusted?: boolean;
}

export interface TraceDefectView {
  readonly id: string;
  readonly defectId: string;
  readonly severity?: string;
  readonly summary?: string;
  readonly source: string;
}

export interface TraceFeedbackView {
  readonly id: string;
  readonly rating: 'up' | 'down';
  readonly comment?: string;
  readonly source?: string;
}

export interface TraceEventRowView {
  readonly seq: number;
  readonly id?: string;
  readonly type: string;
  readonly source: string;
  readonly occurredAt: string;
  readonly causationId?: string;
  readonly taskId?: string;
  readonly runId?: string;
}

export interface RunTraceView {
  readonly tenantId: string;
  readonly runId: string;
  readonly taskId?: string;
  readonly traceId?: string;
  readonly sessionId?: string;
  readonly summary?: {
    readonly status: string;
    readonly haltCode?: string;
    readonly category?: string;
    readonly steps?: number;
    readonly refusals?: number;
    readonly refusalCodes?: Readonly<Record<string, number>>;
    readonly costUsd?: number;
    readonly inputTokens?: number;
    readonly outputTokens?: number;
    readonly durationMs?: number;
  };
  readonly feedback: readonly TraceFeedbackView[];
  readonly defects: readonly TraceDefectView[];
  readonly trajectory?: {
    readonly format?: string;
    readonly mode?: string;
    readonly activeHarnessRefs: readonly TraceArtifactRefView[];
    readonly messages: readonly { readonly role: string; readonly content?: string }[];
    readonly status: string;
    readonly haltCode?: string;
  };
  readonly trajectoryOmittedReason?: string;
  readonly spans: readonly TraceSpanView[];
  readonly spanTree: readonly TraceSpanTreeNodeView[];
  readonly events: readonly TraceEventRowView[];
  readonly audit?: {
    readonly valid: boolean;
    readonly count: number;
    readonly entriesCount: number;
  };
}

/** `GET /diagnostics/runs/:id/trace`. */
export interface RunTraceResponse {
  readonly trace: RunTraceView;
}

/** One harness-refinement refinement record returned by `GET /refinements` and `POST /refinements`. */
export interface RefinementRow {
  readonly id: string;
  readonly scope: 'session' | 'global';
  readonly sessionId?: string;
  readonly layer: string;
  readonly targetKey: string;
  readonly status: string;
  readonly triggerKind: string;
  readonly triggerEvidence: {
    readonly runIds: readonly string[];
    readonly defectIds: readonly string[];
    readonly spanCount?: number;
    readonly reason: string;
  };
  readonly beforeRef?: string;
  readonly afterRef?: string;
  readonly noteId?: string;
  readonly proposalId?: string;
  readonly releaseId?: string;
  readonly memoryClaimId?: string;
  readonly operatorAction?: string;
  readonly revertedBy?: string;
  readonly revertedAt?: string;
  readonly revertReason?: string;
  readonly errorCode?: string;
  readonly errorMessage?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly createdBy?: string;
}

/** `GET /refinements`. */
export interface RefinementsListResponse {
  readonly refinements: readonly RefinementRow[];
}

/** `GET /refinements/:id`, `POST /refinements`, `POST /refinements/:id/rollback`. */
export interface RefinementResponse {
  readonly refinement: RefinementRow;
}

/** One component summary returned by `GET /refinements/components`. */
export interface HarnessComponentRow {
  readonly layer: string;
  readonly id: string;
  readonly name: string;
  readonly version?: number;
  readonly active: boolean;
  readonly scope: 'session' | 'global';
  readonly sessionId?: string;
  readonly summary?: string;
  readonly updatedAt?: string;
}

export interface HarnessComponentsResponse {
  readonly components: readonly HarnessComponentRow[];
}

/** One session prompt note returned by `GET /refinements/notes`. */
export interface PromptNoteRow {
  readonly id: string;
  readonly sessionId: string;
  readonly key: string;
  readonly title: string;
  readonly content: string;
  readonly version: number;
  readonly active: boolean;
  readonly expiresAtMs: number;
  readonly refinementId?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface PromptNotesResponse {
  readonly notes: readonly PromptNoteRow[];
}

export interface PurgeSessionOverlaysResponse {
  readonly sessionId: string;
  readonly deactivatedNotes: number;
}

/** One line of a proposal diff returned by `GET /proposals/:id`. */
export interface ProposalDiffLineRow {
  readonly op: 'same' | 'added' | 'removed';
  readonly text: string;
}

/** Proposal record returned by `GET /proposals/:id`. */
export interface ProposalRow {
  readonly id: string;
  readonly state: string;
  readonly agentDefName?: string;
  readonly targetKind?: string;
  readonly targetName?: string;
  readonly releaseId?: string;
  readonly reason?: string;
  readonly diff?: {
    readonly before: string;
    readonly after: string;
    readonly lines: readonly ProposalDiffLineRow[];
  };
  readonly updatedAt?: string;
}

/** `GET /proposals/:id`. */
export interface ProposalResponse {
  readonly proposal: ProposalRow;
}
