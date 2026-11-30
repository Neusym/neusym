# @neusym/contract-approvals

Human approval inbox bound to exact parameters, goal revision, and target state.

## Contract Overview

| Field | Value |
|---|---|
| **Package** | `@neusym/contract-approvals@0.1.0` |
| **Port** | `approvals@1` |
| **Kind** | `kit` |
| **Edition** | Open Source (`Apache-2.0`) |
| **Composition Rules** | — |
| **Capabilities** | — |
| **Contract Suite** | Yes (`build*ContractCases`) |

## Owned Events

| Event Type | Publisher | Description |
|---|---|---|
| `approval.requested` | Kit provider | Emitted when a human approval request is opened for a commit action. Payload: { approvalId, toolName, paramsHash, bindingHash, policyVersion, opKey?, goalId?, goalRevision?, taskId?, runId? }. |
| `approval.decided` | Kit provider | Emitted when a human approver approves or rejects a pending approval. Payload: { approvalId, toolName, decision, decidedBy?, grantId?, goalId?, taskId?, runId? }. |
| `approval.expired` | Kit provider | Emitted when a pending approval expires past its deadline. Payload: { approvalId, toolName, goalId?, taskId?, runId? }. |
| `approval.stale` | Kit provider | Emitted when a pending or open approval becomes stale due to goal revision or target-state drift. Payload: { approvalId, toolName, goalId?, taskId?, runId? }. |
