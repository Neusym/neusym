# @neusym/driver-cli-harness-scripted

Deterministic scripted CLI harness driver for contract and acceptance scenarios.

## Manifest Overview

| Field | Value |
|---|---|
| **Driver ID** | `cli-harness-scripted` |
| **Package** | `@neusym/driver-cli-harness-scripted@0.1.0` |
| **Port** | `cli-harness@1` |
| **Target Profile** | `test` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Network Access** | No (`network: false`) |
| **Capabilities** | `streaming`, `multi-adapter`, `run-tools`, `steering`, `reply-follow-ups`, `test-only` |
| **Requires Ports** | `runner@1` |
| **Requires Capabilities** | `runner@1`: `sessions` |

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `adapters` | `string[]` | `["default"]` | No | — |
| `adapterVersion` | `string` | `"scripted-1.0"` | No | *(minLength: 1)* |

## Profile / Override Binding

```json
{
  "cli-harness": {
    "driver": "@neusym/driver-cli-harness-scripted",
    "config": {},
    "secrets": {}
  }
}
```

## Behavior

- Each run takes the next scripted run from its queue (or the default run). With a `finalReplyCheck` (capability `reply-follow-ups`), a turn whose result is `ok` and whose output the check sends back takes the next scripted run as its follow-up turn, in the same run: the turn function sees the follow-up as the request's `prompt`, the events' `seq` numbers continue past the highest one already delivered, and the run's timeout and abort signal cover every turn. `getCalls()` lists every turn, a follow-up turn with its number in `followUp`.
