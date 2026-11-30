# @neusym/engine-model-scripted

Deterministic scripted model for contract and acceptance scenarios.

## Manifest Overview

| Field | Value |
|---|---|
| **Engine ID** | `model-scripted` |
| **Package** | `@neusym/engine-model-scripted@0.1.0` |
| **Port** | `model@1` |
| **Target Profile** | `test` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Network Access** | No (`network: false`) |
| **Capabilities** | `deterministic`, `streaming`, `multimodal` |
| **Requires Ports** | — |

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `modelId` | `string` | `"scripted-v1"` | No | *(minLength: 1)* |

## Profile / Override Binding

```json
{
  "model": {
    "driver": "@neusym/engine-model-scripted",
    "config": {},
    "secrets": {}
  }
}
```
