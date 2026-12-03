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
| `SnapshotView`, `ActivityRow` | `GET /workspace` |
| `LedgerView` | `GET /budget/scopes/:scopeId` |
| `StreamEvent` | each `data:` frame of `GET /events/stream` |

Each type names the fields a client reads, under the names the server sends them; the server sends more (a task row is the whole task record). The terminal UI (`@neusym/tui`) types its client with them, so it depends on no server code for them.

## Rules

This is a `libs/*` package (see [ARCHITECTURE.md](../../ARCHITECTURE.md)). It holds types only: its compiled index is empty, it imports no `node:` module, loads no code at runtime and reads no clock or randomness. The HTTP client itself (fetch, retries, the event stream) stays in the app that calls the server.
