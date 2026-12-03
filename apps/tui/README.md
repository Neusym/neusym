# @neusym/tui

Full-screen terminal operator UI (`neusym-tui` binary) for `@neusym/server`: watch and start agents, approve what waits on you, manage environments, and follow live events, without a browser.

> **Status: Built. Six screens (Home, Agents, Waiting, Releases, Environments, Events) over the server's Bearer HTTP API and `GET /events/stream`; every action the former web console had (approve, reject, reconcile, sweep, roll back, kill switch) plus starting and cancelling agents, agent definitions and environment presets; no third-party dependencies; text from tasks, events and approvals is sanitized before it is drawn.**

## Usage

After compiling the monorepo (`npm run build`), or via `npx neusym-tui` when installed as an npm dependency:

```bash
# One process: opens the workspace and a loopback-only server for it, then the UI.
node apps/tui/dist/src/main.js examples/demo-product

# Attach to a running @neusym/server instead.
NEUSYM_OPERATOR_TOKEN=... node apps/tui/dist/src/main.js --url http://127.0.0.1:3000
```

| Argument | Meaning |
|---|---|
| `<workspace-dir>` | Open this workspace and a private server on `127.0.0.1` (random port, one-time token that is never printed). |
| `--url <server-url>` | Attach to a running server. The token comes from `NEUSYM_OPERATOR_TOKEN`, or `--token` (visible to other users in the process list, so prefer the variable). |
| `--tenant <id>` | Tenant the private server acts for (default `NEUSYM_TENANT_ID`, else `default`). |
| `--watch` | Run the private server's worker loop so queued tasks are picked up. Without it, a prompt runs its task directly. |
| `--env-file <path>` | Where environment presets are kept (default `$NEUSYM_TUI_HOME/environments.json`, else `~/.neusym/tui/environments.json`). |

It needs an interactive terminal (stdin and stdout both a TTY), at least 40×12. Colors follow the terminal: truecolor, the 256-color palette, or none (`NO_COLOR`).

## Screens

| Key | Screen | What it shows | Actions |
|---|---|---|---|
| `1` | Home | Agents with status and elapsed time, environments, what waits on you; a Budget panel (cost, token or step use against its limit with a warning marker, 24-hour activity, kill switch, follow-events switch, audit chain) | `enter` open a task, `c` cancel it |
| `2` | Agents | Task list beside the selected task: agent, role, folder, scope, start time, sub-agent tree, output or halt reason | `enter` open, `c` cancel, `n` new agent definition, `[` `]` pick the agent the prompt runs |
| `3` | Waiting | Pending approvals and `UNKNOWN` operations | `a` approve / confirm, `x` reject / mark rejected, `s` sweep `UNKNOWN` operations |
| `4` | Releases | Releases with state and canary progress | `b` roll back an active or canary release |
| `5` | Environments | Saved presets with how many tasks are open in each | `e` new, `enter` use for the prompt, `d` delete |
| `6` | Events | The tenant's live event stream (and process output) | `f` follow on/off, `↑↓` scroll |

Everywhere: `i` or `/` types into the prompt line (`enter` starts an agent, `esc` stops typing), `ctrl+p` opens the command palette, `tab` and `1`–`6` switch screens, `r` refreshes, `k` turns the kill switch on or off, `?` lists the keys, `q` or `ctrl+c` quits. An action that changes anything (approve, reject, reconcile, roll back, cancel, kill switch, delete) shows what it will do and waits for `enter` or `y`.

Every panel reads only what the token may read: a panel the token cannot reach is reported once and stays empty, and a refused action shows the server's message.

## Environments

An environment is a saved place for agents to work: a **folder**, an optional **base directory** inside it, an **agent definition**, a **worker role** and a **budget scope**. Presets are kept by the operator in the environments file, not on the server, and agents never create or change one.

A prompt sent while an environment is selected creates a task with `procedureInput.session = { workspace, baseDir? }` (what `cli-executor` reads), the environment's agent definition (an agent picked with `[` `]` wins), its `workerRole`, and its `scopeId` (operators only; the budget panel follows the newest task's scope). A session's container image is never set here: it stays kit configuration.

## Security

- The token is held in memory and sent only as `Authorization: Bearer`; it is never in a URL, on screen or in the environments file. In one-process mode it is random, exists only in the process, and the server listens on loopback only.
- Everything drawn passes through `sanitize`: control and escape characters in a task prompt, output, tool name, event or approval argument become spaces, so a model's or a tool's text cannot send the terminal a control sequence (`test/views.test.ts` checks every screen).
- The terminal is restored (alternate screen, cursor, raw mode) on quit, on `SIGTERM` and `SIGHUP`, and on an uncaught error. Anything the process would print (worker errors, delivery failures) goes to the Events screen so it cannot tear the display.

## How it is built

No libraries: a screen is a grid of styled cells, drawn into a fresh grid on every change and diffed against the last frame so only changed cells are written. The state is one value and `update(model, message)` returns the next value and a list of effects, so every screen is a pure function of state and size and is tested without a terminal.

The drawing pieces it shares with the environment builder (`@neusym/builder`) live in [`@neusym/lib-tui-primitives`](../../libs/tui-primitives): the cell grid and diffing ANSI renderer, color depth, column widths and sanitizing, the theme and widgets, the key parser, and the terminal (`TerminalIo`, `processTerminal`).

| Module | Role |
|---|---|
| `model.ts`, `update.ts` | State, messages, effects, selectors; the reducer, forms, palette commands |
| `views.ts` | Title, tabs, the six screens, dialogs, prompt and footer |
| `client.ts`, `envstore.ts` | The Bearer HTTP and event-stream client; the environments file |
| `app.ts` | The runtime: refresh coalescing, event stream with reconnect, effect execution |
| `args.ts`, `main.ts` | The command line; the launcher (the only file that imports `@neusym/server`) |

## Exports & Boundaries

- License: `Apache-2.0`
- Exports every module above for hosts that want the pieces (`view`, `update`, `NeusymClient`, `App`, ...). The drawing pieces (`Screen`, `renderDiff`, `parseKeys`, ...) are imported from `@neusym/lib-tui-primitives`.
- Imports only `@neusym/server` (in `main.ts`), the libs it declares (`@neusym/lib-tui-primitives`) and the Node built-ins `node:fs`, `node:path`, `node:url` and `node:crypto` (`scripts/boundaries/rules.json`, layer `apps/tui`). It reaches a workspace only through the server's HTTP API.
- Tests: reducer, views at six terminal sizes, client, and an end-to-end test that runs the real app through a fake terminal against a real `@neusym/server` (approve, kill switch, start a task, create an environment, resize, quit). The key parser and screen tests are the lib's.
