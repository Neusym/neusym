import assert from 'node:assert/strict';
import type { ApprovalRecord } from '@nsym/contract-approvals';
import type { AuditAnchor } from '@nsym/contract-audit';
import type { FeedbackRecord, RunSummary, SessionSummary } from '@nsym/contract-diagnostics';
import type { GoalRecord } from '@nsym/contract-goals';
import type { OperationRecord } from '@nsym/contract-operations';
import type { ProposalRecord } from '@nsym/contract-proposals';
import type { ReleaseRecord } from '@nsym/contract-releases';
import type { RunRecord, TaskRecord, TaskStatus } from '@nsym/contract-tasks';
import type { TelemetrySpan } from '@nsym/contract-telemetry';
import type { PortContract, RuntimeContext } from '@nsym/sdk';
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
  readonly tenantId: string;
  readonly task?: TaskRecord;
  readonly run?: RunRecord;
  readonly summary?: RunSummary;
  readonly feedback: readonly FeedbackRecord[];
  readonly spans: readonly TelemetrySpan[];
  readonly activity: readonly WorkspaceTaskActivityRecord[];
}

export interface WorkspaceAuditStatus {
  readonly entryCount: number;
  readonly chainValid: boolean;
  readonly latestAnchor?: AuditAnchor;
  readonly brokenAtSeq?: number;
  readonly reason?: string;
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

export interface WorkspaceUiPort {
  getWorkspaceSnapshot(ctx: RuntimeContext, options?: { readonly limit?: number }): Promise<WorkspaceSnapshot>;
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
  getRunView(ctx: RuntimeContext, runId: string): Promise<WorkspaceRunView | undefined>;
  getWaitingView(ctx: RuntimeContext): Promise<WorkspaceWaitingView>;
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
        }),
    },
  ];
}
