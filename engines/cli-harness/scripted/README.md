# @neusym/engine-cli-harness-scripted

Deterministic scripted CLI harness driver for contract and acceptance scenarios.

## Manifest Overview

| Field | Value |
|---|---|
| **Engine ID** | `cli-harness-scripted` |
| **Package** | `@neusym/engine-cli-harness-scripted@0.1.0` |
| **Port** | `cli-harness@1` |
| **Target Profile** | `test` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Network Access** | No (`network: false`) |
| **Capabilities** | `streaming`, `multi-adapter`, `test-only` |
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
    "driver": "@neusym/engine-cli-harness-scripted",
    "config": {},
    "secrets": {}
  }
}
```
