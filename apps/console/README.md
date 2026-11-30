# @neusym/console

Static operator console page (HTML plus a browser script) that `@neusym/server` serves at `GET /console` and `GET /console/app.js`.

> **Status: Served by `@neusym/server` (`GET /console`, `GET /console/app.js`); five panels over the server's Bearer API (tasks, approvals, `UNKNOWN` operations, releases, audit & kill switch); no inline script (`script-src 'self'`); the token stays in `sessionStorage`.**

## Usage

`@neusym/server` serves the console by default; `createOperatorServer`'s `consoleTitle` sets the page title and `enableConsole: false` turns both routes into `404`. A host serving the page itself uses the same three exports:

```ts
import { OPERATOR_CONSOLE_CSP, renderOperatorConsoleHtml, renderOperatorConsoleJs } from '@neusym/console';

const html = renderOperatorConsoleHtml({ title: 'Acme Ops' }); // serve with Content-Security-Policy: OPERATOR_CONSOLE_CSP
const js = renderOperatorConsoleJs(); // serve at /console/app.js (the page loads it from that fixed path)
```

## Exports

| Export | What it is |
|---|---|
| `renderOperatorConsoleHtml(options?)` | The page. `title` is HTML-escaped (default `Neusym Operator Control Plane`); `apiBasePath` is written to `<html data-api-base>` and prefixed to every API call. The page has no inline script or event handler. |
| `renderOperatorConsoleJs()` | The browser script: plain DOM and `fetch`, no libraries. |
| `OPERATOR_CONSOLE_CSP` | `default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'` |
| `OperatorConsoleOptions` | `{ title?, apiBasePath? }` |

## What the Page Does

The page holds no data of its own. The operator pastes a Bearer token into a password field; the script keeps it in `sessionStorage` (`neusym_bearer_token`) and sends it as `Authorization: Bearer` on every call. Data loads on **Connect**, on **Refresh All**, and after each action; there is no polling. A panel whose route the token cannot reach shows `Unavailable: <message>`, and a refused action shows the server's message in the status banner.

| Panel | Reads | Actions |
|---|---|---|
| Live Tasks & Sub-Agent DAG | `GET /tasks?limit=25` | **View DAG**: `GET /workspace/tasks/:id/tree`, shown as JSON |
| Pending Approvals | `GET /approvals?status=pending` | **Approve** / **Reject**: `POST /approvals/:id/decide` (approve sends the request's `targetStateHash` as `currentTargetStateHash` when it has one) |
| UNKNOWN Reconcile Queue | `GET /operations?status=UNKNOWN` | **Confirm** / **Mark Rejected**: `POST /operations/:opKey/reconcile` (`CONFIRMED` / `REJECTED`); **Sweep Probes**: `POST /operations/sweep-unknown` |
| Canary & Release Rollouts | `GET /releases` (first 15, with canary stage progress) | **Rollback** on `active` / `canary` releases: `POST /releases/rollback` (by `name`) |
| Audit Chain & Budget Guardrails | `GET /budget/kill-switch`, `GET /audit/verify` | **Toggle Kill-Switch** (header): `POST /budget/kill-switch` |

The server's route roles apply: an `approver` token sees every panel except the operations queue, and its sweep, rollback, reconcile and kill-switch actions are refused (operator-only routes).

## Boundaries

- License: `Apache-2.0`
- `src/index.ts` has no imports; it returns strings. `@neusym/server` is the only package that imports it (allowed for `apps/*` in `scripts/boundaries/rules.json`).
- `test/console-ui.test.ts` checks title escaping, the absence of inline handlers, the CSP, and the routes the script calls.
