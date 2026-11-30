import assert from 'node:assert/strict';
import type { ApprovalRecord } from '@neusym/contract-approvals';
import type { ArtifactKind } from '@neusym/contract-artifacts';
import type { AuditAnchor } from '@neusym/contract-audit';
import type { PathLease } from '@neusym/contract-blackboard';
import type {
  DefectSeverity,
  FeedbackRecord,
  RunDefectSource,
  RunSummary,
  SessionSummary,
} from '@neusym/contract-diagnostics';
import type { GoalRecord } from '@neusym/contract-goals';
import type { OperationRecord } from '@neusym/contract-operations';
import type { ProposalRecord } from '@neusym/contract-proposals';
import type { ReleaseRecord } from '@neusym/contract-releases';
import type { RunRecord, RunUsageSummary, TaskRecord, TaskStatus } from '@neusym/contract-tasks';
import type { TelemetrySpan } from '@neusym/contract-telemetry';
import type { PortContract, RuntimeContext } from '@neusym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const WORKSPACE_UI_PORT = 'workspace-ui@1' as const;

export const WORKSPACE_UI_CONTRACT: PortContract = {
  port: WORKSPACE_UI_PORT,
  kind: 'kit',
  capabilities: contractJson.capabilities,
  description: contractJson.description,
};

export interface WorkspaceTaskActivityRecord {
  readonly taskId: string;
  readonly tenantId: string;
  readonly seq: number;
  readonly status: TaskStatus;
  readonly occurredAt: string;
  readonly runId?: string;
  readonly haltCode?: string;
}

export interface WorkspaceWaitingView {
  readonly approvals: readonly ApprovalRecord[];
  readonly operations: readonly OperationRecord[];
  readonly waitingTasks: readonly TaskRecord[];
  readonly total: number;
}

export interface WorkspaceRunView {
  readonly runId: string;
  readonly taskId?: string;
  readonly traceId?: string;
  readonly tenantId: string;
  readonly task?: TaskRecord;
  readonly run?: RunRecord;
  readonly summary?: RunSummary;
  readonly feedback: readonly FeedbackRecord[];
  readonly spans: readonly TelemetrySpan[];
  /**
   * True when the bound `telemetry@1` engine supports reading spans back (`readSpans`).
   * False under export-only backends (such as `telemetry-otel-genai`) or when no telemetry engine is loaded.
   */
  readonly spansAvailable: boolean;
  readonly activity: readonly WorkspaceTaskActivityRecord[];
}

export interface WorkspaceAuditStatus {
  readonly entryCount: number;
  /** True only when full hash-chain verification (`verifyAudit: true`) ran for this snapshot. */
  readonly verified: boolean;
  /** Present when `verified === true`; omitted on default O(1) anchor-only snapshots. */
  readonly chainValid?: boolean;
  /** Alias of `chainValid` exposed when `verified === true`. */
  readonly auditChainVerified?: boolean;
  readonly latestAnchor?: AuditAnchor;
  readonly brokenAtSeq?: number;
  readonly reason?: string;
}

export interface WorkspaceSnapshotOptions {
  readonly limit?: number;
  /**
   * When true, runs full `audit@1.verifyChain()` to re-hash every audit entry.
   * Defaults to false (reads only the O(1) latest anchor so `GET /workspace` stays fast at scale).
   */
  readonly verifyAudit?: boolean;
}

export interface PruneActivityResult {
  readonly removed: number;
  readonly kept: number;
}

export interface WorkspaceSnapshot {
  readonly tenantId: string;
  readonly generatedAt: string;
  readonly counts: {
    readonly tasks: number;
    readonly waitingApprovals: number;
    readonly openOperations: number;
    readonly waitingTasks: number;
    readonly goals: number;
    readonly runs: number;
    readonly feedback: number;
    readonly openProposals: number;
    readonly releases: number;
    readonly auditEntries: number;
  };
  readonly tasks: readonly TaskRecord[];
  readonly recentActivity: readonly WorkspaceTaskActivityRecord[];
  readonly goals: readonly GoalRecord[];
  readonly runs: readonly RunSummary[];
  readonly sessions: readonly SessionSummary[];
  readonly waiting: WorkspaceWaitingView;
  readonly proposals: readonly ProposalRecord[];
  readonly releases: readonly ReleaseRecord[];
  readonly audit?: WorkspaceAuditStatus;
}

export interface WorkspaceTaskTreeArtifactSummary {
  readonly id: string;
  readonly key: string;
  readonly kind: ArtifactKind;
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly trusted?: true;
  readonly createdAt: string;
}

export interface WorkspaceTaskTreeDefectTag {
  readonly defectId: string;
  readonly severity: DefectSeverity;
  readonly source: RunDefectSource;
}

export interface WorkspaceTaskTreeNode {
  readonly taskId: string;
  readonly parentTaskId?: string;
  readonly depth: number;
  readonly status: TaskStatus;
  readonly haltCode?: string;
  readonly workerRole?: string;
  readonly agentDefId?: string;
  readonly actorId?: string;
  readonly activeRunId?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  /** With `detail: 'full'` only. */
  readonly usage?: RunUsageSummary;
  readonly artifacts?: readonly WorkspaceTaskTreeArtifactSummary[];
  readonly leases?: readonly PathLease[];
  readonly defects?: readonly WorkspaceTaskTreeDefectTag[];
}

export interface WorkspaceTaskTreeOptions {
  /** Maximum depth below the root (default 4, limit 8). */
  readonly maxDepth?: number;
  /** Maximum total nodes returned including the root (default 200, limit 1000). */
  readonly maxNodes?: number;
  /** `'status'` returns task and child structure only; `'full'` enriches with usage, artifacts and leases. */
  readonly detail?: 'status' | 'full';
}

/**
 * Breadth-first delegation tree rooted at `rootTaskId`.
 *
 * Note: The tree follows `DelegationRecord.parentTaskId -> childTaskId`. Planner step tasks belong
 * to a plan rather than a parent task and do not appear in this tree.
 */
export interface WorkspaceTaskTree {
  readonly rootTaskId: string;
  /** Breadth-first from the root. */
  readonly nodes: readonly WorkspaceTaskTreeNode[];
  /** True when `maxDepth` or `maxNodes` cut the tree short. */
  readonly truncated: boolean;
}

export interface WorkspaceUiPort {
  getWorkspaceSnapshot(ctx: RuntimeContext, options?: WorkspaceSnapshotOptions): Promise<WorkspaceSnapshot>;
  getTaskView(
    ctx: RuntimeContext,
    taskId: string
  ): Promise<
    | {
        readonly task: TaskRecord;
        readonly run?: RunRecord;
        readonly activity: readonly WorkspaceTaskActivityRecord[];
      }
    | undefined
  >;
  getTaskTree?(
    ctx: RuntimeContext,
    rootTaskId: string,
    options?: WorkspaceTaskTreeOptions
  ): Promise<WorkspaceTaskTree | undefined>;
  getRunView(ctx: RuntimeContext, runId: string): Promise<WorkspaceRunView | undefined>;
  getWaitingView(ctx: RuntimeContext): Promise<WorkspaceWaitingView>;
  pruneActivity?(ctx: RuntimeContext, options: { readonly beforeIso: string }): Promise<PruneActivityResult>;
  renderSnapshotHtml(ctx: RuntimeContext, snapshot: WorkspaceSnapshot): Promise<string>;
}

export interface WorkspaceUiContractFixture {
  workspaceUi: WorkspaceUiPort;
  ctx: RuntimeContext;
  cleanup?: () => Promise<void> | void;
}

export type WorkspaceUiContractFixtureBuilder = () =>
  | Promise<WorkspaceUiContractFixture>
  | WorkspaceUiContractFixture;

export interface WorkspaceUiContractCase {
  name: string;
  run(): Promise<void>;
}

export function buildWorkspaceUiContractCases(
  createFixture: WorkspaceUiContractFixtureBuilder
): readonly WorkspaceUiContractCase[] {
  const withFixture = async (body: (f: WorkspaceUiContractFixture) => Promise<void>): Promise<void> => {
    const fixture = await createFixture();
    try {
      await body(fixture);
    } finally {
      await fixture.cleanup?.();
    }
  };

  return [
    {
      name: 'builds tenant-scoped read-only workspace snapshot, waiting view, run view, and HTML-escaped rendering',
      run: () =>
        withFixture(async ({ workspaceUi, ctx }) => {
          const snapshot = await workspaceUi.getWorkspaceSnapshot(ctx);
          assert.equal(snapshot.tenantId, ctx.tenantId);

          const waiting = await workspaceUi.getWaitingView(ctx);
          assert.equal(waiting.total, waiting.approvals.length + waiting.operations.length + waiting.waitingTasks.length);

          assert.equal(await workspaceUi.getRunView(ctx, 'missing-run-id'), undefined);

          const xssSnapshot: WorkspaceSnapshot = {
            ...snapshot,
            tenantId: '<script>alert(1)</script>',
          };
          const html = await workspaceUi.renderSnapshotHtml(ctx, xssSnapshot);
          assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
          assert.equal(html.includes('<script>alert(1)</script>'), false);

          // contract review #31: everything a model, a tool or a producer can write is escaped too, not
          // only the tenant id: task ids and prompts, tool names, op keys, release and proposal names.
          const hostile = (n: number) => `"><img src=x onerror=alert(${n})>`;
          const loaded = {
            ...snapshot,
            tasks: [{ id: hostile(2), status: 'queued', prompt: hostile(3) }],
            waiting: {
              ...snapshot.waiting,
              approvals: [{ id: hostile(4), toolName: hostile(5), status: 'pending' }],
              operations: [{ opKey: hostile(6), toolName: hostile(7), status: 'UNKNOWN' }],
            },
            releases: [{ id: hostile(8), name: hostile(9), version: 1, state: 'candidate', agentDefId: hostile(10) }],
            proposals: [{ id: hostile(11), agentDefName: hostile(12), baseVersion: 1, state: 'evaluated' }],
          } as unknown as WorkspaceSnapshot;
          const page = await workspaceUi.renderSnapshotHtml(ctx, loaded);
          assert.equal(/<img/i.test(page), false, 'no injected element survives rendering');
          assert.equal(/onerror=/i.test(page.replace(/&[a-z#0-9]+;/gi, '')) && /<[^>]*onerror=/i.test(page), false);
          assert.ok(page.includes('&lt;img src=x onerror=alert(3)&gt;'), 'the prompt is shown, escaped');
        }),
    },
  ];
}
