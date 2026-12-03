# @neusym/lib-server-protocol

The shapes of the `neusym-server` HTTP API that the server and its clients share.

| Type | Route |
|---|---|
| `TaskRow` | `GET /tasks`, `POST /tasks`, `POST /tasks/:id/run` |
| `TaskTreeView`, `TaskTreeNode` | `GET /workspace/tasks/:id/tree` |
| `ApprovalRow` | `GET /approvals` |
| `TargetStateView` | `GET /approvals/:id/target-state` |
| `OperationRow` | `GET /operations` |
| `ReleaseRow` | `GET /releases` |
| `AgentDefRow` | `GET /agent-defs`, `POST /agent-defs` |
| `ActiveAgentDefView` | `GET /agent-defs`, `POST /agent-defs` (`active`) |
| `SnapshotView`, `ActivityRow` | `GET /workspace` |
| `LedgerView` | `GET /budget/scopes/:scopeId` |
| `StreamEvent` | each `data:` frame of `GET /events/stream` |

Each type names the fields a client reads, under the names the server sends them; the server sends more (a task row is the whole task record). The bodies around them have their own types (`TaskListResponse`, `TaskCreatedResponse`, `TaskResponse`, `ApprovalListResponse`, `TargetStateResponse`, `OperationListResponse`, `ReleaseListResponse`, `KillSwitchResponse`, `AuditVerifyResponse`, `LedgerResponse`, `AgentDefListResponse`, `AgentDefCreatedResponse`), and a refused request answers an `ErrorBody` (`{ "error": "<CODE>", "message": "..." }`). The terminal UI (`@neusym/tui`) types its client with them, so it depends on no server code for them, and `@neusym/server` checks the body of each of those routes against its type (`satisfies`), so a route that stops sending what a client reads fails the server's build.

`test/api.test.ts` keeps the types honest: it compiles only while each row and view is a subset of the contract record the server sends (`TaskRecord`, `ApprovalRecord`, `WorkspaceSnapshot`, ...), with no top-level field the record lacks. The contracts are dev dependencies, for that test only.

## Rules

This is a `libs/*` package (see [ARCHITECTURE.md](../../ARCHITECTURE.md)). It holds types only: its compiled index is empty, it imports no `node:` module, loads no code at runtime and reads no clock or randomness. The HTTP client itself (fetch, retries, the event stream) stays in the app that calls the server.
