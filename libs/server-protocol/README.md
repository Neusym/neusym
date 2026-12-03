# @neusym/lib-server-protocol

The shapes of the `neusym-server` HTTP API that the server and its clients share.

This package is a placeholder. Its index exports nothing yet. The types the terminal UI declares for the server's responses in `apps/tui/src/client.ts` move here: the task, approval, operation, release, agent-definition and activity rows, the workspace snapshot, the budget ledger, task trees and the stream events. The server then types its responses with them and a client types its calls without depending on `@neusym/server`.

## Rules

This is a `libs/*` package (see [ARCHITECTURE.md](../../ARCHITECTURE.md)). It holds types and pure helpers only: it imports no `node:` module, loads no code at runtime and reads no clock or randomness. The HTTP client itself (fetch, retries, the event stream) stays in the app that calls the server.
