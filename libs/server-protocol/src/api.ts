/**
 * The rows and views the neusym-server HTTP API returns, as its clients read them: each one names
 * the fields a client uses, and every field is one the server sends under that name.
 */

export interface TaskRow {
  readonly id: string;
  readonly status: string;
  readonly prompt: string;
  readonly agentDefId?: string;
  readonly scopeId?: string;
  readonly workerRole?: string;
  readonly goalId?: string;
  readonly output?: string;
  readonly haltReason?: string;
  readonly haltCode?: string;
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

export interface StreamEvent {
  readonly seq: number;
  readonly id?: string;
  readonly type: string;
  readonly source?: string;
  readonly occurredAt: string;
  readonly taskId?: string;
  readonly runId?: string;
  readonly actorId?: string;
  readonly payload?: Readonly<Record<string, string | number | boolean>>;
}
