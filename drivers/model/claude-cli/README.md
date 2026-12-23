# @neusym/driver-model-claude-cli

Model driver that answers through a locally installed, logged-in `claude` CLI in print mode (`claude -p`). Calls run under the account the CLI is logged in to, so a Claude plan can power an agent without an API key.

## Manifest Overview

| Field | Value |
|---|---|
| **Driver ID** | `model-claude-cli` |
| **Package** | `@neusym/driver-model-claude-cli@0.1.0` |
| **Port** | `model@1` |
| **Target Profile** | `by-need` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Network Access** | Yes (`network: true`, through the CLI) |
| **Capabilities** | `tool-calling`, `structured-output` |
| **Requires Ports** | — |

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `command` | `string` | `claude` | No | The CLI to run: a name on `PATH` or a path. |
| `defaultModel` | `string` | `claude-opus-5-5` | No | Passed to `--model`. Use a full model id: budgets price calls from the model catalog, and an alias such as `opus` has no price there. |
| `timeoutMs` | `integer` | `600000` | No | One call is stopped after this long *(min: 1000)*. |
| `maxOutputBytes` | `integer` | `16777216` | No | A call that prints more than this (its messages as JSON lines, then the result with the answer) is stopped *(min: 1024)*. |
| `effort` | `string` | — | No | `low`, `medium`, `high`, `xhigh` or `max`, passed to `--effort` when the request names no `reasoningEffort` (an agent definition's effort wins); else the CLI's default. |
| `maxBudgetUsdPerCall` | `number` | — | No | Passed to `--max-budget-usd` for each call *(min: 0)*. |
| `useApiKey` | `boolean` | `false` | No | When false, `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` are removed from the CLI's environment, so it uses its login. |
| `passEnv` | `string[]` | `[]` | No | More host environment variables for the CLI: exact names, or a prefix ending in `*`. |

## Profile / Override Binding

```yaml
bindingOverrides:
  model:
    driver: "@neusym/driver-model-claude-cli"
    config:
      defaultModel: claude-opus-5-5
```

Install the CLI and log in once (`claude`, then follow its login) before the first run. `neusym plan` does not start the CLI.

## How a Call Works

Each `propose` is one stateless `claude -p --output-format stream-json` run:

- The CLI's own tools, settings files, MCP servers and session saving are off (`--tools ""`, `--setting-sources ""`, `--strict-mcp-config`, `--no-session-persistence`). It runs in an empty temporary folder with auto-memory off and without the `CLAUDE*` variables of a running session (a CLI started from inside another takes itself for a nested one), so nothing from a project or an earlier call leaks in. Its environment is built from an allowlist: `PATH`, `HOME` (and the Windows profile folders), temp folders, locale (`LANG`, `LC_*`), proxy (`HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY`) and CA settings (`NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`), telemetry opt-outs, the CLI's own `ANTHROPIC_*` settings, and the `CLAUDE*` variables that configure it: `CLAUDE_CONFIG_DIR`, `CLAUDE_CODE_OAUTH_TOKEN`, the Bedrock, Vertex and Foundry switches, and the client certificate settings. AWS, Google Cloud or Azure credentials pass only while the matching provider switch is on. Anything else on the host (database URLs, other tools' tokens, `NODE_OPTIONS`) stays out unless `passEnv` names it.
- The request's system messages, then how to reply and the tools on offer (each with its JSON Schema), go to `--system-prompt-file`: a file in that folder, removed after the call, since the command line has a length limit and this prompt grows with trusted context. The conversation goes in on stdin, one heading per turn, with tool calls and results by call id.
- The reply is held to a JSON schema (`--json-schema`): either `{"kind":"tool_calls","toolCalls":[...]}` naming offered tools, or `{"kind":"answer","text":"..."}`. Tool calls come back to the executor, which runs them through its own tool gateway and guards. The CLI never runs a tool itself.
- A model sometimes calls an offered tool directly, as if it were the CLI's own; the CLI refuses that with "No such tool available" and runs nothing. The system prompt says how to send the call instead. If the model gives up with an answer anyway, the driver returns the calls of its first such message to the executor and drops the answer, which was written believing the tools were missing.
- Usage is the CLI's token count, with cache reads and writes counted as input. Cost is the CLI's `total_cost_usd`, the API list price of the call. Under a Claude plan nothing is billed per call, so a budget's `maxCostUsd` works as a usage cap there.

There is no streaming: the answer arrives when the call ends, a few seconds per step.

## Use and Terms

The driver runs the official CLI as the person who installed it, under their own account. Calls count against that plan's usage limits like any other use of the CLI. It is meant for your own environments. If you offer a product to other people, have it use an API key (`model-ai-sdk` with the Anthropic provider): Anthropic's terms do not let third-party products offer Claude account login to their users.
