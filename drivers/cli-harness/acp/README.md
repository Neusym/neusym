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
| **Capabilities** | `streaming`, `multi-adapter`, `run-tools`, `steering`, `reply-follow-ups` |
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
- `read-only` allows only tool kinds that change nothing and send nothing out (`read`, `search`, `inspect`, `list`, `think`). It refuses `fetch` (Claude Code's adapter reports both its web fetch and its web search as `fetch`): a fetch sends a request the agent writes to any host, which can carry out whatever the agent has read. `allow-workspace` judges only the paths a request names, so a request that names none (a shell command, a web fetch) is allowed: what a command reads or where a fetch goes stays with the agent's own sandbox (for Claude Code, `sandbox` and `disallowedTools` in `sessionMeta.claudeCode.options`). `deniedToolKinds` refuses kinds under every policy, for example `["fetch"]` for a writing agent, or `["execute"]` for one that must run no command.
- Adapter binaries, arguments, and `staticEnv` are operator-configured in `configSchema` — never chosen by an agent prompt.
- Agents choose their own starting mode, and Claude Code's adapter starts in `auto`, where it never asks the client. `permissionPolicy` then applies only to the requests the agent chooses to send. Set an adapter's `sessionMode` to the mode in which the agent asks before every change (Claude Code: `"default"`). The driver sets it with `session/set_mode` right after `session/new`, and a mode the agent refuses fails the run.
- An adapter's `sessionMeta` is agent-specific `_meta` for `session/new`, set by the operator; the driver's own keys (instructions, model, run and trace ids) win. For Claude Code's adapter, `{"claudeCode": {"options": {"settingSources": []}}}` keeps the operator's own Claude Code settings, hooks and plugins out of Claude Code itself; the login still works. Its SDK option `strictMcpConfig: true` also keeps the operator's own MCP servers out. The adapter (0.113.0) still reads the operator's settings files for its own choices (starting mode, default model), so set `sessionMode` and the run's model explicitly.
- A run's platform tools (`runTools`, from `cli-executor`) are served to the agent as an MCP server over HTTP for that run only: it listens on a loopback port (`runToolsServer.listenHost`, default 127.0.0.1), answers only requests that carry the run's random bearer token and no `Origin` header, and closes when the run ends. It speaks `initialize`, `ping`, `tools/list` and `tools/call` (JSON responses, no event stream); tool names are shown with `_` for any character outside `[A-Za-z0-9_-]` (`blackboard.note_put` → `blackboard_note_put`). The driver passes it in `session/new` `mcpServers`, which needs an agent that advertises `mcpCapabilities.http`; otherwise a run with tools fails with `CLI_RUN_TOOLS_UNSUPPORTED`. A permission request for one of these tools (Claude Code names them `mcp__<serverName>__<tool>` in `_meta.claudeCode.toolName`) is allowed under `allow-workspace` and `read-only`, since the tool gateway governs the call. An agent in a container reaches it only through a host name that leads back to this host (`runToolsServer.advertiseHost`); an offline container cannot. The driver declares `network: true` for this listener.
- While the turn runs, `onSteerReady` (used by `cli-executor`'s live updates) can send text into it with the adapter's `_session/steering` request, only when the agent says it takes steering (`_meta.steering.supported` in `initialize`, as Claude Code's adapter does). It asks `idleBehavior: "promptRequired"`, so text sent after the turn ended starts no new turn, and `steer` then resolves `false`.
- A run's `finalReplyCheck` (which `cli-executor` passes for a task with an output schema) judges the reply of each turn that ends with `stopReason` `end_turn` (or none). When it asks again, the driver sends its follow-up as a new `session/prompt` in the same ACP session and takes that turn's reply as the run's output, at most `maxFollowUps` times (capability `reply-follow-ups`). All turns are one run: their usage and events go on in one stream, and the run's `timeoutMs` and abort signal cover them together (a follow-up gets what is left of the run's time). A turn that ends in an error, a provider limit, an abort, a timeout or another stop reason (`max_tokens`, `refusal`, `cancelled`) gets no follow-up, and steering reaches the first turn only.
- A run's `model` is selected through the session's `model` config option (`session/set_config_option`), which is how Claude Code's adapter chooses a model: it never reads `model` in `_meta`. An agent that offers no such option, or refuses the id, fails the run with `CLI_MODEL_NOT_SELECTABLE` before any prompt, so a role never runs on another model. An adapter's `modelSelection: "meta"` only passes the model in `session/new` `_meta`, for an agent that reads it there.
- A run's `effort` (its agent definition's: `low`, `medium`, `high`, `xhigh` or `max`) is set after the model, through the session's effort config option (category `thought_level`, or id `effort`, which is Claude Code's adapter's), since the levels on offer depend on the model. An agent with no such option, one that refuses the level, or one that keeps another fails the run with `CLI_EFFORT_NOT_SELECTABLE` before any prompt, so a role never runs at another effort. A `claudeCode.options.effort` in the adapter's `sessionMeta` is only the session's starting level.
- A provider's usage or rate limit is recognised from the adapter's `limitSignals`, set by the operator since each agent reports it its own way, and in the agent's error answer to `session/prompt`, not in its message text (a model can write any text, and a match makes every run for the adapter wait); the one exception, `replyNotices`, is below and holds back only its own run. The error matches by its JSON-RPC code (`errorCodes`), a field of its `data` (`errorDataFields`: a dotted `path` equal to one of `values`) or a case-insensitive substring of its message (`errorMessages`); the reset time is read from the first of `resetTimeFields` (dotted paths in `data`) that holds an ISO-8601 time or epoch seconds or milliseconds. A match ends the run `failed` with `CLI_PROVIDER_LIMIT` and `providerLimit` (`signal`, `resetsAtMs`), which `cli-executor` waits out instead of failing the task. Claude Code's adapter rejects the prompt with `-32603` and `data.errorKind` (`rate_limit`, `overloaded`, ...) plus `data.rateLimit.resetsAt` in epoch seconds when the provider sent one (0.113.0 and 0.117.1), and 0.117.1 rejects a spent subscription quota with `-32003` and `data.resetsAt` (ISO); an API-key 429 comes with no reset time. For it: `{"errorCodes": [-32003], "errorDataFields": [{"path": "errorKind", "values": ["rate_limit", "overloaded"]}], "resetTimeFields": ["resetsAt", "rateLimit.resetsAt"]}`. Leave out `billing_error` and `account_on_hold`: waiting does not fix them.
- Some agents report a limit as an ordinary short reply and a normal end of turn ("5-hour usage limit reached ... Resets in 4h23m35s."). For them, `limitSignals.replyNotices` lists `{ pattern, resetPattern?, maxChars? }`. A reply is a limit notice only when all of this holds: its turn ended normally (stop reason `end_turn`, no error, abort or timeout), the turn made no tool call (it announced none and asked permission for none), the whole trimmed reply is shorter than `maxChars` (default 400, at most 2000) and was not cut by `maxOutputBytes`, and `pattern` (a case-insensitive regular expression) matches from its start. It is checked after every turn, before the run's `finalReplyCheck`, so a notice is never followed up. `resetPattern` (case-insensitive) finds the reset in the reply: its first capture group, else the whole match, is a wait (`4h23m35s`, `45m`, `2 hours 5 minutes`), a time of day (`3pm`, `15:30`, `3:30 PM`, followed by an IANA time zone in parentheses such as `(Europe/Istanbul)`, else the host's), or an ISO-8601 timestamp; it is passed on as a wait (`providerLimit.resetsInMs`), and without it the executor's `limitWaitMs` applies. The run ends `failed` with `CLI_PROVIDER_LIMIT`, `providerLimit.signal` `reply-notice:<index>` and `providerLimit.fromReplyText: true`: since a model can write any reply, `cli-executor` then holds back only that run, never the adapter's other runs. A pattern that does not compile fails the driver's creation. Keep patterns plain (no nested repetition): they run on every short reply.
- The raw stream log (saved by `cli-executor` as `stream/<runId>`) keeps responses and `session/*` messages whole. Any other message from the agent keeps only its method: Claude Code's adapter sends the account's plan and e-mail in such notices.
- A tool call's title is kept from the update that announced it, since a completing update often has none. ACP v1's `usage_update.cost` is the session's running total, so each usage event carries only its rise; a report of context size alone is no charge.
- Opens the ACP session on the absolute folder the runner reports for the spawned process (`RunnerSessionProcess.cwd`: the host path for `runner-process`, `/workspace` in Docker), since agents such as Claude Code's adapter refuse a relative `cwd`. Under `allow-workspace` and `read-only`, an absolute path in a permission request is allowed only inside that folder; a runner that reports no folder (Firecracker, whose guest image decides) gets `.` and every absolute path refused.
