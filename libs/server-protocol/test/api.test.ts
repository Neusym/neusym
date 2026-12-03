import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ApprovalRecord } from '@neusym/contract-approvals';
import type { AuditChainVerification } from '@neusym/contract-audit';
import type { BudgetLedger } from '@neusym/contract-budget';
import type { ActiveAgentDefPointer, AgentDefRecord } from '@neusym/contract-executor';
import type { OperationRecord } from '@neusym/contract-operations';
import type { ReleaseRecord } from '@neusym/contract-releases';
import type { TaskRecord } from '@neusym/contract-tasks';
import type {
  WorkspaceSnapshot,
  WorkspaceTaskActivityRecord,
  WorkspaceTaskTree,
  WorkspaceTaskTreeNode,
} from '@neusym/contract-workspace-ui';
import type {
  ActiveAgentDefView,
  ActivityRow,
  AgentDefRow,
  ApprovalRow,
  AuditVerifyResponse,
  LedgerView,
  OperationRow,
  ReleaseRow,
  SnapshotView,
  TaskRow,
  TaskTreeNode,
  TaskTreeView,
} from '../src/index.js';

// The server answers with the records its ports return. Each function below compiles only while
// the row or view a client reads is a subset of that record: every field the record has keeps a
// compatible type. Assignability alone lets an optional field go by any name, so `names` also
// checks that every top-level field of a row is one the record has: a field renamed in a contract,
// or added here under a name the server does not send, breaks the build.
type NamesIn<Row, Rec> = [Exclude<keyof Row, keyof Rec>] extends [never] ? true : Exclude<keyof Row, keyof Rec>;
const names: readonly true[] = [
  true satisfies NamesIn<TaskRow, TaskRecord>,
  true satisfies NamesIn<ApprovalRow, ApprovalRecord>,
  true satisfies NamesIn<OperationRow, OperationRecord>,
  true satisfies NamesIn<ReleaseRow, ReleaseRecord>,
  true satisfies NamesIn<AgentDefRow, AgentDefRecord>,
  true satisfies NamesIn<ActiveAgentDefView, ActiveAgentDefPointer>,
  true satisfies NamesIn<LedgerView, BudgetLedger>,
  true satisfies NamesIn<SnapshotView, WorkspaceSnapshot>,
  true satisfies NamesIn<ActivityRow, WorkspaceTaskActivityRecord>,
  true satisfies NamesIn<TaskTreeView, WorkspaceTaskTree>,
  true satisfies NamesIn<TaskTreeNode, WorkspaceTaskTreeNode>,
  true satisfies NamesIn<AuditVerifyResponse['verification'], AuditChainVerification>,
];
const read = {
  task: (r: TaskRecord): TaskRow => r,
  approval: (r: ApprovalRecord): ApprovalRow => r,
  operation: (r: OperationRecord): OperationRow => r,
  release: (r: ReleaseRecord): ReleaseRow => r,
  agentDef: (r: AgentDefRecord): AgentDefRow => r,
  activeAgentDef: (r: ActiveAgentDefPointer): ActiveAgentDefView => r,
  ledger: (r: BudgetLedger): LedgerView => r,
  snapshot: (r: WorkspaceSnapshot): SnapshotView => r,
  activity: (r: WorkspaceTaskActivityRecord): ActivityRow => r,
  tree: (r: WorkspaceTaskTree): TaskTreeView => r,
  treeNode: (r: WorkspaceTaskTreeNode): TaskTreeNode => r,
  auditVerification: (r: AuditChainVerification): AuditVerifyResponse['verification'] => r,
};

describe('server-protocol', () => {
  it('reads every row and view from the record the server sends', () => {
    const ledger = {
      scopeId: 's1',
      limits: { maxSteps: 10 },
      usedSteps: 1,
      usedActions: 0,
      usedTokens: 0,
      usedCostUsd: 0,
    } as unknown as BudgetLedger;
    assert.equal(read.ledger(ledger).scopeId, 's1');
    assert.equal(Object.keys(read).length, 12);
    assert.equal(names.length, 12);
  });
});
