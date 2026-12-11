# @neusym/driver-cli-harness-acp

Agent Client Protocol (ACP v2/v1) bidirectional JSON-RPC 2.0 stdio harness driver (`cli-harness@1`).

## Manifest Overview

| Field | Value |
|---|---|
| **Driver ID** | `cli-harness-acp` |
| **Package** | `@neusym/driver-cli-harness-acp@0.1.0` |
| **Port** | `cli-harness@1` |
| **Target Profile** | `by-need` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Network Access** | No (`network: false`) |
| **Capabilities** | `streaming`, `multi-adapter` |
| **Requires Ports** | `runner@1` |
| **Requires Capabilities** | `runner@1`: `sessions`, `interactive-sessions` |

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `adapters` | `object` | `{}` | No | Operator-configured ACP stdio adapters keyed by arbitrary adapter identifier. |

## Profile / Override Binding

```json
{
  "cli-harness": {
    "driver": "@neusym/driver-cli-harness-acp",
    "config": {},
    "secrets": {}
  }
}
```

## Behavior & Security

- Spawns operator-configured ACP stdio adapters strictly inside fenced `runner@1` interactive sessions (`spawnInSession`), inheriting offline container or microVM isolation.
- Negotiates ACP `2.0-preview` or `1.0` automatically (`protocolVersion: "auto"`), streams normalized `CliHarnessEvent` records back to `cli-executor`, enforces configured `permissionPolicy` (`allow-workspace`, `read-only`, `deny-all`), and handles graceful cancellation (`cancelGraceMs`).
- Adapter binaries, arguments, and `staticEnv` are operator-configured in `configSchema` — never chosen by an agent prompt.
- Agents choose their own starting mode, and Claude Code's adapter starts in `auto`, where it never asks the client. `permissionPolicy` then applies only to the requests the agent chooses to send. Set an adapter's `sessionMode` to the mode in which the agent asks before every change (Claude Code: `"default"`). The driver sets it with `session/set_mode` right after `session/new`, and a mode the agent refuses fails the run.
- An adapter's `sessionMeta` is agent-specific `_meta` for `session/new`, set by the operator; the driver's own keys (instructions, model, run and trace ids) win. For Claude Code's adapter, `{"claudeCode": {"options": {"settingSources": []}}}` keeps the operator's own Claude Code settings, hooks, plugins and MCP servers out of the session; the login still works.
- The raw stream log (saved by `cli-executor` as `stream/<runId>`) keeps responses and `session/*` messages whole. Any other message from the agent keeps only its method: Claude Code's adapter sends the account's plan and e-mail in such notices.
- A tool call's title is kept from the update that announced it, since a completing update often has none. ACP v1's `usage_update.cost` is the session's running total, so each usage event carries only its rise; a report of context size alone is no charge.
- Opens the ACP session on the absolute folder the runner reports for the spawned process (`RunnerSessionProcess.cwd`: the host path for `runner-process`, `/workspace` in Docker), since agents such as Claude Code's adapter refuse a relative `cwd`. Under `allow-workspace` and `read-only`, an absolute path in a permission request is allowed only inside that folder; a runner that reports no folder (Firecracker, whose guest image decides) gets `.` and every absolute path refused.
