/**
 * The shapes of the neusym-server HTTP API that the server and its clients share: the rows and
 * views its routes return (tasks, approvals, operations, releases, agent definitions, the workspace
 * snapshot, the budget ledger, task trees) and its stream events. Empty for now: the types still
 * live in apps/tui/src/client.ts and move here, so a client can type its calls without depending on
 * `@neusym/server`. See README.md.
 */
export {};
