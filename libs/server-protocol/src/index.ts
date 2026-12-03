/**
 * The shapes of the neusym-server HTTP API that the server and its clients share: the rows and
 * views its routes return (tasks, approvals, operations, releases, agent definitions, the workspace
 * snapshot, the budget ledger, task trees) and its stream events. Types only: a client types its
 * calls with them without depending on `@neusym/server`. See README.md.
 */
export type * from './api.js';
