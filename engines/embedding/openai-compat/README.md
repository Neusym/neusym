# @nsym/engine-embedding-openai-compat

OpenAI/Ollama-compatible embedding engine (used only when search-vector is installed).

## Manifest Overview

| Field | Value |
|---|---|
| **Engine ID** | `embedding-openai-compat` |
| **Package** | `@nsym/engine-embedding-openai-compat@0.1.0` |
| **Port** | `embedding@1` |
| **Target Profile** | `by-need` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Network Access** | Yes (`network: true`) |
| **Capabilities** | `vectors` |
| **Requires Ports** | — |

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `baseUrl` | `string` | — | Yes | *(minLength: 1)* |
| `defaultModel` | `string` | — | Yes | *(minLength: 1)* |
| `dimensions` | `integer` | — | No | *(min: 1)* |
| `maxBatchSize` | `integer` | `64` | No | *(min: 1)* |
| `defaultHeaders` | `object` | — | No | — |
| `timeoutMs` | `integer` | `60000` | No | *(min: 1)* |
| `maxResponseBytes` | `integer` | `16777216` | No | *(min: 1024)* |
| `allowInsecureHttp` | `boolean` | `false` | No | — |

## Profile / Override Binding

```json
{
  "embedding": {
    "driver": "@nsym/engine-embedding-openai-compat",
    "config": {},
    "secrets": {}
  }
}
```
